#!/usr/bin/env node
import { flushCollectorSentry } from "./lib/collector-sentry-bridge.mjs";
// Local collector for Anthropic Claude Code session JSONL.
//
// Reads ${CLAUDE_HOME:-~/.claude}/projects/*/*.jsonl.
// Extracts exact model, input_tokens, output_tokens, cache_read, cache_creation,
// thinking tokens, and speed tier.
// Pushes estimated token events to Usage Monitor ingest. Not a billing API. Not cash.
//
// WHY THIS EXISTS (UM-1636, 2026-10-25): Claude Code's own OTLP exporter
// stopped emitting claude_code.token.usage, claude_code.cost.usage and the
// claude_code.api_request log event on 2026-10-23, while the model-less
// session.count and active_time.total metrics kept arriving.  A canary
// payload POSTed to production was accepted and persisted, so the receiver
// was healthy and the exporter was the side that stopped.  The transcripts
// carry the same usage per request, so they are the exact source that is
// still available.
//
// OVERLAP: native OTLP aggregates and transcript calls may describe shared
// usage, and their idempotency keys do not collide (one is the shared v2
// eventId hash, the other an OTLP attribute hash).  Aggregate native metrics
// cannot prove coverage of each transcript call or token component, so both
// feeds remain additive.  Every event carries metadata.collector="transcript"
// to preserve provenance; exact event idempotency still handles replay.
//
// Usage:
//   node scripts/claude-usage-collector.mjs [--dry-run] [--debug] [--days N] [--since ISO]
//
// Env:
//   USAGE_INGEST_TOKEN or USAGE_INGEST_CLAUDE_CODE
//   USAGE_MONITOR_INGEST_URL (required; the deployment's ingest endpoint)
//   CLAUDE_HOME (default ~/.claude)

import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import {
  CLAUDE_PRODUCER_ID,
  claudeTranscriptFileKey,
  filterEventsSince,
  parseClaudeSessionJsonl,
  postUsageBatches,
} from "./lib/session-token-collectors.mjs";
import {
  BOTFLEET_LAUNCHER_METADATA,
  botFleetChildExclusionEnabled,
  canAdvanceCollectorCheckpoint,
  expandHome,
  fileMayContainEventsSince,
  isBotFleetSessionPath,
  readIfFresh,
  recordCollectorSuccess,
  resolveCollectorArgs,
  resolveCollectorToken,
  walkFiles,
  warnWhenBotFleetExclusionUnset,
} from "./lib/claude-run-session-token-collector.mjs";

const DRY = process.argv.includes("--dry-run");
const DEBUG = process.argv.includes("--debug");
const PRODUCER_ID = process.env.CLAUDE_PRODUCER_ID || CLAUDE_PRODUCER_ID;
// The ingest endpoint is deployment-specific, so it is never hardcoded here:
// the operator supplies it (the Mac's LaunchAgent and the server's runner
// both set it), and a missing value fails loudly inside main() instead of
// quietly pointing at one deployment.  A dry run never needs it.
function resolveIngestUrl(env = process.env) {
  const url = env.USAGE_MONITOR_INGEST_URL?.trim();
  if (!url) {
    throw new Error(
      "USAGE_MONITOR_INGEST_URL is not set; refusing to guess an ingest endpoint."
    );
  }
  return url;
}

/** Marks these rows as coming from the local transcript feed. */
export const TRANSCRIPT_COLLECTOR_MARKER = "transcript";

/**
 * Bootstrap lookback for the first pass, in days.
 *
 * The Mac holds 4,000+ transcript files (3+ GB); a 180 day default would read
 * all of them on the first run.  Three days covers the native-outage window
 * (the native feed stopped on 2026-10-23) and the period after it, and older
 * usage is either covered by the native feed or can be pulled on purpose with
 * `--days N`.
 */
export const DEFAULT_CLAUDE_LOOKBACK_DAYS = 3;

