#!/usr/bin/env node
// Parsers for local coding-agent session logs → Usage Monitor ingest events.
//
// Codex: ~/.codex/sessions/**/*.jsonl event_msg/token_count last_token_usage
//   (ccusage Codex data source).  Skip token_count rows whose
//   total_token_usage did not advance — Codex re-emits the previous
//   last_token_usage on rate-limit-only updates (openai/codex#14489,
//   ccusage#876).  Line-numbered eventIds would persist each replay.
// Grok Build: ~/.grok/sessions/**/updates.jsonl sessionUpdate=turn_completed
//   + usage.modelUsage (ccusage Grok data source).
// Copilot CLI: ~/.copilot/session-state/*/events.jsonl session.shutdown
//   data.modelMetrics[model].usage (ccusage Copilot data source).  Totals are
//   cumulative across resume/shutdown; emit the delta since the previous
//   metrics snapshot so re-ingest cannot double-count.  inputTokens is
//   inclusive of cacheReadTokens AND cacheWriteTokens (tokenuse; ccusage#1174
//   23399 ≈ 10069+13324).  Codex-style splitInclusiveCache only subtracts
//   cacheRead, which would price cache writes as full input.
//
// Tokens are posted as billingMode=estimated. Grok costUsdTicks (1e-10 USD)
// are posted as estimated cost events. Neither is cash.

import { createHash } from "node:crypto";
import { hostname } from "node:os";
import { basename } from "node:path";
import { COLLECTOR_CALL_ID, collectorSentryConfig, enqueueCollectorSentry, drainCollectorSentry } from "./collector-sentry-bridge.mjs";

export const GROK_COST_USD_TICKS = 1e10;
export const MAX_EVENTS_PER_BATCH = 100;

export const CODEX_PRODUCER_ID = "openai-codex";
export const GROK_PRODUCER_ID = "grok-build";
export const COPILOT_PRODUCER_ID = "github-copilot";
export const ANTIGRAVITY_PRODUCER_ID = "antigravity-cli";
export const ANTIGRAVITY_STATUSLINE_PRODUCER_ID = "antigravity-statusline";
export const CLAUDE_PRODUCER_ID = "claude-code";
export const DEEPSEEK_PRODUCER_ID = "deepseek-dsh";
export const CURSOR_PRODUCER_ID = "cursor-agent";
export const MUSE_PRODUCER_ID = "muse";
export const OPENCODE_PRODUCER_ID = "opencode";
export const FX_PRODUCER_ID = "fx";

/** DSH events at or before this instant keep the pre-v3 event shape (provider
 *  "deepseek", bare metadata, confidence "estimated", file-based session key) so replaying archives
 *  that were already ingested in September dedupes instead of returning
 *  HTTP 409 idempotency_conflict.  Production rows stop at 1788920242939. */
export const DSH_LEGACY_EVENT_CUTOFF_MS = 1788920300000;
/** Those production rows were posted while the Mac's hostname was
 *  "jays.services"; the instance id is part of the stored metadata, so a
 *  replay must send the same value. */
export const DSH_LEGACY_PRODUCER_INSTANCE_ID = "jays.services";

const TOKEN_TYPES = ["input", "output", "cacheRead", "cacheCreation"];

export function splitInclusiveCache({
  input = 0,
  output = 0,
  cacheRead = 0,
  cacheCreation = 0,
}) {
  const inTok = finiteCount(input);
  const cached = finiteCount(cacheRead);
  const uncached = cached > inTok ? inTok : Math.max(0, inTok - cached);
  return {
    input: uncached,
    output: finiteCount(output),
    cacheRead: cached > inTok ? 0 : cached,
    cacheCreation: finiteCount(cacheCreation),
  };
}

