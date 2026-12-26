import { createHash, randomUUID } from "node:crypto";
import { mkdir, chmod, readFile, rm, stat } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { z } from "zod";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import { scrubInternalEvent, scrubOtlpAttributes, rebuildLogBody, scalarFromAnyValue } from "../telemetry-hub/allowlist.mjs";
import { buildLogsEnvelope, buildTracesEnvelope } from "../telemetry-hub/sentry-sender.mjs";
import { projectHubTelemetry, telemetryIdentifier } from "../telemetry-hub/metadata-projection.mjs";

// Non-enumerable source identity never changes a collector's wire payload.
export const COLLECTOR_CALL_ID = Symbol.for("usage-monitor.collector-call-id");
const hash = (value) => createHash("sha256").update(value).digest("hex");
const tokenTypes = new Set(["input", "output", "cacheRead", "cacheCreation"]);
const measuredDuration = (value) => Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER;
const durationFitsTimestamp = (value, start) => measuredDuration(value) && Number.isFinite(start) && Number.isFinite(new Date(start).getTime()) && Number.isFinite(new Date(start + value).getTime());
const runFile = promisify(execFile);
const AckCount = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const OtlpCount = z.union([AckCount, z.string().max(16).regex(/^(0|[1-9][0-9]*)$/).transform(Number).pipe(AckCount)]);
const HubAckSchema = z.strictObject({ ok: z.literal(true), received: AckCount, written: AckCount, ignored: AckCount });
export const DEFAULT_COLLECTOR_SENTRY_EVENT_LIMIT = 3200;
function otlpAckSchema(logs) {
  const camel = logs ? "rejectedLogRecords" : "rejectedSpans";
  const snake = logs ? "rejected_log_records" : "rejected_spans";
  return z.strictObject({
    partialSuccess: z.strictObject({ [camel]: OtlpCount.optional(), errorMessage: z.string().max(2048).optional() }).optional(),
    partial_success: z.strictObject({ [snake]: OtlpCount.optional(), error_message: z.string().max(2048).optional() }).optional(),
  }).refine((ack) => !(ack.partialSuccess && ack.partial_success));
}

export function collectorSentryConfig(env = process.env, producerId, options = {}) {
  if (env.COLLECTOR_SENTRY_ENABLED !== "1") return null;
  if (env.COLLECTOR_TELEMETRY_HUB_ENDPOINT) {
    let hub;
    try { hub = new URL(env.COLLECTOR_TELEMETRY_HUB_ENDPOINT); } catch { throw new Error("Collector hub endpoint is invalid"); }
    const octets = hub.hostname.split(".").map(Number);
    const tailnet = octets.length === 4 && octets.every((n) => Number.isInteger(n) && n >= 0 && n <= 255) && octets[0] === 100 && octets[1] >= 64 && octets[1] <= 127;
    const local = hub.hostname === "127.0.0.1" || hub.hostname === "[::1]";
    if ((hub.protocol !== "https:" && !(hub.protocol === "http:" && (local || tailnet))) || hub.username || hub.password || hub.search || hub.hash) throw new Error("Collector hub endpoint must use HTTPS or private loopback/Tailscale HTTP");
    // A credential delivered for this producer alone wins over the shared
    // per-host map, so a per-consumer grant is not shadowed by the host copy.
    const scoped = typeof options.hubToken === "string" ? options.hubToken.trim() : "";
    let token = scoped || env.COLLECTOR_TELEMETRY_HUB_TOKEN;
    if (!scoped && env.COLLECTOR_TELEMETRY_HUB_TOKENS_JSON) {
      let tokens;
      try { tokens = JSON.parse(env.COLLECTOR_TELEMETRY_HUB_TOKENS_JSON); } catch { throw new Error("Collector hub token mapping is invalid"); }
      if (!tokens || typeof tokens !== "object" || Array.isArray(tokens)) throw new Error("Collector hub token mapping is invalid");
      if (!Object.hasOwn(tokens, producerId)) return null;
      token = tokens[producerId];
    }
    if (typeof token !== "string" || !/^\S{32,512}$/.test(token)) throw new Error("Collector hub bearer is missing or invalid");
    return { destination: "hub", endpoint: hub.href.replace(/\/+$/, ""), token, stateRoot: env.COLLECTOR_SENTRY_STATE_DIR || join(homedir(), ".cache", "usage-monitor", "sentry-outbox") };
  }
  const endpoint = env.SENTRY_OTLP_ENDPOINT?.replace(/\/+$/, "");
  const publicKey = env.SENTRY_PUBLIC_KEY;
  let url;
  try { url = new URL(endpoint); } catch { throw new Error("Collector Sentry endpoint is missing or invalid"); }
  if (url.protocol !== "https:" || !(url.hostname === "sentry.io" || url.hostname.endsWith(".sentry.io")) || url.username || url.password || url.search || url.hash) {
    throw new Error("Collector Sentry endpoint must be an HTTPS Sentry URL");
  }
  if (typeof publicKey !== "string" || !/^[a-f0-9]+$/i.test(publicKey)) throw new Error("Collector Sentry public key is missing or invalid");
  return { destination: "sentry", endpoint, publicKey, stateRoot: env.COLLECTOR_SENTRY_STATE_DIR || join(homedir(), ".cache", "usage-monitor", "sentry-outbox") };
}

