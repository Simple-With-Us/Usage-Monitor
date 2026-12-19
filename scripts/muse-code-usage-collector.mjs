#!/usr/bin/env node
// Mac-side quota collector for Meta's Muse Code (NOT Anthropic's Muse CLI,
// NOT MiniMax's mcode).  This is a tiny tool that:
//   1. Default: runs `muse usage --json` (the Muse CLI reads its own keychain
//      item, so no `security` call and no macOS prompt).  Legacy opt-in
//      (MUSE_CODE_SOURCE=keychain): reads the OAuth access token from the
//      keychain (service "ai.meta.dev.credentials", account "meta") and
//      POSTs to https://api.meta.ai/muse-code/key with that Bearer token.
//   3. Emits one "quota" event per remaining-percent window
//      (5h rolling + weekly) via the existing /api/ingest/usage contract.
//      When the CLI reports `allowance: null` with reason
//      "server_sent_no_usage" (the current 5h window has not started —
//      no Muse Code use yet), it publishes nothing for that poll: the
//      allowlisted diagnostic line records the class, and the last real
//      readings stand until an authentic payload replaces them.  An
//      earlier version emitted a synthetic untouched-5h event (100%
//      remaining, no reset) for this class; downstream that read as a
//      real fresh measurement, so the class now emits zero events.
//
// Why this runs on the Mac and not on the server: the /muse-code/key endpoint
// is the one the Meta CLI itself calls with the OAuth token it stored in the
// user's keychain.  A server-side connector impersonating that product stays
// out by the same owner ruling that keeps the subscription-quota-collector on
// the laptop (issue #1411, 2026-09-03).  Tokens stay on the Mac.
//
// Usage:
//   node scripts/muse-code-usage-collector.mjs [--dry-run] [--debug]
//
// Env:
//   USAGE_INGEST_MUSE_CODE  - per-producer scoped token, the value half of the
//                             "muse-code:<token>" pair added to
//                             USAGE_INGEST_PRODUCER_TOKENS.  Falls back to
//                             USAGE_INGEST_TOKEN.
//   USAGE_MONITOR_INGEST_URL - defaults to https://usage.jays.services/api/ingest/usage
//   MUSE_CODE_KEYCHAIN_SERVICE - defaults to "ai.meta.dev.credentials"
//   MUSE_CODE_KEYCHAIN_ACCOUNT - defaults to "meta"
//   MUSE_CODE_KEYCHAIN_TIMEOUT_MS - defaults to 9_000 (8–10s per the brief)
//
// SECRETS:
//   The keychain entry holds the OAuth access token.  We read it via
//   `security find-generic-password -w` and never log, persist, or echo the
//   token or the raw keychain stdout.  We also never log the HTTP response
//   body under any flag — it carries the API key id, plan, and account
//   email — and we treat 3xx as an error (no redirect-following).

import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";

import { postUsageBatches } from "./lib/session-token-collectors.mjs";
import { resolveCollectorToken } from "./lib/muse-code-run-session-token-collector.mjs";
import {
  buildProducerLivenessEvent,
  buildQuotaEvent,
  clampPercent,
  toIsoTimestamp,
} from "./lib/quota-event.mjs";

const execFileAsync = promisify(execFile);

const PRODUCER_ID = "muse-code";
const PROVIDER = "muse-code";
const SERVICE = "muse-code";