function finiteCount(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

const CODEX_TOTAL_KEYS = [
  "input_tokens",
  "output_tokens",
  "cached_input_tokens",
  "cache_write_input_tokens",
];

function codexTotalSignature(usage) {
  if (!usage || typeof usage !== "object") return null;
  return CODEX_TOTAL_KEYS.map((key) => String(finiteCount(usage[key]))).join("|");
}

/** Stable event id for one measurement.  Exported so producer-specific
 * modules derive ids exactly the way this file does. */
export function shaEventId(parts) {
  return createHash("sha256").update(parts.join("\0")).digest("hex");
}

function isoTimestamp(value, fallbackIso) {
  if (typeof value === "string" && value.trim()) {
    const d = new Date(value);
    if (!Number.isNaN(d.getTime())) return d.toISOString();
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    const ms = value > 1e12 ? value : value * 1000;
    const d = new Date(ms);
    if (!Number.isNaN(d.getTime())) return d.toISOString();
  }
  return fallbackIso;
}

export function tokenEventsFromBreakdown({
  producerId,
  provider,
  service,
  sessionKey,
  occurredAtIso,
  model,
  breakdown,
  extraId,
  extraMetadata,
  providerRequestId,
  collectorCallId,
}) {
  const events = [];
  for (const tokenType of TOKEN_TYPES) {
    const quantity = breakdown[tokenType];
    if (!quantity) continue;
    const event = {
      eventId: shaEventId([
        producerId,
        sessionKey,
        extraId ?? occurredAtIso,
        model ?? "",
        tokenType,
        String(quantity),
      ]),
      provider,
      service,
      producerKeyRef: model || undefined,
      label: `token:${tokenType}`,
      metricType: "usage",
      unit: "token",
      quantity,
      billingMode: "estimated",
      confidence: "estimated",
      occurredAt: occurredAtIso,
      // Not part of the eventId or the monitor's replay comparison, so a row
      // the monitor already stored keeps its identity when this is added.
      ...(providerRequestId ? { providerRequestId } : {}),
      metadata: {
        tokenType,
        ...(model ? { model } : {}),
        ...(extraMetadata ?? {}),
      },
    };
    if (collectorCallId) Object.defineProperty(event, COLLECTOR_CALL_ID, { value: JSON.stringify([sessionKey, collectorCallId]) });
    events.push(event);
  }
  return events;
}

export function estimatedCostEvent({
  producerId,
  provider,
  service,
  sessionKey,
  occurredAtIso,
  model,
  costUsd,
  extraId,
}) {
  if (!Number.isFinite(costUsd) || costUsd <= 0) return null;
  return {
    eventId: shaEventId([
      producerId,
      sessionKey,
      extraId ?? occurredAtIso,
      model ?? "",
      "cost",
      costUsd.toFixed(10),
    ]),
    provider,
    service,
    producerKeyRef: model || undefined,
    label: "api-equivalent",
    metricType: "cost",
    unit: "usd",
    costUsd,
    billingMode: "estimated",
    confidence: "estimated",
    occurredAt: occurredAtIso,
    metadata: {
      ...(model ? { model } : {}),
    },
  };
}

export function parseCodexJsonl(text, { sessionKey, fallbackOccurredAt } = {}) {
  const fallbackIso = fallbackOccurredAt ?? new Date(0).toISOString();
  let lastModel = null;
  let lastTotalSignature = null;
  const events = [];
  const lines = text.split("\n");
  for (let lineNo = 0; lineNo < lines.length; lineNo += 1) {
    const line = lines[lineNo].trim();
    if (!line.startsWith("{")) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    const payload = obj?.payload && typeof obj.payload === "object" ? obj.payload : {};
    const payloadModel =
      typeof payload.model === "string"
        ? payload.model
        : typeof payload.model_provider === "string" && typeof payload.model === "string"
          ? payload.model
          : null;
    if (obj.type === "turn_context" || obj.type === "session_meta") {
      const model =
        (typeof payload.model === "string" && payload.model.trim()) ||
        (typeof obj.model === "string" && obj.model.trim()) ||
        null;
      if (model) lastModel = model;
    }
    if (typeof payloadModel === "string" && payloadModel.trim()) {
      lastModel = payloadModel.trim();
    }
    if (obj.type !== "event_msg" || payload.type !== "token_count") continue;
    const info = payload.info && typeof payload.info === "object" ? payload.info : {};
    const last = info.last_token_usage;
    if (!last || typeof last !== "object") continue;
    const totalSignature = codexTotalSignature(info.total_token_usage);
    if (totalSignature && totalSignature === lastTotalSignature) continue;
    if (totalSignature) lastTotalSignature = totalSignature;
    const model =
      (typeof info.model === "string" && info.model.trim()) || lastModel;
    const occurredAtIso = isoTimestamp(obj.timestamp ?? payload.timestamp, fallbackIso);
    const breakdown = splitInclusiveCache({
      input: last.input_tokens,
      output: last.output_tokens,
      cacheRead: last.cached_input_tokens,
      cacheCreation: last.cache_write_input_tokens,
    });
    events.push(
      ...tokenEventsFromBreakdown({
        producerId: CODEX_PRODUCER_ID,
        provider: "openai",
        service: "codex-cli",
        sessionKey: sessionKey ?? "codex",
        occurredAtIso,
        model,
        breakdown,
        extraId: `L${lineNo}`,
        // One token_count row is one model call, so telemetry sends its token
        // types as one record.  Event ids do not change.
        collectorCallId: `L${lineNo}`,
      })
    );
  }
  return events;
}

function grokUsageFromUpdate(update) {
  if (!update || typeof update !== "object") return [];
  const usage = update.usage;
  if (!usage || typeof usage !== "object") return [];
  const modelUsage = usage.modelUsage;
  if (modelUsage && typeof modelUsage === "object") {
    return Object.entries(modelUsage).map(([model, row]) => ({
      model,
      usage: row && typeof row === "object" ? row : {},
    }));
  }
  return [{ model: null, usage }];
}

export function parseGrokUpdatesJsonl(text, { sessionKey, fallbackOccurredAt } = {}) {
  const fallbackIso = fallbackOccurredAt ?? new Date(0).toISOString();
  const events = [];
  const lines = text.split("\n");
  for (let lineNo = 0; lineNo < lines.length; lineNo += 1) {
    const line = lines[lineNo].trim();
    if (!line.startsWith("{")) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    const method = obj.method;
    if (method !== "session/update" && method !== "_x.ai/session/update") continue;
    const params = obj.params && typeof obj.params === "object" ? obj.params : {};
    const update = params.update && typeof params.update === "object" ? params.update : {};
    if (update.sessionUpdate !== "turn_completed") continue;
    const occurredAtIso = isoTimestamp(obj.timestamp, fallbackIso);
    const rows = grokUsageFromUpdate(update);
    for (const { model, usage } of rows) {
      const breakdown = splitInclusiveCache({
        input: usage.inputTokens,
        output: usage.outputTokens,
        cacheRead: usage.cachedReadTokens,
        cacheCreation: usage.cacheCreationTokens,
      });
      events.push(
        ...tokenEventsFromBreakdown({
          producerId: GROK_PRODUCER_ID,
          provider: "xai",
          service: "grok-cli",
          sessionKey: sessionKey ?? "grok",
          occurredAtIso,
          model,
          breakdown,
          extraId: `L${lineNo}:${model ?? "_"}`,
        })
      );
      const ticks = Number(usage.costUsdTicks);
      const costUsd =
        Number.isFinite(ticks) && ticks > 0 ? ticks / GROK_COST_USD_TICKS : 0;
      const costEvent = estimatedCostEvent({
        producerId: GROK_PRODUCER_ID,
        provider: "xai",
        service: "grok-cli",
        sessionKey: sessionKey ?? "grok",
        occurredAtIso,
        model,
        costUsd,
        extraId: `L${lineNo}:${model ?? "_"}:cost`,
      });
      if (costEvent) events.push(costEvent);
    }
  }
  return events;
}

function copilotUsageFromMetricsRow(row) {
  if (!row || typeof row !== "object") return null;
  const usage =
    row.usage && typeof row.usage === "object" ? row.usage : row;
  if (!usage || typeof usage !== "object") return null;
  return {
    input: usage.inputTokens,
    output: usage.outputTokens,
    cacheRead: usage.cacheReadTokens,
    cacheCreation: usage.cacheWriteTokens,
  };
}

/** Copilot inputTokens includes cache reads and cache writes.  Peel writes
 *  first so splitInclusiveCache's Codex-style read subtract sees the rest. */
function splitCopilotInclusiveCache(raw) {
  return splitInclusiveCache({
    ...raw,
    input: finiteCount(raw.input) - finiteCount(raw.cacheCreation),
  });
}

function tokenBreakdownDelta(current, previous) {
  return {
    input: Math.max(0, current.input - previous.input),
    output: Math.max(0, current.output - previous.output),
    cacheRead: Math.max(0, current.cacheRead - previous.cacheRead),
    cacheCreation: Math.max(0, current.cacheCreation - previous.cacheCreation),
  };
}

function breakdownHasTokens(breakdown) {
  return Boolean(
    breakdown.input || breakdown.output || breakdown.cacheRead || breakdown.cacheCreation
  );
}


/** The metadata key a local collector names the harness's own session under.
 *  The same key the OTLP mappers keep, so both feeds join on one name. */
export const SESSION_ID_METADATA_KEY = "session.id";

/** Anthropic reports `input_tokens` EXCLUSIVE of cache reads and cache writes
 *  (total prompt = input + cache_read + cache_creation), unlike Codex, whose
 *  input includes its cached reads.  Running Claude usage through
 *  splitInclusiveCache dropped cache reads whenever they exceeded the uncached
 *  input, which is nearly every call: 6,778 of 6,798 calls over three days on
 *  the server, about 2.35 billion cache-read tokens reported as zero. */
export function claudeUsageBreakdown(usage) {
  return {
    input: finiteCount(usage?.input_tokens),
    output: finiteCount(usage?.output_tokens),
    cacheRead: finiteCount(usage?.cache_read_input_tokens),
    cacheCreation: finiteCount(usage?.cache_creation_input_tokens),
  };
}

/**
 * The host-independent identity of a Claude Code transcript file: its own name
 * without the extension.
 *
 * Claude files a session as `<session-uuid>.jsonl` and a subagent transcript as
 * `agent-<uuid>.jsonl`, and that name is the same in every copy of the same
 * session.  The path relative to a collector's home is not: the same session is
 * filed under this server's cwd-named folder and under the Mac's
 * `ssh-<session-uuid>` shadow of the session that ran here, so a path-derived
 * key gives one call two different event ids and the receiver stores the same
 * usage twice.
 *
 * This is the fallback identity, for a line whose transcript carries no
 * `sessionId` of its own.
 */
export function claudeTranscriptFileKey(file) {
  const name = basename(file);
  return name.endsWith(".jsonl") ? name.slice(0, -".jsonl".length) : name;
}

/**
 * A discriminator for a transcript file whose name alone does not identify it.
 *
 * Claude names a transcript after the session inside it, so the name is
 * normally unique.  It is not an identity, though: two DIFFERENT transcripts
 * can carry the same name - a session resumed into a file that kept an old
 * name, a transcript copied into a flat folder - and a key built from the name
 * alone collapses them into one, so the second transcript's call is dropped as
 * a duplicate of the first (UM-1689 review finding).
 *
 * The transcript's own first line is the discriminator.  It is the file's first
 * record, so it is the same bytes in every copy of the file on every host, and
 * it does not move when the transcript grows: Claude Code appends to the end of
 * the file, so the first line is written once and stays.
 */
function claudeTranscriptFingerprintFromLines(lines) {
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    return createHash("sha256").update(trimmed).digest("hex").slice(0, 16);
  }
  return "";
}

