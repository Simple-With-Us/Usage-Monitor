#!/usr/bin/env node
/**
 * Prune the collectors' durable Sentry receipt caches.
 *
 * The receipts are idempotency records: they say which telemetry events have
 * already been handed to Sentry, so a re-spooled event is not sent twice.
 * They were written on every pass and never pruned, so the caches grew for as
 * long as the collectors ran.  `pruneCollectorSentryReceipts` already knows how
 * to delete them safely - it needs the producer's verified checkpoint and
 * refuses to remove a receipt the collector might still need to replay - but
 * nothing ever called it.
 *
 * This calls it, once per outbox, for every outbox whose producer is known:
 *
 *   * the producer comes from the identity row the bridge records, or, for an
 *     outbox written before that row existed, from the platform a receipt's own
 *     payload names;
 *   * the producer's checkpoint gives the watermark, and without one nothing
 *     is pruned, because there is no way to prove a receipt is no longer
 *     needed;
 *   * the prune runs in batches until it stops removing anything, because one
 *     call removes at most `limit` receipts.
 *
 * An outbox whose instance is gone is dead weight.  The directory name is a
 * hash, so the only evidence that an instance is gone is that nothing has
 * written to the directory for the orphan window; an outbox that has been
 * quiet that long and holds no receipts left is removed, and one that still
 * holds receipts is reported so an operator can see it.
 *
 * Usage:
 *   node scripts/prune-collector-sentry-outboxes.mjs [--retention-days N]
 *     [--orphan-after-days N] [--state-root DIR] [--checkpoint-root DIR]
 *     [--dry-run]
 */

import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

import {
  countCollectorSentryReceipts,
  isBusyDatabase,
  pruneCollectorSentryReceipts,
  reclaimEmptyCollectorSentryOutbox,
  readCollectorSentryIdentity,
  readCollectorSentryLastDelivery,
  readCollectorSentryProducerFromReceipts,
} from "./lib/collector-sentry-bridge.mjs";

const DAY = 24 * 60 * 60 * 1000;
const DEFAULT_STATE_ROOT =
  process.env.COLLECTOR_SENTRY_STATE_DIR || join(homedir(), ".cache", "usage-monitor", "sentry-outbox");
const DEFAULT_CHECKPOINT_ROOT = join(homedir(), ".cache", "usage-monitor", "collector-state");
const DEFAULT_MAX_BATCHES = 50;
const DEFAULT_ORPHAN_AFTER_DAYS = 7;
// The sweep and the collector share the outbox, so the batch is kept small: a
// shorter transaction holds the lock for less time, and the collector's own
// lock timeout is short.
const PRUNE_BATCH_LIMIT = 1000;
const PRUNE_ATTEMPTS = 3;
const PRUNE_BACKOFF_MS = 250;

/**
 * The shape of a collector checkpoint file.
 *
 * The file is written by the collector and read by this job, so it is untrusted
 * input, and a watermark authorizes the deletion of receipts: its fields are
 * read only after the file has been validated against this schema.
 */
const CheckpointSchema = z.object({
  version: z.literal(1),
  producerId: z.string().min(1),
  successfulThrough: z.string().min(1),
});

/**
 * The producer's recorded watermark, or null when there is no usable one.
 *
 * The checkpoint file is named after the collector's STATE KEY, which is not
 * always the producer id: the minimax collector writes `minimax-runtime.json`
 * for the producer `minimax-code`, so looking the file up by name misses it
 * and the outbox is never pruned.  The checkpoint root is therefore scanned, and
 * the file that records this producer is the one that answers.
 *
 * A watermark authorizes the deletion of receipts, so the file has to prove it
 * belongs to the producer it is used against: its version and its recorded
 * producer id must match, and a watermark dated in the future is a skewed
 * clock rather than a watermark.
 */