/** Outbox ids the token types of a grouped call had when each was its own row. */
const UNGROUPED_IDS = Symbol("usage-monitor.ungrouped-ids");

/** Measured calls become spans; unmeasured calls and token observations remain logs. */
export function collectorSentryEvents(events, { producerId, producerInstanceId = hostname() }) {
  const grouped = new Map();
  const seen = new Set();
  const ungrouped = new Map();
  for (const event of events) {
    const type = event?.metadata?.tokenType;
    if (event?.metricType !== "usage" || event.unit !== "token" || !tokenTypes.has(type) || !Number.isFinite(event.quantity) || event.quantity < 0 || typeof event.eventId !== "string") continue;
    if (seen.has(event.eventId)) continue;
    seen.add(event.eventId);
    const callId = event[COLLECTOR_CALL_ID];
    const id = hash(JSON.stringify([producerId, producerInstanceId, callId || event.eventId]));
    const existing = grouped.get(id);
    if (callId) {
      const ids = ungrouped.get(id) ?? [];
      ids.push(hash(JSON.stringify([producerId, producerInstanceId, event.eventId])));
      ungrouped.set(id, ids);
    }
    const row = existing ?? {
      eventId: id, ts: event.occurredAt, kind: callId ? "span" : "log",
      platform: producerId, vendor: event.provider, model: event.producerKeyRef, operation: callId ? "chat" : "usage_observation", tokens: {},
    };
    row.tokens[type] = (row.tokens[type] ?? 0) + event.quantity;
    const reasoning = event.metadata?.reasoningTokens;
    if (type === "output" && Number.isFinite(reasoning) && reasoning >= 0 && reasoning <= Number.MAX_SAFE_INTEGER) row.tokens.reasoning = (row.tokens.reasoning ?? 0) + reasoning;
    const duration = event.metadata?.durationMs;
    const completed = Date.parse(event.occurredAt);
    const start = measuredDuration(duration) ? completed - duration : NaN;
    if (durationFitsTimestamp(duration, start)) {
      row.durationMs = duration;
      if (callId) row.ts = new Date(start).toISOString();
    }
    const ttft = event.metadata?.timeToFirstTokenMs;
    if (measuredDuration(ttft)) row.ttftMs = ttft;
    const status = event.metadata?.status;
    if (status === "error" || status === "cancelled") row.status = "error";
    const errorType = event.metadata?.errorType;
    if (status === "error" && typeof errorType === "string") row.errorType = errorType;
    grouped.set(id, row);
  }
  // Content is projected before it is ever written to disk.
  return [...grouped.values()].map((event) => {
    if (event.kind === "span" && !measuredDuration(event.durationMs)) event.kind = "log";
    const row = scrubInternalEvent(projectHubTelemetry(event));
    // Not enumerable, so it is never written into the stored or sent payload.
    if (row && ungrouped.has(event.eventId)) Object.defineProperty(row, UNGROUPED_IDS, { value: ungrouped.get(event.eventId) });
    return row;
  }).filter(Boolean);
}

function processAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code !== "ESRCH"; }
}

async function processBirth(pid) {
  try {
    const [stat, bootId] = await Promise.all([readFile(`/proc/${pid}/stat`, "utf8"), readFile("/proc/sys/kernel/random/boot_id", "utf8")]);
    const start = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
    return hash(`${bootId.trim()}:${start}`);
  } catch {
    try {
      const { stdout } = await runFile("/bin/ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", timeout: 1000 });
      const start = stdout.trim();
      return start ? hash(start) : undefined;
    } catch { return undefined; }
  }
}

/**
 * Make sure the outbox holds the schema the collectors use.
 *
 * The statements need the write lock, and a collector writing at this moment
 * holds it, so a job that only reads an outbox would fail whenever a
 * collector happened to be writing.  The schema is therefore read first, and
 * changed only when it really is missing something.
 */