/** The same discriminator, for a caller that holds the transcript's text. */
export function claudeTranscriptContentFingerprint(text) {
  return claudeTranscriptFingerprintFromLines(String(text ?? "").split("\n"));
}

/**
 * The session a transcript line belongs to, in a form every host agrees on.
 *
 * A Claude transcript carries the session's own id on every line, and that id
 * is the same string in every copy of the session, on this server and on the
 * Mac.  A subagent's transcript carries its parent session's id, so this key
 * names the session and not the file; what tells two subagents of one session
 * apart, and one call from another, is the call's own id (see
 * `claudeCallExtraId`).
 */
export function resolveClaudeSessionKey(fileKey, sessionId, contentFingerprint) {
  if (sessionId) return sessionId;
  if (!fileKey) return "claude";
  // Without a session id of its own, the line is identified by the file it sits
  // in, and the file's name is not enough: two different transcripts can carry
  // the same name.  The file's own first line tells them apart, and it is the
  // same line in every copy of the file, on every host.
  return contentFingerprint ? `${fileKey}#${contentFingerprint}` : fileKey;
}

/**
 * The identity of one API call inside a transcript.
 *
 * The call's own `message.id` is the same in every copy of the transcript, on
 * every host, and it does not move when the message grows new blocks, so it
 * names the call better than the line number does.  A line with no message id
 * keeps the line number, which is fixed once the line is written.
 */
export function claudeCallExtraId(messageId, lineNo) {
  return messageId ? `M${messageId}` : `L${lineNo}`;
}

/**
 * Claude Code writes one assistant line per content block (thinking, text,
 * each tool_use), and every one of those lines repeats the same
 * `message.usage`.  Counting each line counted one API call two to three times
 * (2.18x over 6,523 lines on the server, Oct 29, 2026), so only the FIRST line
 * of each `message.id` is counted.
 *
 * An event's id must name the CALL, not the place the transcript happens to
 * sit, because the same call is read from more than one place: this server
 * holds a session under its cwd-named folder and the Mac holds a shadow of the
 * same session under `ssh-<session-uuid>`, and both collectors post it.  A
 * path-derived id gave the two copies different ids, so the monitor stored the
 * same usage twice (UM-1689).  The id is therefore built from the transcript's
 * own ids: the session's `sessionId` and the call's `message.id`, both of which
 * are the same strings in every copy of the transcript, on any host.
 *
 * A line with no `message.id` falls back to the line number, and a transcript
 * with no `sessionId` falls back to the file's own name, which is the same in
 * every copy of that file too.
 *
 * `seenMessageIds` may be shared across the files of one collector pass, so a
 * call copied into a forked or resumed session's transcript is counted once;
 * the caller walks the files oldest first, so the original keeps its id.
 *
 * An `agent.launcher` in `extraMetadata` is not stamped on a sidechain
 * (subagent) line: BotFleet bills only its own main-thread turns, so a
 * subagent call must never be offered to the monitor's BotFleet coverage drop.
 */
