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

import { readdir, readFile, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import {
  countCollectorSentryReceipts,
  pruneCollectorSentryReceipts,
  readCollectorSentryIdentity,
  readCollectorSentryLastDelivery,
  readCollectorSentryProducerFromReceipts,
} from "./lib/collector-sentry-bridge.mjs";
import { collectorStatePath } from "./lib/run-session-token-collector.mjs";

const DAY = 24 * 60 * 60 * 1000;
const DEFAULT_STATE_ROOT =
  process.env.COLLECTOR_SENTRY_STATE_DIR || join(homedir(), ".cache", "usage-monitor", "sentry-outbox");
const DEFAULT_CHECKPOINT_ROOT = join(homedir(), ".cache", "usage-monitor", "collector-state");
const DEFAULT_MAX_BATCHES = 50;
const DEFAULT_ORPHAN_AFTER_DAYS = 7;

/** The producer's recorded watermark, or null when there is no usable one. */
export async function readCollectorCheckpoint(producerId, checkpointRoot) {
  try {
    const raw = await readFile(collectorStatePath(producerId, checkpointRoot), "utf8");
    const parsed = JSON.parse(raw);
    const successfulThrough = parsed?.successfulThrough;
    if (typeof successfulThrough !== "string" || !successfulThrough) return null;
    const when = new Date(successfulThrough);
    if (Number.isNaN(when.getTime())) return null;
    return successfulThrough;
  } catch {
    return null;
  }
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
    return { stateRoot, pruned: 0, outboxes: 0, skipped: [], reclaimed: [], orphaned: [] };
  }
  const summary = { stateRoot, pruned: 0, outboxes: 0, skipped: [], reclaimed: [], orphaned: [] };
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const root = join(stateRoot, entry.name);
    // The file timestamps are read BEFORE the sweep opens the outbox, because
    // opening it is itself a write and would make a dead outbox look live.
    const fileIdleMs = await outboxIdleMs(root, now);
    const identity = await readCollectorSentryIdentity(root);
    const producerId =
      identity?.producerId ?? (await readCollectorSentryProducerFromReceipts(root));
    if (!producerId) {
      summary.skipped.push({ outbox: entry.name, reason: "producer-unknown" });
      continue;
    }
    const successfulThrough = await readCollectorCheckpoint(producerId, checkpointRoot);
    if (!successfulThrough) {
      summary.skipped.push({ outbox: entry.name, reason: "no-checkpoint", producerId });
      continue;
    }
    summary.outboxes += 1;
    let removed = 0;
    if (!dryRun) {
      for (let batch = 0; batch < maxBatches; batch += 1) {
        const result = await pruneCollectorSentryReceipts(root, {
          successfulThrough,
          retentionDays,
          now,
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
    // The most recent evidence of activity is what decides: an instance is
    // alive if it either wrote to the outbox or delivered from it recently.
    // The last delivery is the evidence that survives the sweep, because a
    // prune removes receipts but never rewrites `sent_at`, while the database
    // file's own timestamp moves every time the sweep opens it.
    const lastDelivery = await readCollectorSentryLastDelivery(root);
    const idleMs = Math.min(
      fileIdleMs ?? Number.POSITIVE_INFINITY,
      lastDelivery ? now - lastDelivery : Number.POSITIVE_INFINITY,
    );
    if (!Number.isFinite(idleMs) || idleMs < orphanAfterDays * DAY) continue;
    const idleDays = Math.floor(idleMs / DAY);
    const remaining = await countCollectorSentryReceipts(root);
    if (remaining > 0) {
      summary.orphaned.push({ outbox: entry.name, producerId, idleDays, receipts: remaining });
      log(
        `orphaned ${producerId} outbox ${entry.name}: nothing written for ${idleDays} day(s), ` +
          `${remaining} receipt(s) still held`,
      );
      continue;
    }
    if (dryRun) {
      summary.reclaimed.push({ outbox: entry.name, producerId, idleDays });
      continue;
    }
    await rm(root, { recursive: true, force: true });
    summary.reclaimed.push({ outbox: entry.name, producerId, idleDays });
    log(`reclaimed the empty ${producerId} outbox ${entry.name} (idle ${idleDays} day(s))`);
  }
  return summary;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const value = (name) => {
    const index = args.indexOf(name);
    return index >= 0 ? args[index + 1] : undefined;
  };
  const retentionDays = value("--retention-days") ? Number(value("--retention-days")) : 180;
  const orphanAfterDays = value("--orphan-after-days")
    ? Number(value("--orphan-after-days"))
    : DEFAULT_ORPHAN_AFTER_DAYS;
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
    }),
  );
}