function ensureOutboxSchema(db) {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((row) => row.name);
  if (!tables.includes("events")) {
    db.exec("CREATE TABLE IF NOT EXISTS events (id TEXT PRIMARY KEY, payload TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending', owner TEXT, pid INTEGER, birth TEXT, sent_at INTEGER)");
  }
  const columns = db.prepare("PRAGMA table_info(events)").all().map((column) => column.name);
  if (!columns.includes("birth")) db.exec("ALTER TABLE events ADD COLUMN birth TEXT");
  if (!columns.includes("sent_at")) db.exec("ALTER TABLE events ADD COLUMN sent_at INTEGER");
  if (!columns.includes("retry_batch_size")) db.exec("ALTER TABLE events ADD COLUMN retry_batch_size INTEGER NOT NULL DEFAULT 100");
  if (!tables.includes("metadata")) db.exec("CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
}

async function openOutbox(root, { create = true } = {}) {
  const path = join(root, "outbox.sqlite");
  if (create) await mkdir(root, { recursive: true, mode: 0o700 });
  else if (!(await stat(path)).isFile()) throw new Error("Existing collector outbox is required for maintenance");
  const db = new DatabaseSync(path);
  try {
    await chmod(path, 0o600);
    db.exec("PRAGMA busy_timeout=1000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;");
    ensureOutboxSchema(db);
  } catch (error) { db.close(); throw error; }
  return db;
}

export async function flushCollectorSentry({ producerId, producerInstanceId, checkpointKey, dryRun, hubToken, log = console.log }) {
  if (dryRun) return;
  try {
    const config = collectorSentryConfig(process.env, producerId, { hubToken });
    if (!config) return;
    const root = await enqueueCollectorSentry([], { producerId, producerInstanceId: producerInstanceId || process.env.USAGE_MACHINE_ID?.trim() || hostname(), checkpointKey }, config);
    const result = await drainCollectorSentry(root, config);
    if (result.pending) log("WARNING: collector Sentry delivery pending in durable outbox");
    if (result.quarantined) log(`WARNING: ${result.quarantined} collector Sentry event(s) quarantined in durable outbox`);
  } catch { log("WARNING: collector Sentry delivery deferred; durable outbox retained"); }
}

/** SQLite owns concurrent enqueue/claim transitions and durable receipts. */
export async function enqueueCollectorSentry(events, identity, config) {
  return persistCollectorSentry(collectorSentryEvents(events, identity), identity, config);
}

/** Native aggregate telemetry uses the same privacy projection and independent outbox. */
export async function enqueueCollectorSentryTelemetry(events, identity, config) {
  const projected = events.map((event) => {
    if (!/^[a-f0-9]{64}$/.test(event?.eventId || "")) throw new Error("Native telemetry requires a stable hashed event identity");
    return scrubInternalEvent(projectHubTelemetry(event));
  }).filter(Boolean);
  return persistCollectorSentry(projected, identity, config);
}

async function persistCollectorSentry(events, identity, config) {
  const root = join(config.stateRoot, hash(JSON.stringify([identity.producerId, identity.producerInstanceId || hostname(), config.destination || "sentry", config.endpoint])));
  await writeCollectorSentryReceipts(root, events);
  // Record which producer this outbox belongs to.  The outbox directory is
  // named by a HASH of the identity, so without this row a maintenance job
  // cannot tell which producer's checkpoint applies to it and has to skip it.
  // Best effort: a metadata write must never break delivery, and the receipts
  // still deliver without it.
  try {
    await recordCollectorSentryIdentity(root, identity);
  } catch { /* the receipts still deliver without the identity row */ }
  return root;
}

/**
 * Write the receipts into the outbox at the path.
 *
 * A reclaim removes an empty outbox while holding the lock the collector's
 * writes take, so a collector that had already opened the outbox is waiting
 * for that lock when the directory goes.  Two things can then happen, and both
 * lose the receipt.  The write can fail with an I/O error, because the
 * write-ahead log it needs went with the directory; or it can succeed, because
 * a connection that already holds that log open writes into it happily, and
 * the receipt lands in a file no path points at.
 *
 * So the path is checked after the write: the file the path points at has to
 * be the file the receipt was written into, and the receipt is written again
 * when it is not.  The write is also retried once, because the outbox is
 * simply gone and a new one is the answer.
 */
export async function writeCollectorSentryReceipts(root, events, { onOpen } = {}) {
  let lastError = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const db = await openOutbox(root);
    try {
      // The file this connection holds, so the path can be compared with it
      // after the write.
      const opened = await outboxFileIdentity(root);
      // The hook lets a test act between the open and the write, which is
      // where the reclaim removes the outbox from under the collector.
      if (onOpen) await onOpen(db);
      db.exec("BEGIN IMMEDIATE");
      const insert = db.prepare("INSERT OR IGNORE INTO events (id, payload) VALUES (?, ?)");
      // Collectors re-read recent session files.  A call whose token types were
      // already stored one row each must not be queued again as a grouped row.
      const known = db.prepare("SELECT 1 FROM events WHERE id=?");
      for (const event of events) {
        if (event[UNGROUPED_IDS]?.some((id) => known.get(id))) continue;
        insert.run(event.eventId, JSON.stringify(event));
      }
      db.exec("COMMIT");
      const current = await outboxFileIdentity(root);
      if (opened && current && opened.dev === current.dev && opened.ino === current.ino) return;
      lastError = new Error("The collector outbox was reclaimed while the receipt was written");
    } catch (error) {
      if (db.isTransaction) {
        try { db.exec("ROLLBACK"); } catch { /* the file is gone; the lock goes with the handle */ }
      }
      if (!isOutboxRemovedError(error)) throw error;
      lastError = error;
    } finally {
      db.close();
    }
  }
  throw lastError ?? new Error("The collector receipt could not be stored");
}