/**
 * Replay overlap in minutes.
 *
 * The shared default is 24 hours, which is right for the small session
 * collectors but wrong here: the Mac's transcripts carry tens of thousands of
 * token events a day, so re-sending a whole day on every 15-minute pass would
 * put that many duplicate rows through the ingest path every time.  A
 * transcript is written seconds after the request it describes, so an hour of
 * overlap is a wide margin for a late write.
 */
export const CLAUDE_STATE_OVERLAP_MINUTES = 60;

function log(message) {
  console.log(`[claude-usage-collector] ${message}`);
}

function fail(message, code = 1) {
  console.error(`[claude-usage-collector] ${message}`);
  process.exit(code);
}

/** The working directory a transcript records on its lines, or undefined. */
export function claudeTranscriptCwd(text) {
  const match = /"cwd"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(text);
  if (!match) return undefined;
  try {
    const cwd = JSON.parse(`"${match[1]}"`);
    return typeof cwd === "string" && cwd.startsWith("/") ? cwd : undefined;
  } catch {
    return undefined;
  }
}

/** Files ordered by modification time, oldest first; unreadable ones last. */
async function oldestFirst(files) {
  const stamped = await Promise.all(
    files.map(async (file) => {
      try {
        return { file, mtimeMs: (await stat(file)).mtimeMs };
      } catch {
        return { file, mtimeMs: Number.POSITIVE_INFINITY };
      }
    })
  );
  return stamped.sort((a, b) => a.mtimeMs - b.mtimeMs).map((entry) => entry.file);
}

/**
 * The extra transcript roots this collector reads, besides its own home.
 *
 * The server is the transcript collector for both machines (UM-1689), so it
 * also reads the copy of the Mac's tree that the server pulls over the tailnet
 * (`scripts/sync-mac-claude-transcripts.sh`).  The roots are a colon-separated
 * list of absolute paths; a path that is not there is skipped, so a host that
 * has not pulled the Mac's tree yet still collects its own.
 */
export function claudeExtraProjectRoots(raw = process.env.USAGE_MONITOR_CLAUDE_PROJECT_ROOTS) {
  if (!raw) return [];
  return raw
    .split(":")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => expandHome(entry));
}

export async function collectClaudeEvents({
  claudeHome = expandHome(process.env.CLAUDE_HOME || join(homedir(), ".claude")),
  extraProjectRoots = [],
  since,
  scanStatus,
} = {}) {
  const markIncomplete = () => {
    if (scanStatus) scanStatus.complete = false;
  };
  // The server is the transcript collector for BOTH machines (UM-1689), so it
  // reads its own tree and the copy of the Mac's tree it pulls over the
  // tailnet.  The roots are read as one set of files, oldest first, so a call
  // that both copies carry is counted once; and because an event's id names
  // the call and not the place the transcript sits, the two copies of one call
  // carry the same id, so the receiver stores one row either way.
  const projectRoots = [join(claudeHome, "projects"), ...extraProjectRoots];
  const found = [];
  for (const root of projectRoots) {
    found.push(...(await walkFiles(root, { suffix: ".jsonl", onTraversalError: markIncomplete })));
  }
  const files = await oldestFirst(found);
  const events = [];
  // One call is counted once per pass even when a forked or resumed session
  // copied it into a second transcript; oldest first keeps the original's id.
  const seenMessageIds = new Set();
  for (const file of files) {
    if (!(await fileMayContainEventsSince(file, since, { onStatError: markIncomplete }))) continue;
    const text = await readIfFresh(file, { onReadError: markIncomplete });
    if (!text) continue;
    // BotFleet reports its child turns under producer `botfleet`, and ingest
    // idempotency is producer-scoped.  Such a session is excluded when
    // USAGE_MONITOR_EXCLUDE_BOTFLEET_CHILDREN=1, and otherwise sent tagged
    // (agent.launcher=botfleet) so the two can be told apart exactly.  The old
    // path test never matched Claude's projects-folder names (`/.botfleet/`
    // is written `--botfleet-`), so it was a silent no-op; the transcript's
    // own cwd is the lossless test, and the folder name the fallback.
    const cwd = claudeTranscriptCwd(text);
    const botFleetChild =
      (cwd ? isBotFleetSessionPath(`${cwd.replace(/\/+$/, "")}/`) : false) ||
      isBotFleetSessionPath(file);
    if (botFleetChild && botFleetChildExclusionEnabled()) continue;
    const parsed = parseClaudeSessionJsonl(text, {
      fileKey: claudeTranscriptFileKey(file),
      seenMessageIds,
      extraMetadata: {
        collector: TRANSCRIPT_COLLECTOR_MARKER,
        // The host is deliberately NOT stamped here.  The batch's
        // `producerInstanceId` already records which machine sent the event,
        // and the receiver ignores that label when it compares a replay with
        // the row it stored (UM-1469).  A second host label in the metadata
        // would make the same call, read from this host and from the Mac,
        // compare as an idempotency CONFLICT instead of a duplicate, because
        // the two posts would differ only in that label.
        ...(botFleetChild ? BOTFLEET_LAUNCHER_METADATA : {}),
      },
    });
    events.push(...filterEventsSince(parsed, since));
  }
  return events;
}