const KEYCHAIN_SERVICE = process.env.MUSE_CODE_KEYCHAIN_SERVICE || "ai.meta.dev.credentials";
const KEYCHAIN_ACCOUNT = process.env.MUSE_CODE_KEYCHAIN_ACCOUNT || "meta";
const KEYCHAIN_TIMEOUT_MS = (() => {
  const raw = Number(process.env.MUSE_CODE_KEYCHAIN_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : 9_000;
})();
const KEYCHAIN_MAX_STDOUT_BYTES = 1_048_576;

const KEY_ENDPOINT = "https://api.meta.ai/muse-code/key";
const REQUEST_TIMEOUT_MS = 20_000;

const INGEST_URL =
  process.env.USAGE_MONITOR_INGEST_URL ||
  "https://usage.jays.services/api/ingest/usage";

const DRY_RUN = process.argv.includes("--dry-run");
const DEBUG = process.argv.includes("--debug");

const LOG_PREFIX = "[muse-code-usage-collector]";

function log(message) {
  console.log(`${LOG_PREFIX} ${message}`);
}

function debugLog(message) {
  if (DEBUG) console.log(`${LOG_PREFIX} [debug] ${message}`);
}

// ---------------------------------------------------------------- helpers ---

/** macOS keychain read for the Muse Code OAuth access token.
 *
 *  Returns the access_token string (trimmed) or null on:
 *    - non-darwin host
 *    - execFile timeout / non-zero exit (keychain ACL prompt, missing entry)
 *    - non-JSON stdout (legacy / wrong entry shape)
 *    - JSON without a string access_token
 *
 *  Never logs or echoes the token.  On darwin, every failure path prints the
 *  explicit Always-Allow hint and returns null so the caller can skip cleanly.
 */
export async function readMuseCodeAccessTokenFromKeychain({
  execFileImpl = execFileAsync,
  platform = process.platform,
  service = KEYCHAIN_SERVICE,
  account = KEYCHAIN_ACCOUNT,
  timeoutMs = KEYCHAIN_TIMEOUT_MS,
  maxBuffer = KEYCHAIN_MAX_STDOUT_BYTES,
} = {}) {
  if (platform !== "darwin") {
    log(
      `not on macOS; keychain unavailable for "${service}"; muse-code quota is skipped on non-darwin hosts (the access token never leaves the laptop).`,
    );
    return null;
  }
  let stdout = "";
  try {
    const result = await execFileImpl(
      "security",
      ["find-generic-password", "-s", service, "-a", account, "-w"],
      {
        timeout: timeoutMs,
        maxBuffer,
        encoding: "utf8",
      },
    );
    stdout = String(result?.stdout ?? "");
  } catch (error) {
    // execFile's timeout kills the child with SIGTERM; its rejection has
    // code=null, signal=SIGTERM, killed=true (not ETIMEDOUT).  A non-zero
    // exit from a keychain ACL prompt (rc=36 "user interaction not allowed")
    // lands here too.  Both are operator-visible: the first read needs an
    // "Always Allow" grant.
    if (
      error &&
      typeof error === "object" &&
      error.killed === true &&
      error.signal === "SIGTERM"
    ) {
      log(
        `muse-code: macOS keychain lookup for "${service}" timed out after ${timeoutMs}ms; ` +
          'the keychain entry exists but the first read from this process / LaunchAgent ' +
          'needs a one-time "Always Allow" grant so subsequent reads succeed.  Open ' +
          "Keychain Access, search for the entry, open it, click \"Access Control\", " +
          'and add this collector (e.g. /opt/homebrew/bin/node) with "Allow" once — ' +
          "after that the keychain returns the token without prompting.  Nothing will " +
          "appear for Muse Code in Usage Monitor until the grant is in place.  " +
          "Skipping this run (exit 0, zero events).",
      );
      return null;
    }
    const code = error && typeof error === "object" ? error.code : null;
    log(
      `muse-code: macOS keychain lookup for "${service}" failed` +
          (code ? ` (${code})` : "") +
          "; the keychain entry exists but the first read from this process / LaunchAgent " +
          'needs a one-time "Always Allow" grant so subsequent reads succeed.  Open ' +
          "Keychain Access, search for the entry, open it, click \"Access Control\", " +
          'and add this collector (e.g. /opt/homebrew/bin/node) with "Allow" once — ' +
          "after that the keychain returns the token without prompting.  Nothing will " +
          "appear for Muse Code in Usage Monitor until the grant is in place.  " +
          "Skipping this run (exit 0, zero events).",
    );
    return null;
  }
  const trimmed = stdout.trim();
  if (!trimmed) {
    log(
      `muse-code: macOS keychain entry "${service}" returned empty content; ` +
        "expected a JSON object with a string access_token.  Nothing will appear " +
        "for Muse Code in Usage Monitor until the entry shape is correct.  " +
        "Skipping this run (exit 0, zero events).",
    );
    return null;
  }
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    log(
      `muse-code: macOS keychain entry "${service}" returned non-JSON content; ` +
        "the CLI may have stored a non-standard payload.  Nothing will appear " +
        "for Muse Code in Usage Monitor until the entry shape is correct.  " +
        "Skipping this run (exit 0, zero events).",
    );
    return null;
  }
  if (!parsed || typeof parsed !== "object") {
    log(
      `muse-code: macOS keychain entry "${service}" returned an unexpected JSON shape; ` +
        "expected a JSON object with a string access_token.  Nothing will appear " +
        "for Muse Code in Usage Monitor until the entry shape is correct.  " +
        "Skipping this run (exit 0, zero events).",
    );
    return null;
  }
  // scan:allow(parsed keychain payload field, not a credential literal)
  const token = parsed.access_token;
  if (typeof token !== "string" || !token.trim()) {
    log(
      `muse-code: macOS keychain entry "${service}" is missing a string access_token; ` +
        "the CLI may have stored a non-standard payload.  Nothing will appear " +
        "for Muse Code in Usage Monitor until the entry shape is correct.  " +
        "Skipping this run (exit 0, zero events).",
    );
    return null;
  }
  return token.trim();
}