/**
 * Which file the outbox path points at, or null when it points at none.
 *
 * The device and inode together say whether the path still holds the file
 * that was written to, which is what a removal under the writer changes.
 */
async function outboxFileIdentity(root) {
  try {
    const info = await stat(join(root, "outbox.sqlite"));
    return { dev: info.dev, ino: info.ino };
  } catch {
    return null;
  }
}

/**
 * Whether the error says the outbox's directory went away under the write.
 *
 * SQLite reports it as an I/O error, because the write-ahead log it needs was
 * removed with the directory.  A disk that is genuinely failing reports the
 * same thing, and that write fails again on the retry and is reported.
 */
function isOutboxRemovedError(error) {
  const message = error instanceof Error ? error.message : String(error ?? "");
  return error?.errcode === 1802 || /disk I\/O error|unable to open database file/i.test(message);
}

/**
 * Record which producer an outbox belongs to.
 *
 * The outbox directory is named by a hash of the producer identity, so this
 * row is the only way to map a directory back to the producer whose
 * checkpoint governs its receipts.  The endpoint is deliberately NOT recorded:
 * the producer id is all a maintenance job needs, and a hostname has no
 * business in a file that gets copied around.
 */
export async function recordCollectorSentryIdentity(root, identity) {
  const db = await openOutbox(root);
  try {
    // A pass that sends events does not know the checkpoint key, while the
    // pass that finds nothing to send does.  The key that was already
    // recorded is therefore kept when this call does not carry one, so the
    // event path cannot reset it and leave the outbox unprunable.
    const recorded = db.prepare("SELECT value FROM metadata WHERE key='identity'").get();
    let previous = null;
    if (recorded) {
      try { previous = JSON.parse(recorded.value); } catch { previous = null; }
    }
    const known = typeof previous?.checkpointKey === "string" && previous.checkpointKey ? previous.checkpointKey : null;
    db.prepare("INSERT INTO metadata (key,value) VALUES ('identity',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(
      JSON.stringify({
        producerId: identity.producerId,
        producerInstanceId: identity.producerInstanceId || hostname(),
        // The collector's checkpoint is named after its STATE KEY, which is not
        // always the producer id: the minimax collector checkpoints under
        // "minimax-runtime" while its outbox belongs to "minimax-code".  A
        // maintenance job needs to know which checkpoint governs this outbox,
        // and the collector is the only side that knows both.
        checkpointKey: identity.checkpointKey || known || null,
      }),
    );
  } finally {
    db.close();
  }
}

/**
 * The shape of a stored receipt payload, as far as the producer id is concerned.
 *
 * The payload is written by the collector and read back by a maintenance job,
 * so it is untrusted input.  A malformed or unexpected shape must not decide
 * which producer's checkpoint governs an outbox, because the checkpoint is
 * what proves a receipt may be removed.
 */
const ReceiptPayload = z
  .object({
    platform: z.string().min(1).optional(),
    attributes: z
      .array(
        z
          .object({
            key: z.string(),
            value: z.object({ stringValue: z.string().min(1).optional() }).passthrough().optional(),
          })
          .passthrough()
          .catch(null),
      )
      .optional(),
  })
  .passthrough();

