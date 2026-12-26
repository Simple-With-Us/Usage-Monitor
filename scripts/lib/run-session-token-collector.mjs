import { execFileSync } from "node:child_process";
import { COLLECTOR_CALL_ID } from "./collector-sentry-bridge.mjs";
import { mkdir, readdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { homedir } from "node:os";


// Candidate folder order mirrors the old JS helper.  Actual runtime project,
// exact-name placement and reference-expansion continuity remain unverified.
const COLLECTOR_TOKEN_FOLDERS = ["/", "/global-api-keys"];

// A non-zero exit is a confirmed miss only when stderr names the secret or
// the folder as the thing that is absent.  Project, environment, and route
// failures use the same "not found" / "doesn't exist" words, and the CLI's
// pretty 404 printer always appends "Response Code: 404 Not Found", so a
// generic not-found match would hide a bad project or environment as a miss.
// A missing folder still falls through: the next candidate path can exist.
// stderr is matched as a boolean and its content is never used, logged, or
// propagated (a CLI error can echo its input).
const INFISICAL_SECRET_MISS_PATTERN = /secret with name\b[^\n]{0,240}?(?:not[\s-]*found|does not exist|doesn't exist)|the secret (?:does not exist|doesn't exist)|secret ["'][^"'\n]{1,200}["'] (?:does not exist|doesn't exist)/i;
const INFISICAL_FOLDER_MISS_PATTERN = /folder with (?:path|id)\b[^\n]{0,300}?not[\s-]*found|folder ["'][^"'\n]{1,200}["'] (?:does not exist|doesn't exist)/i;
const INFISICAL_SCOPE_FAILURE_PATTERN = /project\b[^\n]{0,240}?(?:not[\s-]*found|does not exist|doesn't exist)|environment with slug\b[^\n]{0,240}?not[\s-]*found|environment ["'][^"'\n]+["'] (?:does not exist|doesn't exist)|route\b[^\n]{0,400}?not[\s-]*found/i;

function infisicalNonZeroExitIsMiss(stderrText) {
  const text = String(stderrText).replace(/\u001b\[[0-9;]*m/g, "");
  if (INFISICAL_SCOPE_FAILURE_PATTERN.test(text)) return false;
  return INFISICAL_SECRET_MISS_PATTERN.test(text) || INFISICAL_FOLDER_MISS_PATTERN.test(text);
}

// Default token lookup: this consumer's scoped direct Infisical read
// (INFISICAL_TOKEN + INFISICAL_FLEET_OPS_PROJECT_ID in the environment),
// replacing the retired fleet-secrets CLI.  No binding means env-only
// operation: null WITHOUT spawning the CLI, so no personal login session
// can serve the read.  Exit 0 + empty stdout is a confirmed miss in that
// folder (the next folder is tried); a missing-secret or missing-folder
// non-zero exit is a confirmed miss too (infisicalNonZeroExitIsMiss); any
// other non-zero exit is a read/auth failure and throws instead of looking
// like a miss.
// --expand=false is deliberate: the stored value is read as-is; each name's
// literal/reference status is verified separately before continuity is
// claimed for it.
function scopedInfisicalRead(name, env) {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return null;
  const token = (env.INFISICAL_TOKEN || "").trim();
  const project = (env.INFISICAL_FLEET_OPS_PROJECT_ID || "").trim();
  if (!token || !project) return null;
  // The explicit domain pin plus env/path/project flags constrain the read;
  // scrubbing alternate auth/domain inputs keeps an inherited universal-auth
  // credential or instance override from redirecting it.
  const childEnv = { ...env, INFISICAL_DOMAIN: "https://app.infisical.com" };
  delete childEnv.INFISICAL_API_URL;
  delete childEnv.INFISICAL_UNIVERSAL_AUTH_CLIENT_ID;
  delete childEnv.INFISICAL_UNIVERSAL_AUTH_CLIENT_SECRET;
  delete childEnv.INFISICAL_CLIENT_ID;
  delete childEnv.INFISICAL_CLIENT_SECRET;
  delete childEnv.INFISICAL_UNIVERSAL_AUTH_ACCESS_TOKEN;
  delete childEnv.TOKEN;
  for (const folder of COLLECTOR_TOKEN_FOLDERS) {
    let out;
    try {
      out = execFileSync(env.INFISICAL_BIN || "infisical",
        ["secrets", "get", name, "--plain", "--silent", "--telemetry=false",
         "--expand=false", "--env=prod", `--path=${folder}`, `--projectId=${project}`],
        { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 15000, killSignal: "SIGKILL", env: childEnv });
    } catch (err) {
      // stderr is read ONLY as a boolean miss classification against the
      // fixed wording whitelist; its content never leaves this check.
      const stderrText = typeof err.stderr === "string" ? err.stderr : "";
      if (infisicalNonZeroExitIsMiss(stderrText)) continue;
      // Whitelisted diagnostics only - spawn code, timeout-kill, signal or
      // exit status; never err.stderr/cause/message (a CLI error can echo
      // its input).
      const sig = ["SIGKILL", "SIGTERM", "SIGINT", "SIGHUP"].includes(err.signal) ? err.signal : "unknown";
      const diag = err.code === "ETIMEDOUT" ? `deadline-killed(${sig})`
        : err.signal ? `signal(${sig})`
        : ["ENOENT", "EACCES", "EPERM", "ENOTDIR"].includes(err.code) ? `spawn(${err.code})`
        : (Number.isInteger(err.status) && err.status >= 0 && err.status <= 255) ? `status(${err.status})`
        : "status(unknown)";
      const hint = /^status\([0-9]+\)$/.test(diag) ? "; check the scoped token binding" : "";
      const readError = new Error(`Infisical read failed for ${name} at ${folder} (${diag})${hint}`);
      // Trusted machine-readable tag: the ONLY channel callers may classify
      // on.  diag is built exclusively from finite enums above, never from
      // CLI output, so this property can never carry secret material.
      readError.infisicalDiag = diag;
      throw readError;
    }
    const value = out.trim();
    if (value) return value;
  }
  return null; // confirmed absent in every folder
}

/**
 * Resolves an ingest token through this consumer's scoped Infisical binding
 * first, then from the environment (OPS-1120).
 *
 * Infisical is the source; the environment only transports values synced to
 * the host, so a reviewed grant in the store must never lose to a value that
 * merely sits in the environment.  Names are still tried strictly in order,
 * and for each name the scoped lookup answers before the environment is
 * consulted.
 *
 * An environment value shaped like an Infisical service token
 * (`st.<id>.<secret>`) is refused outside strict-injected mode: this
 * synchronous resolver cannot read that token's own metadata to prove whose
 * grant it is, so a hand-set service token never stands in for the reviewed
 * grant.  The documented static producer tokens (`<PRODUCER>_INGEST_TOKEN` /
 * `USAGE_INGEST_TOKEN`, which are app bearers and not Infisical grants) keep
 * working from the host bootstrap store when the scoped store has no answer.
 *
 * Pass `fleetSecretsGet: () => null` for an environment-only lookup; the
 * option key keeps its historical name for caller/test compatibility, but the
 * default no longer touches the retired fleet-secrets CLI.
 */
const SERVICE_TOKEN_VALUE_SHAPE = /^st\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+(?:\.|$)/;

export function resolveCollectorToken(
  tokenEnvVarNames = ["USAGE_INGEST_TOKEN"],
  { env = process.env, fleetSecretsGet: lookup } = {},
) {
  const effectiveLookup = lookup ?? ((name) => scopedInfisicalRead(name, env));
  // Strict injected-secrets mode skips the runtime lookup entirely: the
  // injector already read the store, so only the delivered values count.
  // Trimmed like the token values themselves: a padded flag must not silently
  // drop the process into the non-strict path.
  const strictInjected = String(env.COLLECTOR_STRICT_INJECTED_SECRETS ?? "").trim() === "1";
  // Two separate slots, so one kind of deferred failure cannot hide the other:
  // a scoped-read failure is an infrastructure problem and outranks a shape
  // refusal, and every refused name is reported rather than only the first.
  let deferredLookupFailure = null;
  const refusedNames = [];
  for (const name of tokenEnvVarNames) {
    let fromLookup = null;
    if (!strictInjected) {
      try {
        fromLookup = effectiveLookup(name)?.trim();
      } catch (err) {
        // A remote read/auth failure is not a value and must never mask a
        // usable input under a later name (the retired helper returned null
        // on failure, so a later env token still won).  The first failure is
        // rethrown only when no name yields a value at all: a failure with no
        // usable token anywhere is not a silent miss (deliberate contract
        // change from the retired helper's null-on-failure).
        deferredLookupFailure ??= err;
      }
    }
    if (fromLookup) return fromLookup;
    const val = env[name]?.trim();
    if (!val) continue;
    // Strict injected-secrets mode is a delivery channel: the injector read
    // the store, so a delivered service-token value is already the reviewed
    // grant and the shape check cannot apply there.
    if (!strictInjected && SERVICE_TOKEN_VALUE_SHAPE.test(val)) {
      // A refused value is never used, but it must not poison a later
      // candidate either: collect, so a valid USAGE_INGEST_TOKEN still
      // resolves and the refusal is raised only when no name yields a usable
      // value.
      refusedNames.push(name);
      continue;
    }
    return val;
  }
  // A failed scoped read is the more actionable error, so it wins; otherwise
  // every refused name is named at once instead of one per run.
  if (deferredLookupFailure) throw deferredLookupFailure;
  if (refusedNames.length > 0) {
    throw new Error(
      `${refusedNames.join(", ")} hold${refusedNames.length === 1 ? "s" : ""} an Infisical service token in the environment; store it in this consumer's own Infisical binding instead (the environment cannot prove which grant it is)`,
    );
  }
  return null;
}

/** Load one producer-scoped hub bearer into this collector process only.  The
 * source value remains in Infisical and never enters a plist. */
export function configureCollectorSentryToken(
  tokenEnvVarNames,
  { env = process.env, fleetSecretsGet: lookup } = {},
) {
  if (env.COLLECTOR_SENTRY_ENABLED !== "1") return false;
  if (!env.COLLECTOR_TELEMETRY_HUB_ENDPOINT?.trim()) return false;
  if (env.COLLECTOR_TELEMETRY_HUB_TOKEN?.trim()) return true;
  if (env.COLLECTOR_TELEMETRY_HUB_TOKENS_JSON?.trim()) return true;
  // Optional telemetry must never abort collection: a token-resolution
  // failure (e.g. the scoped Infisical read is down) downgrades this run to
  // no Sentry instead of throwing.  Only the whitelisted infisicalDiag tag
  // is logged - never err.message, which a lookup could stuff with secret
  // material.
  let hubBearer = null;
  try {
    hubBearer = resolveCollectorToken(tokenEnvVarNames, { env, fleetSecretsGet: lookup });
  } catch (err) {
    const diag = typeof err?.infisicalDiag === "string" ? ` (${err.infisicalDiag})` : "";
    console.warn(`collector sentry: telemetry credential resolution failed${diag}; continuing without Sentry`);
    return false;
  }
  if (!hubBearer) return false;
  env.COLLECTOR_TELEMETRY_HUB_TOKEN = hubBearer;
  return true;
}

/** Default lookback when LaunchAgents omit --days/--since.  UTC month-start
 *  dropped June–August Codex sessions on 1 September (owner 2026-09-03). */
export const DEFAULT_COLLECTOR_LOOKBACK_DAYS = 180;
export const COLLECTOR_STATE_OVERLAP_MINUTES = 24 * 60;

/**
 * The state file for one collector.  `suffix` names a sibling file for state
 * that must outlive the checkpoint (the opencode project-name freeze lives in
 * one, because a lost checkpoint replays rows and a lost freeze would let a
 * renamed project change their content).
 */
export function collectorStatePath(producerId, stateRoot, suffix) {
  const safeProducerId = producerId.replace(/[^a-zA-Z0-9._-]/g, "_");
  const root = stateRoot ?? join(homedir(), ".cache", "usage-monitor", "collector-state");
  const safeSuffix = suffix ? String(suffix).replace(/[^a-zA-Z0-9._-]/g, "_") : "";
  return join(root, safeSuffix ? `${safeProducerId}-${safeSuffix}.json` : `${safeProducerId}.json`);
}

/**
 * Recurring collectors keep a durable successful-through watermark and replay
 * 24 hours for delayed shutdown records and late writes.  Stable event ids
 * make that bounded catch-up overlap idempotent.
 * Explicit --days/--since remains an intentional backfill and bypasses state.
 */
export async function resolveCollectorArgs(
  argv,
  producerId,
  { stateRoot, now = new Date(), defaultLookbackDays, stateOverlapMinutes } = {},
) {
  const args = parseCollectorArgs(argv, now, defaultLookbackDays === undefined ? {} : { defaultLookbackDays });
  if (args.explicitSince) return args;
  try {
    const raw = await readFile(collectorStatePath(producerId, stateRoot), "utf8");
    const state = JSON.parse(raw);
    if (state?.version !== 1 || state?.producerId !== producerId) return args;
    const successfulThrough = new Date(state.successfulThrough);
    if (
      !Number.isNaN(successfulThrough.getTime()) &&
      successfulThrough.getTime() <= now.getTime()
    ) {
      // The replay overlap catches writes that land after the checkpoint.  It
      // is a per-collector cost: a collector whose source produces tens of
      // thousands of rows a day cannot afford to re-send a whole day on every
      // pass, so a producer with a high event volume uses a shorter overlap.
      const overlapMinutes =
        stateOverlapMinutes === undefined ? COLLECTOR_STATE_OVERLAP_MINUTES : stateOverlapMinutes;
      const since = new Date(
        successfulThrough.getTime() - overlapMinutes * 60_000,
      );
      return { ...args, since, resumedFromState: true };
    }
  } catch {
    // Missing/corrupt state falls back to the bounded bootstrap lookback.
  }
  return args;
}

export async function recordCollectorSuccess(
  producerId,
  successfulThrough,
  { stateRoot } = {},
) {
  const path = collectorStatePath(producerId, stateRoot);
  await mkdir(dirname(path), { recursive: true });
  const tempPath = `${path}.${process.pid}.tmp`;
  await writeFile(
    tempPath,
    `${JSON.stringify({ version: 1, producerId, successfulThrough: successfulThrough.toISOString() })}\n`,
    { mode: 0o600 },
  );
  await rename(tempPath, path);
}

export function parseCollectorArgs(argv, now = new Date(), { defaultLookbackDays = DEFAULT_COLLECTOR_LOOKBACK_DAYS } = {}) {
  const dryRun = argv.includes("--dry-run");
  const debug = argv.includes("--debug");
  let days = null;
  let sinceIso = null;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--days" && argv[i + 1]) {
      days = Number.parseInt(argv[i + 1], 10);
    }
    if (argv[i] === "--since" && argv[i + 1]) {
      sinceIso = argv[i + 1];
    }
  }
  let since = null;
  if (sinceIso) {
    since = new Date(sinceIso);
  } else if (Number.isFinite(days) && days > 0) {
    since = new Date(now.getTime() - days * 86_400_000);
  } else {
    since = new Date(now.getTime() - defaultLookbackDays * 86_400_000);
  }
  if (Number.isNaN(since.getTime())) {
    throw new Error(`Invalid --since ${sinceIso}`);
  }
  return {
    dryRun,
    debug,
    since,
    explicitSince: Boolean(sinceIso || (Number.isFinite(days) && days > 0)),
    resumedFromState: false,
  };
}

export async function walkFiles(root, {
  suffix,
  name,
  onTraversalError,
  reportMissing = false,
  readDirectory = readdir,
} = {}) {
  const out = [];
  async function walk(dir) {
    let entries;
    try {
      entries = await readDirectory(dir, { withFileTypes: true });
    } catch (error) {
      if (reportMissing || !(error && typeof error === "object" && error.code === "ENOENT")) {
        onTraversalError?.(error);
      }
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
        continue;
      }
      if (!entry.isFile()) continue;
      if (suffix && !entry.name.endsWith(suffix)) continue;
      if (name && entry.name !== name) continue;
      out.push(full);
    }
  }
  await walk(root);
  return out;
}

export async function readIfFresh(path, { onReadError } = {}) {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    onReadError?.(error);
    return null;
  }
}