export async function readCollectorCheckpoint(producerId, checkpointRoot, now = Date.now(), checkpointKey = null) {
  // The collector records the key of the checkpoint that governs its outbox
  // when the two names differ, and the checkpoint file is the one named after
  // that key.  The file has to agree with the key it is named after, because a
  // watermark authorizes the deletion of receipts.
  if (checkpointKey) {
    const parsed = await readCheckpointFile(join(checkpointRoot, `${sanitizeCheckpointKey(checkpointKey)}.json`));
    if (!parsed || parsed.version !== 1 || parsed.producerId !== checkpointKey) return null;
    return usableWatermark(parsed, now);
  }
  let names;
  try {
    names = await readdir(checkpointRoot);
  } catch {
    return null;
  }
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const parsed = await readCheckpointFile(join(checkpointRoot, name));
    if (!parsed || parsed.version !== 1 || parsed.producerId !== producerId) continue;
    const watermark = usableWatermark(parsed, now);
    if (watermark) return watermark;
  }
  return null;
}

/** The checkpoint key as a file name, the way the collector names its state. */
function sanitizeCheckpointKey(key) {
  return String(key).replace(/[^a-zA-Z0-9._-]/g, "_");
}

/** One checkpoint file, or null when it cannot be read or parsed. */
async function readCheckpointFile(path) {
  let raw;
  try {
    raw = JSON.parse(await readFile(path, "utf8"));
  } catch {
    return null;
  }
  // The file is untrusted input, and the watermark it holds decides which
  // receipts may be removed, so its shape is checked before any field of it is
  // read.
  const parsed = CheckpointSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

/** The watermark of a checkpoint, when it is one this job may act on. */
function usableWatermark(parsed, now) {
  const successfulThrough = parsed?.successfulThrough;
  if (typeof successfulThrough !== "string" || !successfulThrough) return null;
  const when = new Date(successfulThrough).getTime();
  if (!Number.isFinite(when) || when > now) return null;
  return successfulThrough;
}

/**
 * How long an outbox has gone unwritten, or null when it cannot be measured.
 *
 * The SQLite database writes through a WAL file, so the newest of the files in
 * the directory is the honest measure of the last write, not the database
 * file's own timestamp.
 */
export async function outboxIdleMs(root, now = Date.now()) {
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return null;
  }
  let newest = 0;
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    try {
      const info = await stat(join(root, entry.name));
      if (info.mtimeMs > newest) newest = info.mtimeMs;
    } catch {
      /* a file that vanished is not evidence of activity */
    }
  }
  return newest ? now - newest : null;
}

/**
 * Prune every outbox under `stateRoot` whose producer is known.
 *
 * An outbox is skipped, and reported, when its producer cannot be identified
 * or has no checkpoint: without a checkpoint there is nothing to prune
 * against, and deleting receipts on a guess is how a stored event gets sent
 * to Sentry twice.
 */
export async function pruneCollectorSentryOutboxes({
  stateRoot = DEFAULT_STATE_ROOT,
  checkpointRoot = DEFAULT_CHECKPOINT_ROOT,
  retentionDays = 180,
  maxBatches = DEFAULT_MAX_BATCHES,
  orphanAfterDays = DEFAULT_ORPHAN_AFTER_DAYS,
  now = Date.now(),
  dryRun = false,
  log = console.log,
} = {}) {
  let entries = [];
  try {
    entries = await readdir(stateRoot, { withFileTypes: true });
  } catch {
    return {
      stateRoot,
      pruned: 0,
      outboxes: 0,
      skipped: [],
      reclaimed: [],
      orphaned: [],
      unreadable: [],
      errors: [],
    };
  }
  // The orphan threshold decides whether a directory is DELETED, so a value
  // that does not make sense must stop the run rather than quietly disable the
  // gate: a non-positive or non-numeric threshold compares false, which would
  // delete every empty outbox however recently it was written.
  if (!Number.isFinite(orphanAfterDays) || orphanAfterDays < 1) {
    throw new Error("The orphan threshold must be a finite number of at least one day");
  }
  const summary = {
    stateRoot,
    pruned: 0,
    outboxes: 0,
    skipped: [],
    reclaimed: [],
    orphaned: [],
    unreadable: [],
    errors: [],
  };
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    try {
      await sweepOutbox(entry.name, summary, {
        stateRoot,
        checkpointRoot,
        retentionDays,
        maxBatches,
        orphanAfterDays,
        now,
        dryRun,
        log,
      });
    } catch (error) {
      // One outbox that cannot be swept must not stop the others: a busy
      // database, a corrupt file or a clock that moved backwards is a problem
      // with that outbox, not with the sweep.
      const reason = error instanceof Error ? error.message : String(error);
      summary.errors.push({ outbox: entry.name, reason });
      log(`failed to sweep the ${entry.name} outbox: ${reason}`);
    }
  }
  return summary;
}