/** The identity row, as the maintenance job reads it back. */
const OutboxIdentity = z
  .object({
    producerId: z.string().min(1),
    producerInstanceId: z.string().min(1).nullish(),
    checkpointKey: z.string().min(1).nullish(),
  })
  .passthrough();

/**
 * Which producer an outbox belongs to, as recorded when it was last written.
 *
 * The outbox directory is named by a hash of the producer identity, so this row
 * is the only way to map a directory back to the producer whose checkpoint
 * governs its receipts.  It is absent for an outbox that has not been written
 * since this was introduced, and for one that cannot be read.
 */
export async function readCollectorSentryIdentity(root) {
  let db;
  try {
    db = await openOutbox(root, { create: false });
  } catch {
    return null;
  }
  try {
    const row = db.prepare("SELECT value FROM metadata WHERE key='identity'").get();
    if (!row) return null;
    const parsed = OutboxIdentity.safeParse(JSON.parse(row.value));
    if (!parsed.success) return null;
    return {
      producerId: parsed.data.producerId,
      producerInstanceId: parsed.data.producerInstanceId ?? null,
      checkpointKey: parsed.data.checkpointKey ?? null,
    };
  } catch {
    return null;
  } finally {
    db.close();
  }
}

/**
 * The producer a receipt names, for an outbox written before the identity row
 * existed.
 *
 * A receipt's payload carries the platform it came from, which is the
 * producer id.  It is the only way to learn which producer's checkpoint
 * governs an outbox that has no identity row, and the checkpoint is what
 * proves a receipt may be removed.  The platform is a field in the collector
 * shape and an OTLP attribute in the telemetry shape, and both are read.
 */
export async function readCollectorSentryProducerFromReceipts(root) {
  let db;
  try {
    db = await openOutbox(root, { create: false });
  } catch {
    return null;
  }
  try {
    const row = db.prepare("SELECT payload FROM events ORDER BY rowid LIMIT 1").get();
    if (!row) return null;
    const parsed = ReceiptPayload.safeParse(JSON.parse(row.payload));
    if (!parsed.success) return null;
    const platform = parsed.data.platform;
    if (platform) return platform;
    const attribute = (parsed.data.attributes ?? []).find((entry) => entry?.key === "agent.platform");
    const named = attribute?.value?.stringValue;
    return typeof named === "string" && named ? named : null;
  } catch {
    return null;
  } finally {
    db.close();
  }
}

/**
 * Remove an outbox that holds no receipts, while holding its write lock.
 *
 * The lock is the one the collector's own writes take, so a collector that is
 * writing at that moment either already holds it - and the removal waits for
 * it and then sees the row - or waits for it, and its write fails loudly
 * instead of landing in a directory that is being removed.  Removing the
 * directory while the lock is held is what closes the window between counting
 * the receipts and removing them.
 *
 * The result says whether the outbox was removed, and how many receipts it
 * held when the lock was taken.
 */
export async function reclaimEmptyCollectorSentryOutbox(root) {
  const db = await openOutboxForReclaim(root);
  try {
    const row = db.prepare("SELECT COUNT(*) AS n FROM events").get();
    const receipts = typeof row?.n === "number" ? row.n : 0;
    if (receipts !== 0) {
      db.exec("ROLLBACK");
      return { reclaimed: false, receipts };
    }
    // The database file is unlinked while the lock is held.  The connection
    // keeps working on the unlinked file, so the rollback below still ends the
    // transaction cleanly, and a collector that writes afterwards recreates the
    // directory rather than writing into a removed one.
    await rm(root, { recursive: true, force: true });
    db.exec("ROLLBACK");
    return { reclaimed: true, receipts: 0 };
  } catch (error) {
    if (db.isTransaction) {
      try { db.exec("ROLLBACK"); } catch { /* the file is gone; the lock is released with the handle */ }
    }
    throw error;
  } finally {
    db.close();
  }
}

/**
 * Open an outbox and take its write lock, waiting for a collector that holds
 * it.
 *
 * The collector's own write takes this lock, so a busy database is worth
 * another try: the reclaim is the step that removes an empty outbox, and a
 * collector that happens to be writing at that moment should not leave the
 * outbox behind for the next sweep.  The wait covers opening the outbox as
 * well, because a schema that has to be changed needs the same lock.
 */
async function openOutboxForReclaim(root) {
  for (let attempt = 0; ; attempt += 1) {
    let db = null;
    try {
      db = await openOutbox(root, { create: false });
      db.exec("BEGIN IMMEDIATE");
      return db;
    } catch (error) {
      if (db) {
        try { if (db.isTransaction) db.exec("ROLLBACK"); } catch { /* the lock was never taken */ }
        db.close();
      }
      if (!isBusyDatabase(error) || attempt >= LOCK_ATTEMPTS - 1) throw error;
      await new Promise((resolve) => setTimeout(resolve, LOCK_BACKOFF_MS * (attempt + 1)));
    }
  }
}