export async function fileMayContainEventsSince(path, since, { onStatError } = {}) {
  if (!since) return true;
  try {
    return (await stat(path)).mtime >= since;
  } catch (error) {
    onStatError?.(error);
    return false;
  }
}

export function canAdvanceCollectorCheckpoint(args, { scanComplete = true } = {}) {
  return !args.dryRun && !args.explicitSince && scanComplete;
}

export function expandHome(path) {
  if (path === "~") return homedir();
  if (path.startsWith("~/")) return join(homedir(), path.slice(2));
  return path;
}

export function sessionKeyFor(root, filePath) {
  return relative(root, filePath).replaceAll("\\", "/");
}

const ARCHIVED_SESSIONS_PREFIX = "archived_sessions/";

/**
 * Codex `archive` / `/archive` rename()s a rollout into
 * `archived_sessions/<filename>` (flattened; openai/codex archive_thread.rs).
 * eventId hashes sessionKey, so a raw relative path would persist the same
 * last_token_usage rows again on the next 15-min tick.  Reconstruct the live
 * `sessions/YYYY/MM/DD/<filename>` key from the ISO date in the filename
 * (same local timestamp Codex used for the date folder).
 */
export function codexSessionKeyFor(codexHome, filePath) {
  const rel = sessionKeyFor(codexHome, filePath);
  if (!rel.startsWith(ARCHIVED_SESSIONS_PREFIX)) return rel;
  const rest = rel.slice(ARCHIVED_SESSIONS_PREFIX.length);
  const fileName = rest.split("/").pop() || rest;
  const isoDate = fileName.match(/^rollout-(\d{4}-\d{2}-\d{2})T/);
  if (isoDate) {
    return `sessions/${isoDate[1].replaceAll("-", "/")}/${fileName}`;
  }
  if (rest.includes("/")) {
    return `sessions/${rest}`;
  }
  return `sessions/${fileName}`;
}