export function parseClaudeSessionJsonl(
  text,
  { fileKey, fallbackOccurredAt, extraMetadata, seenMessageIds = new Set() } = {}
) {
  const fallbackIso = fallbackOccurredAt ?? new Date(0).toISOString();
  const events = [];
  const lines = text.split("\n");
  const contentFingerprint = claudeTranscriptFingerprintFromLines(lines);
  for (let lineNo = 0; lineNo < lines.length; lineNo += 1) {
    const line = lines[lineNo].trim();
    if (!line.startsWith("{")) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    const usage = obj?.message?.usage || obj?.usage;
    if (!usage || typeof usage !== "object") continue;
    const messageId = typeof obj.message?.id === "string" ? obj.message.id : "";
    if (messageId) {
      if (seenMessageIds.has(messageId)) continue;
      seenMessageIds.add(messageId);
    }
    const sessionId = typeof obj.sessionId === "string" && obj.sessionId ? obj.sessionId : undefined;
    // The transcript's requestId is deliberately NOT sent as providerRequestId:
    // compliance counts every providerRequestId-carrying event as verifiable and
    // pending until the verification worker settles it, but only OpenRouter rows
    // are ever verified — so stamping Anthropic rows would wedge the provider's
    // badge in "pending" forever (src/lib/provider-compliance.ts).
    const rawModel = (typeof obj.message?.model === "string" && obj.message.model.trim()) || "claude-3-7-sonnet";
    const model = rawModel;
    const occurredAtIso = isoTimestamp(obj.timestamp, fallbackIso);
    const thinkingTokens = usage.output_tokens_details?.thinking_tokens || 0;
    const speed = usage.speed || obj.speed || "standard";
    const effort = obj.effort || "standard";

    const breakdown = claudeUsageBreakdown(usage);
    const sidechain = obj.isSidechain === true || (typeof obj.agentId === "string" && !!obj.agentId);
    const { "agent.launcher": launcher, ...baseMetadata } = extraMetadata ?? {};
    const metadata = {
      ...baseMetadata,
      ...(messageId ? { "call.id": messageId } : {}),
      ...(launcher && !sidechain ? { "agent.launcher": launcher } : {}),
      ...(sessionId ? { [SESSION_ID_METADATA_KEY]: sessionId } : {}),
    };
    const common = {
      producerId: CLAUDE_PRODUCER_ID,
      provider: "anthropic",
      service: "claude-code",
      // The session identity comes from the transcript's own sessionId, not
      // from the file's path.  The same session is filed under a different
      // path on every host that can see it, and a path-derived key gives one
      // call two different event ids, so the receiver stores the same usage
      // twice.  The sessionId is the same string in every copy of the
      // transcript.
      sessionKey: resolveClaudeSessionKey(fileKey, sessionId, contentFingerprint),
      occurredAtIso,
      model,
      ...(messageId ? { collectorCallId: messageId } : {}),
      ...(Object.keys(metadata).length > 0 ? { extraMetadata: metadata } : {}),
    };
    // The input row keeps the quantity the old inclusive split gave it, so a
    // stored row replays byte-identical (the eventId hashes the quantity).
    // The old split took cache reads off the input whenever they were no
    // larger than it; that missing part is sent as its own row, so the call
    // still totals Anthropic's full uncached input without a double count.
    const legacy = splitInclusiveCache({ input: breakdown.input, cacheRead: breakdown.cacheRead });
    const inputExclusiveDelta = breakdown.input - legacy.input;

    events.push(
      ...tokenEventsFromBreakdown({
        ...common,
        breakdown: { ...breakdown, input: legacy.input },
        extraId: claudeCallExtraId(messageId, lineNo),
      })
    );
    if (inputExclusiveDelta > 0) {
      events.push(
        ...tokenEventsFromBreakdown({
          ...common,
          breakdown: { input: inputExclusiveDelta, output: 0, cacheRead: 0, cacheCreation: 0 },
          extraId: `${claudeCallExtraId(messageId, lineNo)}:input-exclusive`,
        })
      );
    }
  }
  return events;
}

export function parseAntigravityStatuslineJsonl(text, { fallbackOccurredAt } = {}) {
  const fallbackIso = fallbackOccurredAt ?? new Date(0).toISOString();
  const events = [];
  for (const line of text.split("\n")) {
    if (!line.startsWith("{")) continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if (row?.type !== "antigravity.statusline.usage") continue;
    const sessionHash = typeof row.sessionHash === "string" ? row.sessionHash : "";
    const signature = typeof row.signature === "string" ? row.signature : "";
    const model = typeof row.model === "string" ? row.model.trim() : "";
    if (!sessionHash || !signature || !model || !row.usage || typeof row.usage !== "object") continue;
    const breakdown = {
      input: finiteCount(row.usage.input),
      output: finiteCount(row.usage.output),
      cacheRead: finiteCount(row.usage.cacheRead),
      cacheCreation: finiteCount(row.usage.cacheCreation),
    };
    const breakdownComplete = row.breakdownComplete === true;
    const parsed = tokenEventsFromBreakdown({
      producerId: ANTIGRAVITY_STATUSLINE_PRODUCER_ID,
      provider: "google-antigravity",
      service: "antigravity-cli",
      sessionKey: sessionHash,
      occurredAtIso: isoTimestamp(row.occurredAt, fallbackIso),
      model: breakdownComplete ? model : "unknown-antigravity-model",
      breakdown,
      extraId: signature,
    });
    for (const event of parsed) {
      event.confidence = "actual";
      if (!breakdownComplete) {
        event.metadata.observedCurrentModel = model;
        event.metadata.modelAttributionComplete = false;
        if (event.metadata?.tokenType === "input") {
          event.label = "token:inputUnsplit";
          delete event.metadata.tokenType;
          event.metadata.tokenBreakdownComplete = false;
        }
      }
    }
    events.push(...parsed);
  }
  return events;
}

/** DSH and Clutch run several upstream providers.  Map the harness's
 *  `source.provider` to the UM provider string and a billing mode. */
export function dshProviderInfo(rawProvider) {
  const id = typeof rawProvider === "string" ? rawProvider.trim().toLowerCase() : "";
  if (!id || id.startsWith("deepseek")) {
    return { provider: "deepseek", billingMode: "payg", legacyEligible: true };
  }
  if (id.startsWith("minimax")) {
    return { provider: "minimax", billingMode: "subscription", legacyEligible: false };
  }
  if (id === "meta" || id.startsWith("muse")) {
    return { provider: "muse-code", billingMode: "subscription", legacyEligible: false };
  }
  return { provider: id, billingMode: "payg", legacyEligible: false };
}

function dshStepDurationMs(messageTimeMs, stepStartMs, stream) {
  const MAX_MS = 6 * 60 * 60 * 1000;
  if (Number.isFinite(stepStartMs)) {
    const d = messageTimeMs - stepStartMs;
    if (d >= 0 && d <= MAX_MS) return d;
  }
  if (Array.isArray(stream)) {
    let first = Infinity;
    for (const entry of stream) {
      const t = Number(entry?.time ?? entry?.time0);
      if (Number.isFinite(t) && t < first) first = t;
    }
    const d = messageTimeMs - first;
    if (Number.isFinite(d) && d >= 0 && d <= MAX_MS) return d;
  }
  return null;
}