/**
 * Whether an error is SQLite reporting that another process holds the lock.
 *
 * The collector and this maintenance job share the outbox, so a busy database
 * is a normal state rather than a failure, and both sides need to recognise
 * it the same way.
 */
export function isBusyDatabase(error) {
  const code = error?.code ?? "";
  const message = error instanceof Error ? error.message : String(error ?? "");
  return code === "SQLITE_BUSY" || /database is locked|database table is locked/i.test(message);
}

/** How many times a busy lock is waited for, and how long between the tries. */
const LOCK_ATTEMPTS = 3;
const LOCK_BACKOFF_MS = 250;

/**
 * How many receipts an outbox still holds, in any state, or null when that
 * cannot be read.
 *
 * A count that cannot be read is not a count of zero.  An outbox whose database
 * cannot be opened holds receipts this job has never seen, and treating it as
 * empty is how a maintenance job deletes data it did not inspect.
 */
export async function countCollectorSentryReceipts(root) {
  let db;
  try {
    db = await openOutbox(root, { create: false });
  } catch {
    return null;
  }
  try {
    const row = db.prepare("SELECT COUNT(*) AS n FROM events").get();
    return typeof row?.n === "number" ? row.n : null;
  } catch {
    return null;
  } finally {
    db.close();
  }
}

/**
 * When an outbox last delivered an event, or null when it never has.
 *
 * This is the liveness evidence a sweep can trust: a prune removes receipts
 * but never rewrites `sent_at`, so the last delivery stays the last time the
 * owning instance did anything, while the database file's own timestamp moves
 * every time the sweep opens it.
 */
export async function readCollectorSentryLastDelivery(root) {
  let db;
  try {
    db = await openOutbox(root, { create: false });
  } catch {
    return null;
  }
  try {
    const row = db.prepare("SELECT MAX(sent_at) AS t FROM events").get();
    return typeof row?.t === "number" ? row.t : null;
  } finally {
    db.close();
  }
}