// ------------------------------------------------------------ muse CLI ---

// launchd gives jobs a minimal PATH, so default to the installer's location.
const MUSE_BIN = process.env.MUSE_CODE_BIN || join(homedir(), ".local", "bin", "muse");
const MUSE_CLI_TIMEOUT_MS = 20_000;

/**
 * Map the `muse usage --json` allowance object to the payload shape the
 * parser below reads.  Returns null when the allowance has no usable window.
 * Only numbers and timestamps are copied; nothing else from the CLI output
 * is kept.
 */
export function payloadFromMuseUsage(usage) {
  const allowance = usage && typeof usage === "object" ? usage.allowance : null;
  if (!allowance || typeof allowance !== "object") return null;
  const pick = (w) =>
    w && typeof w === "object"
      ? { used_percent: w.usedPercent, resets_at: w.resetsAtMs }
      : undefined;
  const subs_usage = { window: pick(allowance.window), weekly: pick(allowance.weekly) };
  if (!subs_usage.window && !subs_usage.weekly) return null;
  return { subs_usage };
}

/** The CLI's reason string for "the subscription is live but the server has
 *  no usage to report" — its hint reads "this can happen before your first
 *  use in a new window".  In this state the server sends no usage object at
 *  all (weekly included), so payloadFromMuseUsage returns null even though
 *  the CLI worked and the subscription is fine. */
export const MUSE_CODE_NO_USAGE_REASON = "server_sent_no_usage";

/**
 * The machine-readable `reason` from a `muse usage --json` document whose
 * allowance is null, or null when the document carries an allowance or no
 * usable reason.  Keeping this distinct from a dead CLI is the point: a
 * stated reason means the CLI worked and the subscription answered, so
 * the poll is recorded under its own class, and folding it into
 * "muse-cli-unavailable" hid a multi-day Muse Code outage
 * (2026-12-04 → 2026-12-07) behind a label claiming the CLI was broken.
 */
export function noAllowanceReasonFromMuseUsage(usage) {
  if (!usage || typeof usage !== "object") return null;
  if (usage.allowance != null) return null;
  return typeof usage.reason === "string" && usage.reason ? usage.reason : null;
}

/**
 * Read the allowance through the Muse CLI itself (`muse usage --json`).  The
 * CLI owns the keychain item and reads it without a prompt, so this
 * collector never calls `security` against an item the Muse app rewrites on
 * every token refresh (each rewrite reset the access list and re-raised the
 * macOS prompt).  Returns a tagged state — payload, no-usage (the
 * server_sent_no_usage window state), no-allowance (any other stated
 * reason), or unavailable (CLI missing, signed out, timed out, or printed
 * something unusable).  readMuseUsageViaCli below keeps the old
 * payload-or-null shape for callers that only want readings.  Never logs
 * CLI output.
 */