/**
 * Parse one DSH / Clutch session archive.
 *
 * Options:
 *   sessionKey            event-id namespace for this archive.  Callers pass the
 *                         session DIRECTORY key so session.jsonl and
 *                         session.v3.jsonl twins of one session share ids.
 *   legacySessionKey      the pre-v3 file-based key.  When set, DeepSeek
 *                         messages at or before DSH_LEGACY_EVENT_CUTOFF_MS keep
 *                         the exact pre-v3 event shape under this key.
 *   seenMessageIds        optional Set shared across archives; a message id
 *                         already seen is skipped (v1/v3 twins hold copies).
 *   harness               "dsh" or "clutch" (diagnostic metadata).
 */
export function parseDeepSeekSessionJsonl(
  text,
  { sessionKey, fallbackOccurredAt, legacySessionKey, seenMessageIds, harness } = {},
) {
  const fallbackIso = fallbackOccurredAt ?? new Date(0).toISOString();
  const events = [];
  const lines = text.split("\n");
  const stepStarts = new Map();
  for (let lineNo = 0; lineNo < lines.length; lineNo += 1) {
    const line = lines[lineNo].trim();
    if (!line.startsWith("{")) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (obj?.type === "step/start" && obj.data) {
      stepStarts.set(`${obj.data.turn}:${obj.data.step}`, Number(obj.time));
      continue;
    }
    const dshData = obj?.data && typeof obj.data === "object" ? obj.data : null;
    const isDshAssistantMessage = obj?.type === "assistant/message" && dshData;
    const usage = isDshAssistantMessage
      ? dshData.usage
      : obj?.usage || obj?.metrics?.usage;
    if (!usage || typeof usage !== "object") continue;
    const source = isDshAssistantMessage && dshData.message?.source && typeof dshData.message.source === "object"
      ? dshData.message.source
      : {};
    const messageId =
      isDshAssistantMessage && typeof dshData.message?.id === "string" && dshData.message.id
        ? dshData.message.id
        : null;
    if (messageId && seenMessageIds) {
      if (seenMessageIds.has(messageId)) continue;
      seenMessageIds.add(messageId);
    }
    const model =
      (typeof source.model === "string" && source.model.trim()) ||
      (typeof obj.model === "string" && obj.model.trim()) ||
      "deepseek-chat";
    const occurredAtIso = isoTimestamp(
      isDshAssistantMessage ? obj.time : obj.timestamp || obj.created_at,
      fallbackIso,
    );
    const breakdown = isDshAssistantMessage
      ? {
          // DSH exposes cache reads separately; inputTokens is already the
          // uncached input count and can be lower than cacheReadTokens.
          input: finiteCount(usage.inputTokens),
          output: finiteCount(usage.outputTokens),
          cacheRead: finiteCount(usage.cacheReadTokens),
          cacheCreation: finiteCount(usage.cacheCreationTokens || usage.cacheWriteTokens),
        }
      : splitInclusiveCache({
          input: usage.prompt_tokens || usage.input_tokens || 0,
          output: usage.completion_tokens || usage.output_tokens || 0,
          cacheRead: usage.prompt_cache_hit_tokens || usage.cache_read_input_tokens || 0,
          cacheCreation: usage.prompt_cache_miss_tokens || 0,
        });
    const info = dshProviderInfo(isDshAssistantMessage ? source.provider : "deepseek");
    const messageTimeMs = Date.parse(occurredAtIso);
    const legacy =
      Boolean(legacySessionKey) &&
      info.legacyEligible &&
      Number.isFinite(messageTimeMs) &&
      messageTimeMs <= DSH_LEGACY_EVENT_CUTOFF_MS;
    const extraId = messageId || `L${lineNo}:${model}`;
    let extraMetadata;
    if (!legacy && isDshAssistantMessage) {
      const durationMs = dshStepDurationMs(
        Number(obj.time),
        stepStarts.get(`${dshData.turn}:${dshData.step}`),
        dshData.stream,
      );
      extraMetadata = {
        harness: harness || "dsh",
        billingMode: info.billingMode,
        ...(typeof source.provider === "string" && source.provider
          ? { providerId: source.provider.slice(0, 80) }
          : {}),
        ...(durationMs !== null ? { durationMs } : {}),
      };
    }
    const parsed = tokenEventsFromBreakdown({
        producerId: DEEPSEEK_PRODUCER_ID,
        provider: legacy ? "deepseek" : info.provider,
        service: "deepseek-harness",
        sessionKey: (legacy ? legacySessionKey : sessionKey) ?? "deepseek",
        occurredAtIso,
        model,
        breakdown,
        extraId,
        extraMetadata,
      });
    // DeepSeek outputTokens already includes reasoning tokens.  Keep the
    // separate count as diagnostic metadata without double-counting it.
    const reasoningTokens = finiteCount(usage.reasoningTokens);
    for (const event of parsed) {
      // The September rows were stored with confidence "estimated"; a replay
      // that says "actual" is a content difference and returns HTTP 409.
      if (!legacy) event.confidence = "actual";
      if (reasoningTokens > 0) {
        if (event.metadata?.tokenType === "output") {
          event.metadata.reasoningTokens = reasoningTokens;
        }
      }
    }
    events.push(...parsed);
  }
  return events;
}

export function parseCursorSessionJsonl(text, { sessionKey, fallbackOccurredAt } = {}) {
  const fallbackIso = fallbackOccurredAt ?? new Date(0).toISOString();
  const events = [];
  const lines = text.split("\n");
  for (let lineNo = 0; lineNo < lines.length; lineNo += 1) {
    const line = lines[lineNo].trim();
    if (!line.startsWith("{")) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    const usage = obj?.usage || obj?.tokenCount;
    if (!usage) continue;
    const model = (typeof obj.model === "string" && obj.model.trim()) || "cursor-default";
    const occurredAtIso = isoTimestamp(obj.timestamp, fallbackIso);
    const breakdown = splitInclusiveCache({
      input: typeof usage === "number" ? usage : usage.inputTokens || 0,
      output: typeof usage === "object" ? usage.outputTokens || 0 : 0,
      cacheRead: typeof usage === "object" ? usage.cachedTokens || 0 : 0,
      cacheCreation: 0,
    });
    events.push(
      ...tokenEventsFromBreakdown({
        producerId: CURSOR_PRODUCER_ID,
        provider: "cursor",
        service: "cursor-cloud",
        sessionKey: sessionKey ?? "cursor",
        occurredAtIso,
        model,
        breakdown,
        extraId: `L${lineNo}:${model}`,
      })
    );
  }
  return events;
}