/** At-least-once delivery; receipts survive collector checkpoints and restarts. */
export async function drainCollectorSentry(root, config, { fetchImpl = globalThis.fetch, limit = DEFAULT_COLLECTOR_SENTRY_EVENT_LIMIT, isAlive = processAlive, birthOf = processBirth, budgetMs = 5000, requestLimit = 32, prioritizeUnnarrowed = false } = {}) {
  if (!Number.isSafeInteger(requestLimit) || requestLimit < 1 || requestLimit > 1000) throw new Error("Outbox request limit must be between 1 and 1000");
  const db = await openOutbox(root);
  const owner = randomUUID();
  const deadline = Date.now() + budgetMs;
  let delivered = 0;
  let quarantined = 0;
  let requests = 0;
  let claimPass = 0;

  const quarantine = (id) => {
    db.prepare("UPDATE events SET state='quarantined', owner=NULL, pid=NULL, birth=NULL WHERE id=? AND owner=?").run(id, owner);
    quarantined += 1;
  };
  const safeEvent = (row) => {
    const event = JSON.parse(row.payload);
    if (event.eventId !== row.id) throw new Error("Outbox identity mismatch");
    const hasTiming = durationFitsTimestamp(event.durationMs, Date.parse(event.ts));
    const attributes = scrubOtlpAttributes(event.attributes).filter((attribute) => {
      if (!hasTiming && attribute.key === "duration_ms") return false;
      const value = scalarFromAnyValue(attribute.value);
      if (typeof value === "number") return Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER;
      return typeof value === "string" && value.split(",").every((part) => telemetryIdentifier(part));
    });
    const nativeTurn = attributes.some((attribute) => attribute.key === "gen_ai.operation.name" && scalarFromAnyValue(attribute.value) === "botfleet.turn");
    const knownCall = attributes.some((attribute) => attribute.key === "gen_ai.operation.name" && scalarFromAnyValue(attribute.value) === "chat");
    // Legacy pending spans keep their durable payload and identity; unknown timing travels as a log.
    const safe = { eventId: row.id, ts: event.ts, kind: event.kind === "span" && hasTiming ? "span" : "log", name: nativeTurn ? "botfleet.turn" : knownCall || event.kind === "span" ? "chat" : "usage_observation", attributes, body: { stringValue: rebuildLogBody(attributes) } };
    if (nativeTurn || knownCall) {
      if (safe.kind === "span") safe.status = { code: event.status?.code === 2 ? 2 : 1 };
      else safe.severityNumber = event.severityNumber === 17 || event.status?.code === 2 ? 17 : 9;
    }
    if (hasTiming) safe.durationMs = event.durationMs;
    return safe;
  };

  const deliverGroup = async (group) => {
    if (!group.length) return;
    if (Date.now() >= deadline || requests >= requestLimit) throw new Error("Outbox delivery budget exhausted");
    requests += 1;
    const logs = group[0].kind === "log";
    const response = await fetchImpl(`${config.endpoint}/v1/${logs ? "logs" : "traces"}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(config.destination === "hub" ? { authorization: `Bearer ${config.token}` } : { "x-sentry-auth": `sentry sentry_key=${config.publicKey}` }) },
      body: JSON.stringify(logs ? buildLogsEnvelope(group) : buildTracesEnvelope(group)),
      signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())), redirect: "error",
    });
    let poisoned = [400, 409, 413, 422].includes(response.status);
    if (!response.ok && !poisoned) throw new Error("Outbox destination did not accept delivery");
    if (response.ok) {
      const text = await response.text();
      const raw = text ? JSON.parse(text) : {};
      if (config.destination === "hub") {
        const result = HubAckSchema.safeParse(raw);
        if (!result.success || result.data.received !== result.data.written || result.data.received > group.length || result.data.ignored !== group.length - result.data.received) throw new Error("Hub acknowledgement is incomplete or invalid");
        poisoned = result.data.ignored > 0;
      } else {
        const result = otlpAckSchema(logs).safeParse(raw);
        if (!result.success) throw new Error("OTLP acknowledgement is invalid");
        const partial = result.data.partialSuccess ?? result.data.partial_success;
        const rejected = partial?.rejectedSpans ?? partial?.rejected_spans ?? partial?.rejectedLogRecords ?? partial?.rejected_log_records ?? 0;
        if (rejected > group.length) throw new Error("OTLP acknowledgement rejection count exceeds submitted records");
        poisoned = rejected > 0;
      }
    }
    if (poisoned) {
      if (group.length === 1) { quarantine(group[0].eventId); return; }
      const middle = Math.ceil(group.length / 2);
      // Persist narrowing before recursion so an interrupted split still makes progress.
      db.exec("BEGIN IMMEDIATE");
      try {
        const narrow = db.prepare("UPDATE events SET retry_batch_size=MIN(retry_batch_size,?) WHERE id=? AND owner=?");
        for (const event of group) narrow.run(middle, event.eventId, owner);
        db.exec("COMMIT");
      } catch (error) { if (db.isTransaction) db.exec("ROLLBACK"); throw error; }
      await deliverGroup(group.slice(0, middle));
      await deliverGroup(group.slice(middle));
      return;
    }
    db.exec("BEGIN IMMEDIATE");
    try {
      const acknowledge = db.prepare("UPDATE events SET state='sent', owner=NULL, pid=NULL, birth=NULL, sent_at=? WHERE id=? AND owner=?");
      for (const event of group) acknowledge.run(Date.now(), event.eventId, owner);
      db.exec("COMMIT");
    } catch (error) { if (db.isTransaction) db.exec("ROLLBACK"); throw error; }
    delivered += group.length;
  };

  try {
    const invocationBirth = await birthOf(process.pid) ?? null;
    for (let count = 0; count < limit && Date.now() < deadline;) {
      let rows;
      const heldRows = db.prepare("SELECT id, owner, pid, birth FROM events WHERE state='sending' LIMIT 1000").all();
      const processChecks = new Map();
      for (const held of heldRows) {
        if (!Number.isSafeInteger(held.pid) || held.pid <= 0 || processChecks.has(held.pid)) continue;
        processChecks.set(held.pid, (async () => {
          const alive = held.pid === process.pid || isAlive(held.pid);
          return { alive, birth: held.pid === process.pid ? invocationBirth : alive ? await birthOf(held.pid) : undefined };
        })());
      }
      const statuses = new Map(await Promise.all([...processChecks].map(async ([pid, pending]) => [pid, await pending])));
      const stale = heldRows.filter((held) => {
        const status = statuses.get(held.pid);
        return status && (!status.alive || (held.birth && status.birth && held.birth !== status.birth));
      });
      db.exec("BEGIN IMMEDIATE");
      try {
        const recover = db.prepare("UPDATE events SET state='pending', owner=NULL, pid=NULL, birth=NULL WHERE id=? AND state='sending' AND owner IS ? AND pid IS ? AND birth IS ?");
        for (const held of stale) recover.run(held.id, held.owner, held.pid, held.birth);
        const order = prioritizeUnnarrowed && claimPass++ % 2 === 0 ? "retry_batch_size DESC, rowid DESC" : "rowid";
        const candidates = db.prepare(`SELECT id, retry_batch_size FROM events WHERE state='pending' ORDER BY ${order} LIMIT ?`).all(Math.min(100, limit - count));
        const batchSize = candidates.reduce((size, row) => Math.min(size, Number.isSafeInteger(row.retry_batch_size) && row.retry_batch_size > 0 ? row.retry_batch_size : 1), 100);
        const picked = candidates.slice(0, batchSize).map((row) => row.id);
        rows = picked.length ? db.prepare(`SELECT id, payload FROM events WHERE id IN (${picked.map(() => "?").join(",")}) ORDER BY rowid`).all(...picked) : [];
        const claim = db.prepare("UPDATE events SET state='sending', owner=?, pid=?, birth=? WHERE id=?");
        for (const row of rows) claim.run(owner, process.pid, invocationBirth, row.id);
        db.exec("COMMIT");
      } catch (error) { if (db.isTransaction) db.exec("ROLLBACK"); throw error; }
      if (!rows.length) break;
      count += rows.length;
      const safeEvents = [];
      for (const row of rows) {
        try { safeEvents.push(safeEvent(row)); } catch { quarantine(row.id); }
      }
      try {
        for (const kind of ["span", "log"]) await deliverGroup(safeEvents.filter((event) => event.kind === kind));
      } catch {
        db.prepare("UPDATE events SET state='pending', owner=NULL, pid=NULL, birth=NULL WHERE owner=?").run(owner);
        break;
      }
    }
    return { delivered, quarantined, pending: !!db.prepare("SELECT 1 FROM events WHERE state!='sent' LIMIT 1").get() };
  } finally {
    db.prepare("UPDATE events SET state='pending', owner=NULL, pid=NULL, birth=NULL WHERE owner=?").run(owner);
    db.close();
  }
}

/** Explicit bounded maintenance; pending telemetry is never eligible. */
export async function pruneCollectorSentryReceipts(root, { successfulThrough, retentionDays = 180, limit = 10000, now = Date.now() } = {}) {
  const checkpoint = new Date(successfulThrough).getTime();
  if (!Number.isFinite(checkpoint) || checkpoint > now || !Number.isInteger(retentionDays) || retentionDays < 180 || !Number.isInteger(limit) || limit < 1 || limit > 10000) throw new Error("Receipt pruning requires a verified checkpoint and at least 180 days of retention");
  const cutoff = new Date(checkpoint - (retentionDays + 1) * 86400000).toISOString();
  const db = await openOutbox(root, { create: false });
  try {
    db.exec("BEGIN IMMEDIATE");
    const result = db.prepare("DELETE FROM events WHERE id IN (SELECT id FROM events WHERE state='sent' AND sent_at < ? AND json_extract(payload, '$.ts') < ? ORDER BY rowid LIMIT ?)").run(now - retentionDays * 86400000, cutoff, limit);
    if (result.changes === 0) {
      // Nothing was prunable, so nothing is written.  Recording the boundary
      // would move the outbox's file timestamp, and the sweep measures that
      // timestamp to decide whether an instance is still alive: a maintenance
      // job that refreshed it would keep an empty outbox looking freshly
      // written, and it would never age out.  The boundary therefore records
      // the last cutoff at which receipts were actually removed, which is what
      // it is an audit of.
      db.exec("ROLLBACK");
      return { removed: 0, replayBefore: cutoff };
    }
    db.prepare("INSERT INTO metadata (key,value) VALUES ('receipt_prune_boundary',?) ON CONFLICT(key) DO UPDATE SET value=MAX(value,excluded.value)").run(cutoff);
    db.exec("COMMIT");
    return { removed: result.changes, replayBefore: cutoff };
  } catch (error) { if (db.isTransaction) db.exec("ROLLBACK"); throw error; }
  finally { db.close(); }
}

export async function retryCollectorSentryQuarantine(root, eventId) {
  if (!/^[a-f0-9]{64}$/.test(eventId || "")) throw new Error("Provide one exact quarantined event ID");
  const db = await openOutbox(root, { create: false });
  try { return { requeued: db.prepare("UPDATE events SET state='pending' WHERE id=? AND state='quarantined'").run(eventId).changes }; }
  finally { db.close(); }
}