async function main() {
  warnWhenBotFleetExclusionUnset(process.env, log);
  const passStartedAt = new Date();
  let args;
  try {
    args = await resolveCollectorArgs(process.argv, PRODUCER_ID, {
      now: passStartedAt,
      defaultLookbackDays: DEFAULT_CLAUDE_LOOKBACK_DAYS,
      stateOverlapMinutes: CLAUDE_STATE_OVERLAP_MINUTES,
    });
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }
  const scanStatus = { complete: true };
  const extraProjectRoots = claudeExtraProjectRoots();
  const events = await collectClaudeEvents({ extraProjectRoots, since: args.since, scanStatus });
  log(
    `parsed ${events.length} token event(s) since ${args.since.toISOString()}${
      args.resumedFromState ? " (incremental)" : ""
    }`
  );
  if (extraProjectRoots.length > 0) {
    log(`extra transcript roots: ${extraProjectRoots.join(", ")}`);
  }
  if (DEBUG) {
    const models = new Set(events.map((e) => e.producerKeyRef).filter(Boolean));
    log(`models: ${[...models].join(", ") || "(none)"}`);
  }
  if (events.length === 0) {
    await flushCollectorSentry({ producerId: PRODUCER_ID, dryRun: DRY || args.dryRun, log });
    log("nothing to send");
    if (!DRY && canAdvanceCollectorCheckpoint(args, { scanComplete: scanStatus.complete })) {
      await recordCollectorSuccess(PRODUCER_ID, passStartedAt);
    }
    return;
  }
  const token = await resolveCollectorToken(["USAGE_INGEST_CLAUDE_CODE", "USAGE_INGEST_TOKEN"]);
  let ingestUrl;
  try {
    ingestUrl = resolveIngestUrl();
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }
  try {
    const ack = await postUsageBatches({
      events,
      ingestUrl,
      ingestToken: token,
      producerId: PRODUCER_ID,
      dryRun: DRY || args.dryRun,
      log,
    });
    log(
      `ingest ack: ${JSON.stringify({
        received: ack.received,
        persisted: ack.persisted,
        duplicates: ack.duplicates ?? 0,
        pruned: ack.pruned ?? 0,
        rejected: ack.rejected,
        conflicted: ack.conflicted ?? 0,
        dryRun: ack.dryRun ?? false,
      })}`
    );
    if (ack.rejected > 0) fail(`Ingest reported rejections: ${ack.rejected}`);
    if (!DRY && canAdvanceCollectorCheckpoint(args, { scanComplete: scanStatus.complete })) {
      await recordCollectorSuccess(PRODUCER_ID, passStartedAt);
    }
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => fail(error instanceof Error ? error.message : String(error)));
}
