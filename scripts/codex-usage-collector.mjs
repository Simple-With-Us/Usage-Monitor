#!/usr/bin/env node
import { flushCollectorSentry } from "./lib/collector-sentry-bridge.mjs";
// Local collector for OpenAI Codex CLI session JSONL.
//
// Reads ${CODEX_HOME:-~/.codex}/sessions and archived_sessions (same layout
// as ccusage).  Archive flatten-moves the rollout filename; sessionKey is
// remapped to the live sessions/YYYY/MM/DD path so a 15-min re-ingest cannot
// double-count.  Pushes estimated token events to Usage Monitor ingest.
// Not a billing API. Not cash.
//
// Usage:
//   node scripts/codex-usage-collector.mjs [--dry-run] [--debug] [--days N] [--since ISO]
//
// Env:
//   USAGE_INGEST_TOKEN or CODEX_INGEST_TOKEN
//   USAGE_MONITOR_INGEST_URL (default https://usage.jays.services/api/ingest/usage)
//   CODEX_HOME (default ~/.codex)

import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import {
  CODEX_PRODUCER_ID,
  filterEventsSince,
  parseCodexJsonl,
  postUsageBatches,
} from "./lib/session-token-collectors.mjs";
import {
  observedPlanEvent,
  readCodexObservedPlan,
} from "./lib/codex-observed-plan.mjs";
import {
  BOTFLEET_LAUNCHER_METADATA,
  botFleetWorkspaceRoots,
  codexSessionCwd,
  codexSessionId,
  codexSessionKeyFor,
  botFleetChildExclusionEnabled,
  canAdvanceCollectorCheckpoint,
  expandHome,
  fileMayContainEventsSince,
  isBotFleetManagedCodexSession,
  readIfFresh,
  recordCollectorSuccess,
  resolveCollectorArgs,
  resolveCollectorToken,
  walkFiles,
  withCorrelationMetadata,
  warnWhenBotFleetExclusionUnset,
} from "./lib/codex-run-session-token-collector.mjs";

const DRY = process.argv.includes("--dry-run");
const DEBUG = process.argv.includes("--debug");
const PRODUCER_ID = process.env.CODEX_PRODUCER_ID || CODEX_PRODUCER_ID;
const INGEST_URL =
  process.env.USAGE_MONITOR_INGEST_URL ||
  "https://usage.jays.services/api/ingest/usage";

// The collector's own hub credential name.  It is the name the injector
// delivers for this producer, so a per-consumer grant reaches the collector
// without the shared token map in its environment.
export const COLLECTOR_HUB_TOKEN_ENV_NAMES = ["CODEX_TELEMETRY_HUB_TOKEN"];

/**
 * This producer's own hub credential, or null.  Only an injected value counts,
 * so the collector never reaches for a credential it was not handed.  The
 * shared per-host map stays the host-wide fallback, so the credential has to
 * be handed over explicitly to win over it.
 */
export function collectorHubBearer(env = process.env) {
  try {
    return resolveCollectorToken(COLLECTOR_HUB_TOKEN_ENV_NAMES, { env });
  } catch {
    return null;
  }
}

function log(message) {
  console.log(`[codex-usage-collector] ${message}`);
}

function fail(message, code = 1) {
  console.error(`[codex-usage-collector] ${message}`);
  process.exit(code);
}

export async function collectCodexEvents({
  codexHome = expandHome(process.env.CODEX_HOME || join(homedir(), ".codex")),
  since,
  scanStatus,
  env = process.env,
} = {}) {
  const markIncomplete = () => {
    if (scanStatus) scanStatus.complete = false;
  };
  const roots = ["sessions", "archived_sessions"].map((dir) => join(codexHome, dir));
  const events = [];
  for (const root of roots) {
    const files = await walkFiles(root, { suffix: ".jsonl", onTraversalError: markIncomplete });
    for (const file of files) {
      if (!(await fileMayContainEventsSince(file, since, { onStatError: markIncomplete }))) continue;
      const text = await readIfFresh(file, { onReadError: markIncomplete });
      if (!text) continue;
      const botFleetChild = isBotFleetManagedCodexSession(text);
      if (botFleetChild && botFleetChildExclusionEnabled(env)) continue;
      // Workspace membership is a non-authoritative hint, never evidence of
      // launch provenance or duplicate billing, and never expands exclusion.
      const cwd = codexSessionCwd(text);
      const configuredBotFleetWorkspace = cwd && botFleetWorkspaceRoots(env)
        .some((root) => resolve(cwd).startsWith(`${resolve(root)}/`));
      const parsed = parseCodexJsonl(text, {
        sessionKey: codexSessionKeyFor(codexHome, file),
      });
      events.push(
        ...withCorrelationMetadata(filterEventsSince(parsed, since), {
          "session.id": codexSessionId(text),
          ...(botFleetChild ? BOTFLEET_LAUNCHER_METADATA : {}),
          ...(configuredBotFleetWorkspace ? { "workspace.botfleetHint": "configured-root" } : {}),
        })
      );
    }
  }
  return events;
}

async function main() {
  warnWhenBotFleetExclusionUnset(process.env, log);
  const passStartedAt = new Date();
  let args;
  try {
    args = await resolveCollectorArgs(process.argv, PRODUCER_ID, { now: passStartedAt });
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }
  const hubBearer = collectorHubBearer();
  const scanStatus = { complete: true };
  const events = await collectCodexEvents({ since: args.since, scanStatus });
  log(`parsed ${events.length} token event(s) since ${args.since.toISOString()}${args.resumedFromState ? " (incremental)" : ""}`);
  const observed = await readCodexObservedPlan(join(expandHome(process.env.CODEX_HOME || join(homedir(), ".codex")), "auth.json"));
  if (observed?.planType) {
    events.push(
      observedPlanEvent({
        planType: observed.planType,
        occurredAtIso: new Date().toISOString(),
      })
    );
    log(`observed chatgpt_plan_type=${observed.planType}`);
  }
  if (DEBUG) {
    const models = new Set(events.map((e) => e.producerKeyRef).filter(Boolean));
    log(`models: ${[...models].join(", ") || "(none)"}`);
  }
  if (events.length === 0) {
    await flushCollectorSentry({ producerId: PRODUCER_ID, hubToken: hubBearer, dryRun: DRY || args.dryRun, log });
    log("nothing to send");
    if (!DRY && canAdvanceCollectorCheckpoint(args, { scanComplete: scanStatus.complete })) {
      await recordCollectorSuccess(PRODUCER_ID, passStartedAt);
    }
    return;
  }
  const token = await resolveCollectorToken([
    "CODEX_INGEST_TOKEN",
    "USAGE_INGEST_TOKEN",
  ]);
  try {
    const ack = await postUsageBatches({
      events,
      ingestUrl: INGEST_URL,
      ingestToken: token,
      producerId: PRODUCER_ID,
      dryRun: DRY || args.dryRun,
      log,
    });
    log(`ingest ack: ${JSON.stringify({ received: ack.received, persisted: ack.persisted, duplicates: ack.duplicates ?? 0, pruned: ack.pruned ?? 0, rejected: ack.rejected, conflicted: ack.conflicted ?? 0, dryRun: ack.dryRun ?? false })}`);
    if (ack.rejected > 0) fail(`Ingest reported rejections: ${ack.rejected}`);
    if (!DRY && canAdvanceCollectorCheckpoint(args, { scanComplete: scanStatus.complete })) {
      await recordCollectorSuccess(PRODUCER_ID, passStartedAt);
    }
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