export function parseCopilotEventsJsonl(text, { sessionKey, fallbackOccurredAt } = {}) {
  const fallbackIso = fallbackOccurredAt ?? new Date(0).toISOString();
  const lastByModel = new Map();
  const events = [];
  const lines = text.split("\n");
  for (let lineNo = 0; lineNo < lines.length; lineNo += 1) {
    const line = lines[lineNo].trim();
    if (!line.startsWith("{")) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (obj.type !== "session.shutdown") continue;
    const data = obj.data && typeof obj.data === "object" ? obj.data : {};
    const metrics = data.modelMetrics;
    if (!metrics || typeof metrics !== "object") continue;
    const occurredAtIso = isoTimestamp(obj.timestamp, fallbackIso);
    const shutdownId =
      (typeof obj.id === "string" && obj.id.trim()) || `L${lineNo}`;
    for (const [modelName, row] of Object.entries(metrics)) {
      const model = typeof modelName === "string" ? modelName.trim() : "";
      if (!model) continue;
      const raw = copilotUsageFromMetricsRow(row);
      if (!raw) continue;
      const current = splitCopilotInclusiveCache(raw);
      const previous = lastByModel.get(model) ?? {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheCreation: 0,
      };
      const breakdown = tokenBreakdownDelta(current, previous);
      lastByModel.set(model, current);
      if (!breakdownHasTokens(breakdown)) continue;
      events.push(
        ...tokenEventsFromBreakdown({
          producerId: COPILOT_PRODUCER_ID,
          provider: "github-copilot",
          service: "copilot-cli",
          sessionKey: sessionKey ?? "copilot",
          occurredAtIso,
          model,
          breakdown,
          extraId: `${shutdownId}:${model}`,
        })
      );
    }
  }
  return events;
}

/** opencode providerID -> UM provider string and billing mode. */
export function opencodeProviderInfo(providerId, modelId) {
  const id = typeof providerId === "string" ? providerId.trim().toLowerCase() : "";
  if (id.startsWith("minimax")) return { provider: "minimax", billingMode: "subscription" };
  if (id === "meta" || id.startsWith("muse")) return { provider: "muse-code", billingMode: "subscription" };
  if (id === "opencode") {
    return { provider: "opencode", billingMode: "free" };
  }
  if (id === "deepseek") return { provider: "deepseek", billingMode: "payg" };
  if (id === "anthropic" || id === "openai" || id === "google" || id === "xai") {
    return { provider: id === "google" ? "google-ai" : id, billingMode: "payg" };
  }
  return { provider: id || "opencode", billingMode: "payg" };
}

/**
 * Parse opencode `session_message` rows (assistant messages only).
 * Row shape: { id, session_id, data } where data is the JSON string (or object)
 * holding time.{created,streamed,completed}, model.{id,providerID,variant},
 * cost, tokens.{input,output,reasoning,cache.{read,write}}.
 *
 * opencode's tokens.output EXCLUDES reasoning (143 rows have reasoning greater
 * than output) and tokens.input is uncached, so reasoning is billed at the
 * output rate: fold it into the output row (UM prices only input, output,
 * cacheRead and cacheCreation) and keep the split in metadata.
 * Rows without time.completed are still streaming and are skipped, because a
 * changing quantity under one event id would return HTTP 409.
 */
export function parseOpencodeMessageRows(rows) {
  const events = [];
  for (const row of rows) {
    let data = row?.data;
    if (typeof data === "string") {
      try {
        data = JSON.parse(data);
      } catch {
        continue;
      }
    }
    if (!data || typeof data !== "object") continue;
    const tokens = data.tokens;
    const time = data.time;
    if (!tokens || typeof tokens !== "object" || !time || !Number.isFinite(Number(time.completed))) continue;
    const messageId = typeof row.id === "string" && row.id ? row.id : null;
    const sessionId = typeof row.session_id === "string" && row.session_id ? row.session_id : null;
    if (!messageId || !sessionId) continue;
    const model = typeof data.model?.id === "string" ? data.model.id.trim() : "";
    const providerId = typeof data.model?.providerID === "string" ? data.model.providerID : "";
    const info = opencodeProviderInfo(providerId, model);
    const output = finiteCount(tokens.output);
    const reasoning = finiteCount(tokens.reasoning);
    const breakdown = {
      input: finiteCount(tokens.input),
      output: output + reasoning,
      cacheRead: finiteCount(tokens.cache?.read),
      cacheCreation: finiteCount(tokens.cache?.write),
    };
    const created = Number(time.created);
    const completed = Number(time.completed);
    const durationMs =
      Number.isFinite(created) && completed >= created && completed - created <= 6 * 3600 * 1000
        ? completed - created
        : null;
    const cost = Number(data.cost);
    const events_ = tokenEventsFromBreakdown({
      producerId: OPENCODE_PRODUCER_ID,
      provider: info.provider,
      service: "opencode",
      sessionKey: sessionId,
      occurredAtIso: new Date(completed).toISOString(),
      model: model || undefined,
      breakdown,
      extraId: messageId,
      collectorCallId: messageId,
      extraMetadata: {
        harness: "opencode",
        billingMode: info.billingMode,
        ...(providerId ? { providerId: providerId.slice(0, 80) } : {}),
        ...(durationMs !== null ? { durationMs } : {}),
        ...(typeof data.agent === "string" && data.agent ? { agent: data.agent.slice(0, 80) } : {}),
        ...(typeof data.model?.variant === "string" && data.model.variant
          ? { variant: data.model.variant.slice(0, 80) }
          : {}),
        ...(typeof data.finish === "string" && data.finish ? { finish: data.finish.slice(0, 80) } : {}),
        ...(Number.isFinite(cost) && cost > 0 ? { reportedCostUsd: Number(cost.toFixed(9)) } : {}),
      },
    });
    for (const event of events_) {
      event.confidence = "actual";
      if (event.metadata?.tokenType === "output" && reasoning > 0) {
        event.metadata.reasoningTokens = reasoning;
        event.metadata.outputTokensExcludingReasoning = output;
      }
    }
    events.push(...events_);
  }
  return events;
}

/** fx model ids carry a vendor prefix ("grok/grok-4.6", "xai/grok-4.1-fast"). */
export function fxModelName(model) {
  const raw = typeof model === "string" ? model.trim() : "";
  const slash = raw.lastIndexOf("/");
  return slash >= 0 ? raw.slice(slash + 1) : raw;
}