export async function readMuseUsageStateViaCli({
  execFileImpl = execFileAsync,
  bin = MUSE_BIN,
  timeoutMs = MUSE_CLI_TIMEOUT_MS,
  retryDelayMs = 1_000,
} = {}) {
  const first = await readMuseUsageStateOnce({ execFileImpl, bin, timeoutMs }, true);
  if (first.kind !== "unavailable") return first;
  // One retry: a single transient CLI failure — a timeout under load, a
  // momentary keychain stall — must not skip the whole poll (the Dec 18,
  // 2026 census counted seven such skips against sixty-five completed
  // polls).  A genuinely missing or signed-out CLI fails both attempts
  // and still lands on unavailable, one short delay later.
  if (retryDelayMs > 0) {
    await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
  }
  return readMuseUsageStateOnce({ execFileImpl, bin, timeoutMs }, false);
}

async function readMuseUsageStateOnce({ execFileImpl, bin, timeoutMs }, willRetry) {
  let stdout = "";
  try {
    const result = await execFileImpl(bin, ["usage", "--json"], {
      timeout: timeoutMs,
      maxBuffer: KEYCHAIN_MAX_STDOUT_BYTES,
      encoding: "utf8",
    });
    stdout = String(result?.stdout ?? "");
  } catch {
    log(
      willRetry
        ? "muse usage --json failed (CLI missing, signed out, or timed out); retrying once."
        : "muse usage --json failed (CLI missing, signed out, or timed out); skipping this run.",
    );
    return { kind: "unavailable" };
  }
  let parsed;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    log(
      willRetry
        ? "muse usage --json printed non-JSON; retrying once."
        : "muse usage --json printed non-JSON; skipping this run.",
    );
    return { kind: "unavailable" };
  }
  const payload = payloadFromMuseUsage(parsed);
  if (payload) return { kind: "payload", payload };
  const reason = noAllowanceReasonFromMuseUsage(parsed);
  if (reason === MUSE_CODE_NO_USAGE_REASON) return { kind: "no-usage", reason };
  if (reason) return { kind: "no-allowance", reason };
  return { kind: "unavailable" };
}

export async function readMuseUsageViaCli(options = {}) {
  const state = await readMuseUsageStateViaCli(options);
  return state.kind === "payload" ? state.payload : null;
}

// ----------------------------------------------------------------- parse ---

/**
 * Pure parser from a parsed `/muse-code/key` JSON payload to two
 * quota-window readings (5h rolling + weekly).  Returns `[]` (not throws)
 * when the payload is missing, the subscription is inactive, or `subs_usage`
 * is absent / malformed.  This keeps the collector from ever emitting a
 * misleading "0% remaining" event when Meta simply didn't include the field.
 *
 * `observedAt` is the wall-clock at parse time and is the value the caller
 * should pass to `occurredAtIso`.  It defaults to `new Date()` and is
 * surfaced separately so the function has no hidden global clock.
 */