/** The Codex conversation id from a rollout's `session_meta` row, which is
 *  the thread id an app-server client such as BotFleet sees. */
export function codexSessionId(text) {
  for (const line of text.split("\n")) {
    if (!line.includes('"session_meta"')) continue;
    try {
      const row = JSON.parse(line);
      if (row?.type !== "session_meta") continue;
      const id = row.payload?.id;
      if (typeof id === "string" && id.trim()) return id.trim();
      // A session_meta row without an id: keep looking for one that has it.
    } catch {
      // Keep looking for a valid session_meta row.
    }
  }
  return undefined;
}

/** Read only the session's own metadata, never a later working-directory hint. */
export function codexSessionCwd(text) {
  for (const line of text.split("\n")) {
    if (!line.includes('"session_meta"')) continue;
    try {
      const row = JSON.parse(line);
      if (row?.type !== "session_meta") continue;
      if (typeof row.payload?.id !== "string" || !row.payload.id.trim()) return undefined;
      const cwd = row.payload?.cwd;
      return typeof cwd === "string" && cwd.startsWith("/") ? cwd : undefined;
    } catch {
      // Keep looking for a valid session_meta row.
    }
  }
  return undefined;
}

/** Add correlation metadata to already-built events.  The eventId is not
 *  touched, and the monitor ignores a correlation key that only one side of a
 *  replay carries, so tagging an event the monitor already stored is safe. */