/**
 * Parse ~/.fx/usage.jsonl.  Only `kind: "generation"` facts count; `pending`,
 * `incident` and `coverage` rows are bookkeeping.  Fact ids (gen_...) are
 * unique, so they are the stable event key.  xAI semantics: input_tokens is
 * inclusive of cache reads and output_tokens includes reasoning.
 */
export function parseFxUsageJsonl(text) {
  const events = [];
  const seen = new Set();
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    let obj;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (obj?.kind !== "generation") continue;
    const fact = obj.fact;
    if (!fact || typeof fact !== "object" || typeof fact.id !== "string" || !fact.id) continue;
    if (seen.has(fact.id)) continue;
    seen.add(fact.id);
    const occurredAtIso = isoTimestamp(Number(fact.created_at_ms), null);
    if (!occurredAtIso) continue;
    const model = fxModelName(fact.model);
    const breakdown = splitInclusiveCache({
      input: fact.input_tokens,
      output: fact.output_tokens,
      cacheRead: fact.cache_read_tokens,
      cacheCreation: fact.cache_write_tokens,
    });
    const reasoning = finiteCount(fact.reasoning_tokens);
    const searches = finiteCount(fact.billable_web_search_calls);
    const parsed = tokenEventsFromBreakdown({
      producerId: FX_PRODUCER_ID,
      provider: "xai",
      service: "fx",
      sessionKey: "fx",
      occurredAtIso,
      model: model || undefined,
      breakdown,
      extraId: fact.id,
      extraMetadata: {
        harness: "fx",
        billingMode: "payg",
        ...(typeof fact.model === "string" && fact.model !== model ? { rawModel: fact.model.slice(0, 120) } : {}),
        ...(searches > 0 ? { billableWebSearchCalls: searches } : {}),
      },
    });
    for (const event of parsed) {
      event.confidence = "actual";
      if (event.metadata?.tokenType === "output" && reasoning > 0) {
        event.metadata.reasoningTokens = reasoning;
      }
    }
    events.push(...parsed);
  }
  return events;
}

export function chunkEvents(events, size = MAX_EVENTS_PER_BATCH) {
  const chunks = [];
  for (let i = 0; i < events.length; i += size) {
    chunks.push(events.slice(i, i + size));
  }
  return chunks;
}

export function filterEventsSince(events, since) {
  if (!since) return events;
  const t = since.getTime();
  return events.filter((event) => {
    const at = Date.parse(event.occurredAt);
    return Number.isFinite(at) && at >= t;
  });
}

/**
 * True when an acknowledgement accounts for every event it received.
 *
 * The receiver counts a replayed event as a duplicate and a retention-tombstoned
 * one as pruned, so the counters always add up:  persisted + duplicates +
 * pruned + rejected === received.  A collector that drops a counter cannot tell
 * a stored batch from a lost one (UM-1686), so the counters travel with the
 * acknowledgement all the way to the collector's log line.
 */
export function usageIngestAckAddsUp(ack) {
  const received = Number(ack?.received ?? 0);
  const accounted =
    Number(ack?.persisted ?? 0) +
    Number(ack?.duplicates ?? 0) +
    Number(ack?.pruned ?? 0) +
    Number(ack?.rejected ?? 0) +
    Number(ack?.conflicted ?? 0);
  return accounted === received;
}

export async function postUsageBatches({
  events,
  ingestUrl,
  ingestToken,
  producerId,
  producerInstanceId,
  checkpointKey,
  dryRun = false,
  log = console.log,
}) {
  const bodyFor = (batch) => ({
    schemaVersion: 2,
    producerId,
    producerInstanceId:
      producerInstanceId || process.env.USAGE_MACHINE_ID?.trim() || hostname(),
    events: batch,
  });
  if (dryRun) {
    log(`--dry-run; would send ${events.length} event(s) as ${chunkEvents(events).length} batch(es)`);
    return { received: 0, persisted: 0, duplicates: 0, pruned: 0, rejected: 0, conflicted: 0, dryRun: true, events };
  }
  let sentryRoot;
  let sentryConfig;
  let spoolError;
  try {
    sentryConfig = collectorSentryConfig(process.env, producerId);
    // The checkpoint key travels with the identity, because the outbox's
    // identity row is written on this path: a collector whose passes always
    // find events would otherwise never record which checkpoint governs its
    // outbox, and the sweep could not prune it.
    if (sentryConfig) sentryRoot = await enqueueCollectorSentry(events, { producerId, producerInstanceId: bodyFor([]).producerInstanceId, checkpointKey }, sentryConfig);
  } catch {
    spoolError = true;
    log("WARNING: collector Sentry outbox unavailable; Usage Monitor delivery continues");
  }
  const sentryDelivery = sentryRoot
    ? drainCollectorSentry(sentryRoot, sentryConfig).catch(() => ({ pending: true }))
    : Promise.resolve({ pending: false });
  if (!ingestToken) { await sentryDelivery; throw new Error("Missing ingest token"); }
  let received = 0;
  let persisted = 0;
  let duplicates = 0;
  let pruned = 0;
  let rejected = 0;
  let conflicted = 0;
  const batches = chunkEvents(events);
  for (let i = 0; i < batches.length; i += 1) {
    const batch = batches[i];
    let parsed;
    try { parsed = await postBatchIsolatingConflicts({
      ingestUrl,
      ingestToken,
      bodyFor,
      events: batch,
      log,
    }); } catch (error) { await sentryDelivery; throw error; }
    received += parsed.received;
    persisted += parsed.persisted;
    duplicates += parsed.duplicates;
    pruned += parsed.pruned;
    rejected += parsed.rejected;
    conflicted += parsed.conflicted;
    // Authenticated ingest allows 10 req / 1s.  A 400-day backfill is 100+
    // batches; blasting them trips 429 and aborts the rest of history.
    if (i < batches.length - 1) {
      await sleep(120);
    }
  }
  if (conflicted > 0) {
    log(`WARNING: ${conflicted} event(s) skipped as idempotency conflicts (already stored with different content)`);
  }
  if (sentryRoot) {
    const result = await sentryDelivery;
    if (result.pending) log("WARNING: collector Sentry delivery pending in durable outbox");
    if (result.quarantined) log(`WARNING: ${result.quarantined} collector Sentry event(s) quarantined in durable outbox`);
  }
  // UM has already acknowledged these rows; retaining the source checkpoint
  // only retries their idempotent replay until the Sentry spool is durable.
  if (spoolError) {
    const failure = new Error("Usage Monitor delivered; collector Sentry outbox failed, checkpoint must not advance");
    failure.code = "sentry_outbox_failed";
    throw failure;
  }
  // The acknowledgement has to add up:  every received event is persisted, a
  // duplicate, pruned, rejected, or one of the conflicts this pass isolated.
  // A batch that does not add up is a batch whose fate is unknown, and that
  // has to be loud rather than quiet (UM-1686).
  if (!usageIngestAckAddsUp({ received, persisted, duplicates, pruned, rejected, conflicted })) {
    log(
      `WARNING: the ingest acknowledgement does not add up: received=${received} persisted=${persisted} ` +
        `duplicates=${duplicates} pruned=${pruned} rejected=${rejected} conflicted=${conflicted}`
    );
  }
  return { received, persisted, duplicates, pruned, rejected, conflicted };
}