export function quotaReadingsFromMuseCode(payload, { observedAt = new Date() } = {}) {
  if (!payload || typeof payload !== "object") return [];
  // is_subs_active false => subscription not currently enabled.  Emit zero
  // events: a fake 0% reading would surface as "Muse Code plan exhausted"
  // on the dashboard when the user simply hasn't subscribed.
  if (payload.is_subs_active === false) return [];
  const subsUsage = payload.subs_usage;
  if (!subsUsage || typeof subsUsage !== "object") return [];

  const observedIso = observedAt.toISOString();
  const readings = [];
  // Pass the payload's own tier marker through (kody re-review): the guard
  // above rejects only strict `false`, so a missing field must NOT be
  // recorded as `true` in metadata.  `undefined` drops out on JSON
  // serialization, which is the honest representation of "unknown".
  const subsActive = payload.is_subs_active;

  const window = subsUsage.window;
  if (window && typeof window === "object") {
    const usedRaw = window.used_percent;
    const resetAt = toIsoTimestamp(window.resets_at);
    // Number(null) === 0 is finite, so we must also reject null / undefined /
    // non-numbers explicitly.  A present-but-non-numeric value (e.g. "nope")
    // is treated the same as a missing field: the window is skipped, not
    // emitted as a fake 100%.
    if (typeof usedRaw === "number" && Number.isFinite(usedRaw)) {
      const remaining = clampPercent(100 - usedRaw);
      readings.push({
        bucketId: "rolling-5h",
        label: "5h window",
        quotaWindow: "5h",
        remainingPercent: remaining,
        usedPercent: clampPercent(usedRaw),
        resetAt,
        planType: null,
        modelId: null,
        remainingUnknown: false,
        isExhausted: remaining === 0,
        // Owner scope note (2026-10-05): the only tier signal the reversed
        // /muse-code/key payload exposes is is_subs_active.  We pass the
        // payload's own value through metadataExtras so buildQuotaEvent
        // surfaces it as the canonical tier marker on every event; a missing
        // field stays missing rather than being recorded as true.
        // planType stays null: the payload does not name a tier.  No
        // bonus-credits field exists on the payload, so we do not invent one.
        metadataExtras: { is_subs_active: subsActive },
      });
    }
  }

  const weekly = subsUsage.weekly;
  if (weekly && typeof weekly === "object") {
    const usedRaw = weekly.used_percent;
    const resetAt = toIsoTimestamp(weekly.resets_at);
    if (typeof usedRaw === "number" && Number.isFinite(usedRaw)) {
      const remaining = clampPercent(100 - usedRaw);
      readings.push({
        bucketId: "weekly",
        label: "weekly",
        quotaWindow: "weekly",
        remainingPercent: remaining,
        usedPercent: clampPercent(usedRaw),
        resetAt,
        planType: null,
        modelId: null,
        remainingUnknown: false,
        isExhausted: remaining === 0,
        metadataExtras: { is_subs_active: subsActive },
      });
    }
  }

  // Expose observedAt so the caller can stamp every event with the same wall
  // clock without re-reading it; tests assert exact equality.
  for (const reading of readings) {
    reading.observedAtIso = observedIso;
  }
  return readings;
}

/** Pure parser from a payload to the full quota event array (the shape the
 *  collector actually posts).  Convenience wrapper that mirrors the pattern
 *  used by the other collectors. */
export function quotaEventsFromMuseCode(payload, observedAt = new Date()) {
  const occurredAtIso = (observedAt instanceof Date ? observedAt : new Date()).toISOString();
  return quotaReadingsFromMuseCode(payload, { observedAt: new Date(occurredAtIso) }).map((reading) =>
    buildQuotaEvent({
      provider: PROVIDER,
      service: SERVICE,
      reading,
      source: "api.meta.ai",
      occurredAtIso,
    }),
  );
}

// ------------------------------------------------------- poll diagnostics ---

/**
 * Allowlisted per-poll diagnostics (CC-237 seq 544): the response class and
 * two weekly-presence booleans — raw (the payload this poll actually received
 * carries a weekly object) and normalized (the parser emitted a weekly
 * reading from it).  These three fields are the ONLY facts the diagnostics
 * line carries: no payload, no values, no identifiers.  They exist so a
 * one-window pass can be told apart from the log alone — the server sent no
 * weekly, a weekly arrived but did not normalize, or a weekly arrived and
 * normalized — without logging the response.
 */
export function museCodePollDiagnostics(payload, events = []) {
  const subsUsage =
    payload && typeof payload === "object" ? payload.subs_usage : null;
  const hasSubsUsage = !!subsUsage && typeof subsUsage === "object";
  const rawWindowPresent =
    hasSubsUsage && !!subsUsage.window && typeof subsUsage.window === "object";
  const rawWeeklyPresent =
    hasSubsUsage && !!subsUsage.weekly && typeof subsUsage.weekly === "object";
  let responseClass;
  if (!payload || typeof payload !== "object") responseClass = "no_payload";
  else if (payload.is_subs_active === false) responseClass = "subs_inactive";
  else if (!hasSubsUsage) responseClass = "subs_usage_absent";
  else if (rawWindowPresent && rawWeeklyPresent) responseClass = "windows_both";
  else if (rawWindowPresent) responseClass = "window_only";
  else if (rawWeeklyPresent) responseClass = "weekly_only";
  else responseClass = "windows_none";
  const normalizedWeeklyPresent = (events ?? []).some(
    (event) => event?.metadata?.quotaWindow === "weekly",
  );
  return { responseClass, rawWeeklyPresent, normalizedWeeklyPresent };
}