export function withCorrelationMetadata(events, metadata) {
  const entries = Object.entries(metadata).filter(([, value]) => value != null && value !== "");
  if (entries.length === 0) return events;
  const extra = Object.fromEntries(entries);
  return events.map((event) => {
    const copy = { ...event, metadata: { ...(event.metadata ?? {}), ...extra } };
    // A spread drops the non-enumerable call id that groups token types.
    if (event[COLLECTOR_CALL_ID]) Object.defineProperty(copy, COLLECTOR_CALL_ID, { value: event[COLLECTOR_CALL_ID] });
    return copy;
  });
}

/** BotFleet emits its child-turn usage separately under producer `botfleet`.
 * Ingest idempotency is namespaced by producer and cannot collapse the same
 * turn across both producers, so these rollouts are either excluded
 * (USAGE_MONITOR_EXCLUDE_BOTFLEET_CHILDREN=1) or tagged for the monitor's
 * exact BotFleet coverage check. */
export function isBotFleetManagedCodexSession(text) {
  for (const line of text.split("\n")) {
    if (!line.includes('"session_meta"')) continue;
    try {
      const row = JSON.parse(line);
      if (row?.type !== "session_meta") continue;
      const payload = row.payload && typeof row.payload === "object" ? row.payload : {};
      const originator = typeof payload.originator === "string" ? payload.originator : "";
      const cwd = typeof payload.cwd === "string" ? payload.cwd : "";
      return (
        originator.trim().toLowerCase() === "botfleet" ||
        cwd.includes("/.botfleet/workspaces/") ||
        cwd.includes("/.botfleet-workspaces/")
      );
    } catch {
      // Keep looking for a valid session_meta row.
    }
  }
  return false;
}