/**
 * The ingest endpoint answers 409 idempotency_conflict for the WHOLE batch when
 * any one event collides with a stored row that has different content (UM-1469:
 * a hostname rename did this to every replayed event, and the collector, which
 * only advances its checkpoint after a clean ack, re-sent the same poisoned
 * batch for a month).  A conflict means the row is already stored, so the right
 * response is to isolate the colliding event(s) by halving the batch, log each
 * key loudly, and let everything else land.
 */
async function postBatchIsolatingConflicts({ ingestUrl, ingestToken, bodyFor, events, log }) {
  try {
    const parsed = await postUsageBatchWithRetry({
      ingestUrl,
      ingestToken,
      body: bodyFor(events),
      log,
    });
    return {
      received: parsed.received,
      persisted: parsed.persisted,
      duplicates: parsed.duplicates ?? 0,
      pruned: parsed.pruned ?? 0,
      rejected: parsed.rejected,
      conflicted: 0,
    };
  } catch (error) {
    if (error?.code !== "idempotency_conflict") throw error;
    if (events.length === 1) {
      log(
        `skipping event ${events[0].eventId} (${events[0].label ?? events[0].metricType}): ${error.message}`
      );
      return { received: 1, persisted: 0, duplicates: 0, pruned: 0, rejected: 0, conflicted: 1 };
    }
    const mid = Math.ceil(events.length / 2);
    const total = { received: 0, persisted: 0, duplicates: 0, pruned: 0, rejected: 0, conflicted: 0 };
    for (const half of [events.slice(0, mid), events.slice(mid)]) {
      const part = await postBatchIsolatingConflicts({
        ingestUrl,
        ingestToken,
        bodyFor,
        events: half,
        log,
      });
      total.received += part.received;
      total.persisted += part.persisted;
      total.duplicates += part.duplicates;
      total.pruned += part.pruned;
      total.rejected += part.rejected;
      total.conflicted += part.conflicted;
      await sleep(120);
    }
    return total;
  }
}

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function postUsageBatchWithRetry({ ingestUrl, ingestToken, body, log }) {
  const maxAttempts = 8;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    let response;
    let text;
    let parsed = null;
    try {
      response = await fetch(ingestUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-usage-telemetry-version": "2",
          authorization: `Bearer ${ingestToken}`,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(30_000),
      });
      text = await response.text();
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = null;
      }
    } catch (networkError) {
      const waitMs = Math.min(60_000, Math.pow(2, attempt) * 1000);
      log(
        `ingest network error (${networkError instanceof Error ? networkError.name : "unknown"}) on attempt ${attempt}/${maxAttempts}; retry in ${waitMs}ms`
      );
      if (attempt === maxAttempts) {
        throw networkError;
      }
      await sleep(waitMs);
      continue;
    }
    if (response.status === 429 || response.status >= 500) {
      const retryAfter = Number(parsed?.error?.retryAfterSeconds);
      // A server that names its own retry delay knows when it will be
      // back; honor it.  An edge proxy answering 502/503 for a restarting
      // container sends no such direction, and the old flat 2-second retry
      // exhausted all 8 attempts inside one routine restart window — the
      // Usage Monitor container swap refuses ingest for ~25-45 seconds
      // (measured 2026-12-11: ~21s of fast 503s; 2026-12-22: collector
      // ticks at 05:12Z and 22:26Z died against the container's SIGTERM
      // restarts at those minutes), failing the whole tick.  Without a
      // server-directed delay, back off exponentially — the same curve the
      // network-error path below already uses — so the waits span ~3
      // minutes across the attempts and a tick that lands in a restart
      // window rides through it.
      const waitMs = Math.min(
        60_000,
        Number.isFinite(retryAfter) && retryAfter > 0
          ? retryAfter * 1000
          : Math.pow(2, attempt) * 1000
      );
      log(
        `ingest HTTP ${response.status} (attempt ${attempt}/${maxAttempts}); retry in ${waitMs}ms`
      );
      if (attempt === maxAttempts) {
        const failure = new Error(
          `Ingest rejected the batch (HTTP ${response.status}) after ${maxAttempts} attempts`,
        );
        failure.status = response.status;
        failure.code = typeof parsed?.error?.code === "string" ? parsed.error.code : undefined;
        throw failure;
      }
      await sleep(waitMs);
      continue;
    }
    if (!response.ok && response.status !== 202) {
      const detail = parsed?.error?.message ? `: ${String(parsed.error.message).slice(0, 300)}` : "";
      const failure = new Error(`Ingest rejected the batch (HTTP ${response.status})${detail}`);
      failure.status = response.status;
      failure.code = typeof parsed?.error?.code === "string" ? parsed.error.code : undefined;
      throw failure;
    }
    if (!isCompleteUsageIngestAck(parsed, body.events.length)) {
      const waitMs = Math.min(60_000, Math.pow(2, attempt) * 1000);
      log(`ingest returned an ambiguous acknowledgement on attempt ${attempt}/${maxAttempts}; retry in ${waitMs}ms`);
      if (attempt === maxAttempts) {
        const failure = new Error("Ingest returned an ambiguous acknowledgement after 8 attempts");
        failure.status = response.status;
        failure.ambiguousAck = true;
        throw failure;
      }
      await sleep(waitMs);
      continue;
    }
    return parsed;
  }
  throw new Error("Ingest retry loop exhausted");
}

export function isCompleteUsageIngestAck(ack, expectedReceived) {
  if (!ack || typeof ack !== "object" || Array.isArray(ack)) return false;
  const counts = [ack.received, ack.persisted, ack.duplicates, ack.pruned, ack.rejected];
  if (!counts.every((value) => Number.isInteger(value) && value >= 0)) return false;
  return ack.received === expectedReceived &&
    ack.persisted + ack.duplicates + ack.pruned + ack.rejected === ack.received;
}