/** The one-line diagnostics record for a poll (see museCodePollDiagnostics). */
export function museCodePollDiagnosticsLine(diagnostics) {
  return (
    `poll diagnostics: response-class=${diagnostics.responseClass} ` +
    `raw-weekly-present=${diagnostics.rawWeeklyPresent} ` +
    `normalized-weekly-present=${diagnostics.normalizedWeeklyPresent}`
  );
}

// ----------------------------------------------------------------- http ---

/**
 * Fetch the /muse-code/key envelope for the given bearer token.
 * Never follows redirects (3xx is treated as an error); never logs the
 * response body (it carries the API key id, plan and account email).  The
 * caller never sees the bearer or any header value either.
 */
export async function fetchMuseCodeKey(accessToken, {
  fetchImpl = (url, init) => fetch(url, init),
  url = KEY_ENDPOINT,
  timeoutMs = REQUEST_TIMEOUT_MS,
} = {}) {
  let response;
  try {
    response = await fetchImpl(url, {
      method: "POST",
      // `redirect: "manual"` makes a 3xx resolve as `type: "opaqueredirect"`
      // with status 0; the catch below promotes that to a clean error.
      redirect: "manual",
      headers: {
        authorization: `Bearer ${accessToken}`,
        "x-api-version": "1.0.0",
        accept: "application/json",
        "content-type": "application/json",
      },
      body: "{}",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    const cause = error && typeof error === "object" ? error.cause : null;
    const code =
      cause && typeof cause === "object" ? cause.code || cause.errno || cause.syscall : null;
    if (error && error.name === "TimeoutError") {
      throw new Error("timeout from api.meta.ai");
    }
    throw new Error(`fetch failed from api.meta.ai${code ? ` (${code})` : ""}`);
  }
  if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) {
    throw new Error(`unexpected redirect from api.meta.ai (HTTP ${response.status || "3xx"})`);
  }
  if (!response.ok) {
    // Deliberately do not include the response body: it can carry the API
    // key id and account email.
    if (response.status === 401 || response.status === 403) {
      const error = new Error(`authorization required from api.meta.ai (HTTP ${response.status})`);
      error.code = "MUSE_CODE_AUTH_REQUIRED";
      throw error;
    }
    throw new Error(`HTTP ${response.status} from api.meta.ai`);
  }
  let parsed = null;
  try {
    parsed = await response.json();
  } catch {
    throw new Error("Non-JSON response from api.meta.ai");
  }
  return parsed;
}

// ----------------------------------------------------------------- main ---

export async function collectMuseCode({
  execFileImpl = execFileAsync,
  fetchImpl,
  platform = process.platform,
  now = new Date(),
  source = process.env.MUSE_CODE_SOURCE === "keychain" ? "keychain" : "cli",
} = {}) {
  if (source === "cli") {
    const state = await readMuseUsageStateViaCli({ execFileImpl });
    if (state.kind === "payload") {
      const cliEvents = quotaEventsFromMuseCode(state.payload, now);
      return {
        provider: PROVIDER,
        diagnostics: museCodePollDiagnostics(state.payload, cliEvents),
        status: cliEvents.length === 0 ? "skipped" : "ok",
        ...(cliEvents.length === 0 ? { reason: "no-quota-windows" } : {}),
        events: cliEvents,
      };
    }
    if (state.kind === "no-usage") {
      // The server sent no usage for this window, so there is no reading
      // to publish: zero events — no numeric quota, no reset.  The last
      // real 5h and weekly readings stand untouched as measurements, and
      // no alert/nudge logic sees a value for this poll.  (This branch
      // used to emit a synthetic untouched-5h event; the read model took
      // it as a real fresh 100% measurement.)  What DOES advance is the
      // producer's liveness: main() posts a liveness record with status
      // `no_usage` for this skip, so the read side can tell a live
      // producer seeing an unstarted window from a dead one, without the
      // old readings ever looking newly measured.  The allowlisted
      // diagnostic still records the poll class, and main() logs it
      // before the skip line.
      return {
        provider: PROVIDER,
        diagnostics: {
          responseClass: "server_sent_no_usage",
          rawWeeklyPresent: false,
          normalizedWeeklyPresent: false,
        },
        status: "skipped",
        reason: "muse-cli-no-usage",
        events: [],
      };
    }
    if (state.kind === "no-allowance") {
      // The CLI answered but reported no allowance for another stated
      // reason (for example no active subscription).  Name it distinctly:
      // "muse-cli-unavailable" is reserved for the CLI actually failing,
      // because the folded label is what hid the December 2026 outage.
      log(
        `muse usage --json reported no allowance (${state.reason}); ` +
          "skipping this run (exit 0, zero events).",
      );
      return { provider: PROVIDER, status: "skipped", reason: "muse-cli-no-allowance", events: [] };
    }
    return { provider: PROVIDER, status: "skipped", reason: "muse-cli-unavailable", events: [] };
  }
  const accessToken = await readMuseCodeAccessTokenFromKeychain({ execFileImpl, platform });
  if (!accessToken) {
    return { provider: PROVIDER, status: "skipped", reason: "access-token-missing", events: [] };
  }
  let payload;
  try {
    payload = await fetchMuseCodeKey(accessToken, { fetchImpl });
  } catch (error) {
    if (error?.code === "MUSE_CODE_AUTH_REQUIRED") {
      // The keychain token itself was rejected (CLI signed out or the token
      // revoked).  That is a skip, not a failure: zero events, exit 0, and
      // the next tick retries quietly once the CLI holds a valid token.
      log(
        "muse-code: Meta rejected the keychain access token (401/403); " +
          "skipping this run (exit 0, zero events).  Sign in with the Muse " +
          "CLI so the keychain entry holds a valid token.",
      );
      return { provider: PROVIDER, status: "skipped", reason: "access-token-rejected", events: [] };
    }
    throw error;
  }
  if (DEBUG) debugLog("fetched /muse-code/key payload (keys omitted)");
  const events = quotaEventsFromMuseCode(payload, now);
  return {
    provider: PROVIDER,
    diagnostics: museCodePollDiagnostics(payload, events),
    status: events.length === 0 ? "skipped" : "ok",
    // Every skipped result carries a distinct reason so callers can tell
    // the skip causes apart: access-token-missing, access-token-rejected,
    // or no-quota-windows (inactive subscription or empty payload).
    ...(events.length === 0 ? { reason: "no-quota-windows" } : {}),
    events,
  };
}

/**
 * Map a collectMuseCode result onto the shared producer-liveness status
 * vocabulary (see PRODUCER_LIVENESS_STATUSES in scripts/lib/quota-event.mjs).
 * Pure and exported for tests: the mapping is the contract between this
 * collector's skip reasons and the `producerStatus` the read path projects.
 */
export function livenessStatusForMuseCodeResult(result) {
  if (result?.status === "ok") return "ok";
  switch (result?.reason) {
    case "muse-cli-no-usage":
      return "no_usage";
    case "muse-cli-no-allowance":
      return "no_allowance";
    case "no-quota-windows":
      return "no_quota_windows";
    case "access-token-missing":
      return "access_token_missing";
    case "access-token-rejected":
      return "access_token_rejected";
    default:
      return "unavailable";
  }
}

/**
 * Best-effort producer liveness post.  A liveness record is not a
 * measurement: it states only that this producer polled and what the poll
 * found, so the read side can keep the producer's windows marked current
 * (or, for `no_usage`, current with no activity in the current window)
 * instead of letting them read as stale while the producer is alive.  A
 * failed liveness post never changes the run's exit path — the next tick
 * retries — and never logs error detail.
 */
async function postLivenessBestEffort(status, { token } = {}) {
  if (DRY_RUN || !token) return;
  try {
    const ack = await postUsageBatches({
      events: [
        buildProducerLivenessEvent({
          provider: PROVIDER,
          service: SERVICE,
          source: "api.meta.ai",
          status,
        }),
      ],
      ingestUrl: INGEST_URL,
      ingestToken: token,
      producerId: PRODUCER_ID,
      dryRun: false,
      log,
    });
    log(
      `liveness (${status}) ack: ${JSON.stringify({ received: ack.received, persisted: ack.persisted, duplicates: ack.duplicates ?? 0, pruned: ack.pruned ?? 0, rejected: ack.rejected, conflicted: ack.conflicted ?? 0 })}`,
    );
  } catch {
    log(`liveness (${status}) post failed; continuing`);
  }
}

async function main() {
  const token = await resolveCollectorToken(["USAGE_INGEST_MUSE_CODE", "USAGE_INGEST_TOKEN"]);
  if (!token && !DRY_RUN) {
    log(
      "Missing USAGE_INGEST_MUSE_CODE or USAGE_INGEST_TOKEN. Ensure the token is injected or this collector's scoped Infisical token is available in the login Keychain.",
    );
    process.exit(1);
  }

  let result;
  try {
    result = await collectMuseCode();
  } catch (error) {
    log(`FAILED (${error instanceof Error ? error.message : String(error)})`);
    // The poll was attempted and the provider could not be read: record
    // liveness as `unavailable` so the read side can tell an attempted poll
    // from a producer that never ran.
    await postLivenessBestEffort("unavailable", { token });
    // A failed fetch is an operator-visible problem (not the keychain ACL
    // case, which already short-circuited inside readMuseCodeKey), so this
    // exit 1 is intentional: launchd will retry on the next 15-minute tick.
    process.exit(1);
  }

  if (result.diagnostics) log(museCodePollDiagnosticsLine(result.diagnostics));

  if (result.status === "skipped") {
    log(
      result.reason
        ? `skipped (${result.reason})`
        : result.events.length === 0
          ? "skipped (no quota windows emitted; keychain ACL or inactive subscription)"
          : "skipped",
    );
    // A skip publishes no measurement, but the poll happened: report
    // liveness with the mapped status (for `muse-cli-no-usage` that is
    // `no_usage` — the current window has not started) so the producer's
    // last-seen advances without any reading looking newly measured.
    await postLivenessBestEffort(livenessStatusForMuseCodeResult(result), { token });
    process.exit(0);
  }

  log(`parsed ${result.events.length} quota window(s):`);
  for (const event of result.events) {
    const remaining = event.credits == null ? "not reported" : `${event.credits}%`;
    log(
      `  - ${event.label}: ${remaining} remaining (resets ${event.metadata.resetAt ?? "unknown"})`,
    );
  }

  if (DRY_RUN) {
    // Dry-run logs a per-window summary only — never the full event payload.
    log("--dry-run set; not posting. Windows that would be sent:");
    for (const event of result.events) {
      const remaining = event.credits == null ? "not reported" : `${event.credits}%`;
      log(
        `  - ${event.label}: ${remaining} remaining (resets ${event.metadata.resetAt ?? "unknown"})`,
      );
    }
    process.exit(0);
  }

  const ack = await postUsageBatches({
    events: [
      ...result.events,
      buildProducerLivenessEvent({
        provider: PROVIDER,
        service: SERVICE,
        source: "api.meta.ai",
        status: "ok",
      }),
    ],
    ingestUrl: INGEST_URL,
    ingestToken: token,
    producerId: PRODUCER_ID,
    dryRun: false,
    log,
  });
  log(
    `ingest ack: ${JSON.stringify({ received: ack.received, persisted: ack.persisted, duplicates: ack.duplicates ?? 0, pruned: ack.pruned ?? 0, rejected: ack.rejected, conflicted: ack.conflicted ?? 0 })}`,
  );
  if (ack.rejected > 0) {
    log(`Ingest reported rejections: ${ack.rejected}`);
    process.exit(1);
  }
  process.exit(0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(
      `${LOG_PREFIX} ${error instanceof Error ? error.stack || error.message : String(error)}`,
    );
    process.exit(1);
  });
}

export const MUSE_CODE_PRODUCER_ID = PRODUCER_ID;
export { KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT, KEYCHAIN_TIMEOUT_MS, KEY_ENDPOINT, INGEST_URL };