export function botFleetChildExclusionEnabled(env = process.env) {
  return env.USAGE_MONITOR_EXCLUDE_BOTFLEET_CHILDREN === "1";
}

/**
 * Say out loud, once per pass, when the BotFleet-child exclusion is off.
 *
 * The exclusion is a code-level check, not a comment: a collector skips a
 * BotFleet child session only when this switch is set, because BotFleet
 * reports those turns under its own producer and the receiver's dedupe is
 * producer-scoped.  A collector that starts without the switch therefore
 * ingests somebody else's sessions under its own producer id, and nothing in
 * the run says so.  This puts it in the first line of the pass, where a
 * launchd or cron log shows it.
 *
 * The switch stays default-off until BotFleet's durable sender ships, so the
 * warning is the visible cost of that window.
 */
export function warnWhenBotFleetExclusionUnset(env = process.env, warn = console.warn) {
  if (botFleetChildExclusionEnabled(env)) return false;
  warn(
    "[collector] USAGE_MONITOR_EXCLUDE_BOTFLEET_CHILDREN is not set to 1, so BotFleet child " +
      "sessions are ingested under this collector's producer id and the receiver cannot tell them " +
      "apart from this host's own sessions"
  );
  return true;
}

/** The metadata a collector stamps on a session it recognises as BotFleet's
 *  child, when it sends the session instead of dropping it.  The monitor drops
 *  such a row at ingest only when a stored `botfleet` turn names the same
 *  child session (src/lib/botfleet-coverage.ts), so a turn BotFleet never
 *  reported is kept rather than lost. */