/** Sweep one outbox.  Throws only when that outbox could not be swept. */
async function sweepOutbox(name, summary, options) {
  const {
    stateRoot,
    checkpointRoot,
    retentionDays,
    maxBatches,
    orphanAfterDays,
    now,
    dryRun,
    log,
  } = options;
  const root = join(stateRoot, name);
  // The file timestamps are read BEFORE the sweep opens the outbox, because
  // opening it is itself a write and would make a dead outbox look live.
  const fileIdleMs = await outboxIdleMs(root, now);
  const identity = await readCollectorSentryIdentity(root);
  const producerId = identity?.producerId ?? (await readCollectorSentryProducerFromReceipts(root));
  if (!producerId) {
    summary.skipped.push({ outbox: name, reason: "producer-unknown" });
    return;
  }
  const successfulThrough = await readCollectorCheckpoint(
    producerId,
    checkpointRoot,
    now,
    identity?.checkpointKey ?? null,
  );
  if (!successfulThrough) {
    // A missing checkpoint means no receipt may be deleted.  It does not mean
    // the outbox can never be reclaimed: an empty outbox whose instance is gone
    // holds nothing to delete, so the reclaim decision is still made.
    summary.skipped.push({ outbox: name, reason: "no-checkpoint", producerId });
    await reclaimIfIdle(root, name, producerId, fileIdleMs, summary, options);
    return;
  }
  summary.outboxes += 1;
  let removed = 0;
  if (!dryRun) {
    for (let batch = 0; batch < maxBatches; batch += 1) {
      const result = await pruneWithRetry(root, {
        successfulThrough,
        retentionDays,
        now,
        limit: PRUNE_BATCH_LIMIT,
      });
      removed += result.removed;
      if (result.removed === 0) break;
    }
  }
  summary.pruned += removed;
  log(
    `pruned ${removed} receipt(s) from the ${producerId} outbox ` +
      `(checkpoint ${successfulThrough}, ${retentionDays} day retention)`,
  );
  await reclaimIfIdle(root, name, producerId, fileIdleMs, summary, options);
}

/**
 * Reclaim an empty outbox whose instance is gone, or report it.
 *
 * Reclaiming needs no watermark: an outbox that holds no receipts and has not
 * been written to for the orphan window belongs to an instance that is gone,
 * and there is nothing in it to lose.
 *
 * The most recent evidence of activity is what decides: an instance is alive
 * if it either wrote to the outbox or delivered from it recently.  The last
 * delivery is the evidence that survives the sweep, because a prune removes
 * receipts but never rewrites `sent_at`.
 */