export const BOTFLEET_LAUNCHER_METADATA = Object.freeze({ "agent.launcher": "botfleet" });

/** Claude Code names a project folder after its cwd with every character
 *  outside [A-Za-z0-9] replaced by "-", so `~/.botfleet/workspaces/x` becomes
 *  `-Users-jay--botfleet-workspaces-x`.  Only that exact form, as the name of
 *  a folder directly under `projects/`, counts; the slug is lossy, so a
 *  configured root is matched against the transcript's real cwd instead. */
const CLAUDE_BOTFLEET_PROJECT_FOLDER = /\/projects\/[^/]*--botfleet-workspaces-[^/]+\//;

/** Extra BotFleet workspace roots, for a BotFleet whose data dir is not
 *  `~/.botfleet` (BotFleet-server sets OMB_DATA_DIR, so its workspaces live in
 *  `<data>/workspaces`).  Comma-separated absolute paths. */
export function botFleetWorkspaceRoots(env = process.env) {
  return String(env.BOTFLEET_WORKSPACES_DIRS ?? "")
    .split(",")
    .map((root) => root.trim().replace(/\/+$/, ""))
    .filter((root) => root.startsWith("/"));
}

export function isBotFleetSessionPath(path, env = process.env) {
  if (
    path.includes("/.botfleet/workspaces/") ||
    path.includes(".botfleet-workspaces-") ||
    CLAUDE_BOTFLEET_PROJECT_FOLDER.test(path)
  ) {
    return true;
  }
  return botFleetWorkspaceRoots(env).some((root) => path.startsWith(`${root}/`));
}