async function reclaimIfIdle(root, name, producerId, fileIdleMs, summary, options) {
  const { now, orphanAfterDays, dryRun, log } = options;
  const lastDelivery = await readCollectorSentryLastDelivery(root);
  const idleMs = Math.min(
    fileIdleMs ?? Number.POSITIVE_INFINITY,
    lastDelivery ? now - lastDelivery : Number.POSITIVE_INFINITY,
  );
  if (!Number.isFinite(idleMs) || idleMs < orphanAfterDays * DAY) return;
  const idleDays = Math.floor(idleMs / DAY);
  const remaining = await countCollectorSentryReceipts(root);
  if (remaining === null) {
    // The receipts could not be read, so this outbox holds receipts nobody has
    // inspected.  It is reported and left alone: reclaiming it would delete
    // data the sweep never saw.
    summary.unreadable.push({ outbox: name, producerId, idleDays });
    log(
      `unreadable ${producerId} outbox ${name}: the receipts could not be read, ` +
        `so it was left alone`,
    );
    return;
  }
  if (remaining > 0) {
    summary.orphaned.push({ outbox: name, producerId, idleDays, receipts: remaining });
    log(
      `orphaned ${producerId} outbox ${name}: nothing written for ${idleDays} day(s), ` +
        `${remaining} receipt(s) still held`,
    );
    return;
  }
  if (dryRun) {
    summary.reclaimed.push({ outbox: name, producerId, idleDays });
    return;
  }
  // The removal happens under the outbox's write lock, which is the lock the
  // collector's own writes take, so a collector writing at that moment cannot
  // lose the row it is writing into a directory that is being removed.
  const result = await reclaimEmptyCollectorSentryOutbox(root);
  if (!result.reclaimed) {
    // A receipt arrived between the count above and the lock.  The outbox is
    // left in place and reported.
    summary.orphaned.push({ outbox: name, producerId, idleDays, receipts: result.receipts });
    log(
      `orphaned ${producerId} outbox ${name}: ${result.receipts} receipt(s) arrived before it could be reclaimed`,
    );
    return;
  }
  summary.reclaimed.push({ outbox: name, producerId, idleDays });
  log(`reclaimed the empty ${producerId} outbox ${name} (idle ${idleDays} day(s))`);
}

/**
 * Prune one outbox, retrying while the collector holds the outbox lock.
 *
 * The sweep and the collector share the outbox, and the collector's lock
 * timeout is short: a prune that gives up on the first busy error would leave
 * the collector's own write to fail instead.  A busy database is worth another
 * try, and the batch is kept small so each transaction holds the lock for a
 * short time.
 */
async function pruneWithRetry(root, options) {
  let lastError;
  for (let attempt = 0; attempt < PRUNE_ATTEMPTS; attempt += 1) {
    try {
      return await pruneCollectorSentryReceipts(root, options);
    } catch (error) {
      if (!isBusyDatabase(error)) throw error;
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, PRUNE_BACKOFF_MS * (attempt + 1)));
    }
  }
  throw lastError;
}

/**
 * Whether an error is SQLite reporting that another process holds the lock.
 *
 * The check lives in the bridge, because the collector and this job share the
 * outbox and have to recognise a busy database the same way; it is re-exported
 * here for the callers that have always read it from this script.
 */
export { isBusyDatabase };

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const value = (name) => {
    const index = args.indexOf(name);
    return index >= 0 ? args[index + 1] : undefined;
  };
  const retentionDays = value("--retention-days") ? Number(value("--retention-days")) : 180;
  if (!Number.isInteger(retentionDays) || retentionDays < 180) {
    console.error("--retention-days must be an integer of at least 180");
    process.exit(1);
  }
  const orphanAfterDays = value("--orphan-after-days")
    ? Number(value("--orphan-after-days"))
    : DEFAULT_ORPHAN_AFTER_DAYS;
  if (!Number.isFinite(orphanAfterDays) || orphanAfterDays < 1) {
    console.error("--orphan-after-days must be a finite number of at least 1");
    process.exit(1);
  }
  const summary = await pruneCollectorSentryOutboxes({
    stateRoot: value("--state-root") || DEFAULT_STATE_ROOT,
    checkpointRoot: value("--checkpoint-root") || DEFAULT_CHECKPOINT_ROOT,
    retentionDays,
    orphanAfterDays,
    dryRun: args.includes("--dry-run"),
  });
  console.log(
    JSON.stringify({
      ...summary,
      skippedCount: summary.skipped.length,
      orphanedCount: summary.orphaned.length,
      reclaimedCount: summary.reclaimed.length,
      unreadableCount: summary.unreadable.length,
      errorCount: summary.errors.length,
    }),
  );
}
