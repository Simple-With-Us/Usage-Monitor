#!/usr/bin/env node
/**
 * Offline tests for the collectors' Sentry receipt prune.
 *
 * No network, no Sentry, no collector: the receipts are written straight into
 * a temporary outbox and the sweep is run against it.
 *   node scripts/test-collector-sentry-outboxes.mjs
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readdirSync, statSync, utimesSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import {
  recordCollectorSentryIdentity,
  readCollectorSentryIdentity,
  reclaimEmptyCollectorSentryOutbox,
  writeCollectorSentryReceipts,
} from "./lib/collector-sentry-bridge.mjs";
import {
  pruneCollectorSentryOutboxes,
  readCollectorCheckpoint,
} from "./prune-collector-sentry-outboxes.mjs";

const DAY = 24 * 60 * 60 * 1000;
let failures = 0;
let passes = 0;

async function test(name, fn) {
  try {
    await fn();
    console.log(`  ok  ${name}`);
    passes += 1;
  } catch (error) {
    console.log(`  FAIL ${name}: ${error.message}`);
    failures += 1;
  }
}

/** A temporary state root with a checkpoint root beside it. */
function scratch() {
  const base = mkdtempSync(join(tmpdir(), "collector-outbox-prune-"));
  const stateRoot = join(base, "sentry-outbox");
  const checkpointRoot = join(base, "collector-state");
  mkdirSync(stateRoot, { recursive: true });
  mkdirSync(checkpointRoot, { recursive: true });
  return { base, stateRoot, checkpointRoot };
}

/** An outbox with receipts, the oldest ones already sent long ago. */
function writeOutbox(stateRoot, name, { sent = 0, pending = 0, daysAgo = 400, platform = null } = {}) {
  const root = join(stateRoot, name);
  mkdirSync(root, { recursive: true });
  const db = new DatabaseSync(join(root, "outbox.sqlite"));
  db.exec("PRAGMA journal_mode=WAL;");
  db.exec("CREATE TABLE IF NOT EXISTS events (id TEXT PRIMARY KEY, payload TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending', owner TEXT, pid INTEGER, birth TEXT, sent_at INTEGER)");
  db.exec("CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  const old = new Date(Date.now() - daysAgo * DAY).toISOString();
  const now = Date.now();
  const payload = (extra) => JSON.stringify({ ts: old, metricType: "usage", ...(platform ? { platform } : {}), ...extra });
  for (let index = 0; index < sent; index += 1) {
    db.prepare("INSERT INTO events (id,payload,state,sent_at) VALUES (?,?,?,?)").run(
      `old-${name}-${index}`,
      payload(),
      "sent",
      now - daysAgo * DAY,
    );
  }
  for (let index = 0; index < pending; index += 1) {
    db.prepare("INSERT INTO events (id,payload,state,sent_at) VALUES (?,?,?,?)").run(
      `pending-${name}-${index}`,
      payload(),
      "pending",
      null,
    );
  }
  db.close();
  return root;
}

function countEvents(root, state = null) {
  const db = new DatabaseSync(join(root, "outbox.sqlite"), { readOnly: true });
  try {
    const where = state ? " WHERE state=?" : "";
    const rows = db.prepare(`SELECT COUNT(*) AS n FROM events${where}`).all(...(state ? [state] : []));
    return rows[0].n;
  } finally {
    db.close();
  }
}

/** Make every file in an outbox look like it was last written days ago. */
function ageOutbox(root, days) {
  const when = new Date(Date.now() - days * DAY);
  for (const name of readdirSync(root)) {
    const path = join(root, name);
    if (statSync(path).isFile()) utimesSync(path, when, when);
  }
}

/** A checkpoint file for a producer, so the sweep has a watermark to use. */
function writeCheckpoint(checkpointRoot, producerId) {
  writeFileSync(
    join(checkpointRoot, `${producerId}.json`),
    JSON.stringify({ version: 1, producerId, successfulThrough: new Date().toISOString() }),
  );
}

console.log("collector sentry outbox prune");

await test("an outbox records the producer that owns it", async () => {
  const { base, stateRoot } = scratch();
  try {
    const root = writeOutbox(stateRoot, "producer-a");
    assert.equal(await readCollectorSentryIdentity(root), null, "a fresh outbox has no identity yet");
    await recordCollectorSentryIdentity(root, { producerId: "claude-code", producerInstanceId: "host-1" });
    const identity = await readCollectorSentryIdentity(root);
    assert.equal(identity.producerId, "claude-code");
    assert.equal(identity.producerInstanceId, "host-1");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

await test("the sweep prunes the receipts a producer's checkpoint makes prunable", async () => {
  const { base, stateRoot, checkpointRoot } = scratch();
  try {
    const root = writeOutbox(stateRoot, "producer-b", { sent: 25 });
    await recordCollectorSentryIdentity(root, { producerId: "claude-code" });
    // The producer's watermark is recent, so everything older than the
    // retention window relative to it is prunable.
    writeFileSync(
      join(checkpointRoot, "claude-code.json"),
      JSON.stringify({ version: 1, producerId: "claude-code", successfulThrough: new Date().toISOString() }),
    );
    const summary = await pruneCollectorSentryOutboxes({ stateRoot, checkpointRoot, log: () => {} });
    assert.equal(summary.outboxes, 1, "the known producer's outbox is swept");
    assert.equal(summary.pruned, 25, "the old sent receipts are pruned");
    assert.equal(countEvents(root), 0, "nothing is left in the outbox");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

await test("a receipt the collector might still replay is not pruned", async () => {
  const { base, stateRoot, checkpointRoot } = scratch();
  try {
    const root = writeOutbox(stateRoot, "producer-c", { sent: 5, daysAgo: 3 });
    await recordCollectorSentryIdentity(root, { producerId: "claude-code" });
    writeFileSync(
      join(checkpointRoot, "claude-code.json"),
      JSON.stringify({ version: 1, producerId: "claude-code", successfulThrough: new Date().toISOString() }),
    );
    await pruneCollectorSentryOutboxes({ stateRoot, checkpointRoot, log: () => {} });
    assert.equal(countEvents(root), 5, "recent receipts are kept: the checkpoint has not passed them");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

await test("an unsent receipt is never pruned", async () => {
  const { base, stateRoot, checkpointRoot } = scratch();
  try {
    const root = writeOutbox(stateRoot, "producer-d", { sent: 3, pending: 4 });
    await recordCollectorSentryIdentity(root, { producerId: "claude-code" });
    writeFileSync(
      join(checkpointRoot, "claude-code.json"),
      JSON.stringify({ version: 1, producerId: "claude-code", successfulThrough: new Date().toISOString() }),
    );
    await pruneCollectorSentryOutboxes({ stateRoot, checkpointRoot, log: () => {} });
    assert.equal(countEvents(root, "pending"), 4, "a receipt that was never sent stays: it still has to be delivered");
    assert.equal(countEvents(root, "sent"), 0, "the sent ones are pruned");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

await test("an outbox with no known producer is skipped, not guessed at", async () => {
  const { base, stateRoot, checkpointRoot } = scratch();
  try {
    const root = writeOutbox(stateRoot, "producer-unknown", { sent: 10 });
    writeFileSync(
      join(checkpointRoot, "claude-code.json"),
      JSON.stringify({ version: 1, producerId: "claude-code", successfulThrough: new Date().toISOString() }),
    );
    const summary = await pruneCollectorSentryOutboxes({ stateRoot, checkpointRoot, log: () => {} });
    assert.equal(summary.outboxes, 0, "an outbox with no identity is not swept");
    assert.equal(summary.skipped.length, 1, "and it is reported as skipped");
    assert.equal(summary.skipped[0].reason, "producer-unknown");
    assert.equal(countEvents(root), 10, "its receipts are left alone: there is no checkpoint to prune them against");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

await test("a producer with no checkpoint is skipped, not guessed at", async () => {
  const { base, stateRoot, checkpointRoot } = scratch();
  try {
    const root = writeOutbox(stateRoot, "producer-no-checkpoint", { sent: 10 });
    await recordCollectorSentryIdentity(root, { producerId: "never-ran" });
    const summary = await pruneCollectorSentryOutboxes({ stateRoot, checkpointRoot, log: () => {} });
    assert.equal(summary.outboxes, 0, "without a checkpoint nothing is pruned");
    assert.equal(summary.skipped[0].reason, "no-checkpoint");
    assert.equal(countEvents(root), 10, "its receipts are left alone");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

await test("a corrupt checkpoint is treated as no checkpoint", async () => {
  const { base, stateRoot, checkpointRoot } = scratch();
  try {
    const root = writeOutbox(stateRoot, "producer-corrupt", { sent: 4 });
    await recordCollectorSentryIdentity(root, { producerId: "claude-code" });
    writeFileSync(join(checkpointRoot, "claude-code.json"), "{not json");
    assert.equal(await readCollectorCheckpoint("claude-code", checkpointRoot), null);
    const summary = await pruneCollectorSentryOutboxes({ stateRoot, checkpointRoot, log: () => {} });
    assert.equal(summary.outboxes, 0);
    assert.equal(countEvents(root), 4, "a corrupt checkpoint proves nothing, so nothing is pruned");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

await test("an empty state root is not an error", async () => {
  const { base, stateRoot, checkpointRoot } = scratch();
  try {
    const summary = await pruneCollectorSentryOutboxes({ stateRoot, checkpointRoot, log: () => {} });
    assert.equal(summary.outboxes, 0);
    assert.equal(summary.pruned, 0);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

await test("an outbox with no identity row is pruned through the producer its receipts name", async () => {
  const { base, stateRoot, checkpointRoot } = scratch();
  try {
    const root = writeOutbox(stateRoot, "producer-legacy", { sent: 12, platform: "claude-code" });
    writeCheckpoint(checkpointRoot, "claude-code");
    const summary = await pruneCollectorSentryOutboxes({ stateRoot, checkpointRoot, log: () => {} });
    assert.equal(summary.outboxes, 1, "the producer a receipt names is enough to sweep the outbox");
    assert.equal(summary.pruned, 12);
    assert.equal(countEvents(root), 0);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

await test("an outbox nobody has written to is reported as orphaned, not removed", async () => {
  const { base, stateRoot, checkpointRoot } = scratch();
  try {
    const root = writeOutbox(stateRoot, "producer-gone", { sent: 4, daysAgo: 30 });
    await recordCollectorSentryIdentity(root, { producerId: "claude-code" });
    writeCheckpoint(checkpointRoot, "claude-code");
    ageOutbox(root, 30);
    const summary = await pruneCollectorSentryOutboxes({ stateRoot, checkpointRoot, log: () => {} });
    assert.equal(summary.reclaimed.length, 0, "an outbox that still holds receipts is not removed");
    assert.equal(summary.orphaned.length, 1, "it is reported instead");
    assert.equal(summary.orphaned[0].producerId, "claude-code");
    assert.equal(summary.orphaned[0].receipts, 4);
    assert.equal(existsSync(root), true, "the outbox is left in place");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

await test("an empty outbox nobody has written to is reclaimed", async () => {
  const { base, stateRoot, checkpointRoot } = scratch();
  try {
    const root = writeOutbox(stateRoot, "producer-gone-empty");
    await recordCollectorSentryIdentity(root, { producerId: "claude-code" });
    writeCheckpoint(checkpointRoot, "claude-code");
    ageOutbox(root, 30);
    const summary = await pruneCollectorSentryOutboxes({ stateRoot, checkpointRoot, log: () => {} });
    assert.equal(summary.reclaimed.length, 1, "an empty outbox of a dead instance is reclaimed");
    assert.equal(summary.reclaimed[0].producerId, "claude-code");
    assert.equal(existsSync(root), false, "the directory is gone");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

await test("an outbox written recently is never reclaimed", async () => {
  const { base, stateRoot, checkpointRoot } = scratch();
  try {
    const root = writeOutbox(stateRoot, "producer-live", { sent: 2, daysAgo: 400 });
    await recordCollectorSentryIdentity(root, { producerId: "claude-code" });
    writeCheckpoint(checkpointRoot, "claude-code");
    const summary = await pruneCollectorSentryOutboxes({ stateRoot, checkpointRoot, log: () => {} });
    assert.equal(summary.reclaimed.length, 0);
    assert.equal(summary.orphaned.length, 0, "a live instance is not an orphan");
    assert.equal(existsSync(root), true, "and its directory is left alone");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

await test("a dry run reports what it would reclaim and removes nothing", async () => {
  const { base, stateRoot, checkpointRoot } = scratch();
  try {
    const root = writeOutbox(stateRoot, "producer-dry");
    await recordCollectorSentryIdentity(root, { producerId: "claude-code" });
    writeCheckpoint(checkpointRoot, "claude-code");
    ageOutbox(root, 30);
    const summary = await pruneCollectorSentryOutboxes({ stateRoot, checkpointRoot, dryRun: true, log: () => {} });
    assert.equal(summary.reclaimed.length, 1, "the plan reports the reclaim");
    assert.equal(existsSync(root), true, "and a dry run removes nothing");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

await test("a sweep that removes nothing does not refresh the outbox's timestamp", async () => {
  const { base, stateRoot, checkpointRoot } = scratch();
  try {
    const root = writeOutbox(stateRoot, "producer-pending", { pending: 2 });
    await recordCollectorSentryIdentity(root, { producerId: "claude-code" });
    writeCheckpoint(checkpointRoot, "claude-code");
    ageOutbox(root, 30);
    const before = statSync(join(root, "outbox.sqlite")).mtimeMs;
    await pruneCollectorSentryOutboxes({ stateRoot, checkpointRoot, log: () => {} });
    const after = statSync(join(root, "outbox.sqlite")).mtimeMs;
    assert.equal(after, before, "a prune that removed nothing wrote nothing");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

await test("an orphaned outbox is still reported after a second sweep", async () => {
  const { base, stateRoot, checkpointRoot } = scratch();
  try {
    const root = writeOutbox(stateRoot, "producer-gone", { pending: 2 });
    await recordCollectorSentryIdentity(root, { producerId: "claude-code" });
    writeCheckpoint(checkpointRoot, "claude-code");
    ageOutbox(root, 30);
    const first = await pruneCollectorSentryOutboxes({ stateRoot, checkpointRoot, log: () => {} });
    assert.equal(first.orphaned.length, 1, "the first sweep reports the orphan");
    const second = await pruneCollectorSentryOutboxes({ stateRoot, checkpointRoot, log: () => {} });
    assert.equal(
      second.orphaned.length,
      1,
      "the sweep's own write must not make a dead outbox look alive",
    );
    assert.equal(existsSync(root), true, "and the outbox is still there to be reported");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

await test("an outbox whose receipts cannot be read is reported, not reclaimed", async () => {
  const { base, stateRoot, checkpointRoot } = scratch();
  try {
    const root = writeOutbox(stateRoot, "producer-unreadable", { pending: 2 });
    await recordCollectorSentryIdentity(root, { producerId: "claude-code" });
    writeCheckpoint(checkpointRoot, "claude-code");
    ageOutbox(root, 30);
    // The receipts become unreadable between the sweep identifying the producer
    // and the sweep counting what the outbox holds.  A count that cannot be
    // read is not a count of zero: reclaiming the outbox would delete receipts
    // the sweep never saw.
    const summary = await pruneCollectorSentryOutboxes({
      stateRoot,
      checkpointRoot,
      log: (line) => {
        if (line.startsWith("pruned")) writeFileSync(join(root, "outbox.sqlite"), "not a database");
      },
    });
    assert.equal(summary.reclaimed.length, 0, "an unreadable outbox is not reclaimed");
    assert.equal(summary.unreadable.length, 1, "it is reported instead");
    assert.equal(existsSync(root), true, "and its directory is left in place");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

await test("one outbox that cannot be swept does not stop the others", async () => {
  const { base, stateRoot, checkpointRoot } = scratch();
  try {
    const first = writeOutbox(stateRoot, "producer-a", { sent: 2, daysAgo: 400 });
    await recordCollectorSentryIdentity(first, { producerId: "claude-code" });
    const second = writeOutbox(stateRoot, "producer-b", { sent: 2, daysAgo: 400 });
    await recordCollectorSentryIdentity(second, { producerId: "claude-code" });
    writeCheckpoint(checkpointRoot, "claude-code");
    // A retention the prune refuses is a problem with that outbox's sweep, not
    // with the run: the other outboxes are still swept.
    const summary = await pruneCollectorSentryOutboxes({
      stateRoot,
      checkpointRoot,
      retentionDays: 30,
      log: () => {},
    });
    assert.equal(summary.errors.length, 2, "each outbox that could not be swept is reported");
    assert.equal(countEvents(first), 2, "and no outbox was left half swept");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

await test("a malformed receipt payload does not name the producer", async () => {
  const { base, stateRoot, checkpointRoot } = scratch();
  try {
    const root = writeOutbox(stateRoot, "producer-odd", { pending: 1 });
    // The payload does not match the shape the collector writes: the platform is
    // not a string, so the whole payload is untrusted and must not decide which
    // producer's checkpoint governs this outbox.
    const db = new DatabaseSync(join(root, "outbox.sqlite"));
    db.prepare("UPDATE events SET payload=? WHERE id=?").run(
      JSON.stringify({
        ts: new Date().toISOString(),
        platform: 42,
        attributes: [{ key: "agent.platform", value: { stringValue: "claude-code" } }],
      }),
      `pending-producer-odd-0`,
    );
    db.close();
    writeCheckpoint(checkpointRoot, "claude-code");
    const summary = await pruneCollectorSentryOutboxes({ stateRoot, checkpointRoot, log: () => {} });
    assert.equal(summary.skipped.length, 1, "the outbox is skipped");
    assert.equal(summary.skipped[0].reason, "producer-unknown", "because no producer can be trusted");
    assert.equal(summary.outboxes, 0, "and nothing was pruned against a guess");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

await test("a checkpoint is found by the producer it records, not by its file name", async () => {
  const { base, stateRoot, checkpointRoot } = scratch();
  try {
    const root = writeOutbox(stateRoot, "producer-state-key", { sent: 6, daysAgo: 400 });
    await recordCollectorSentryIdentity(root, { producerId: "minimax-code" });
    // The checkpoint file is named after the collector's state key, which is not
    // the producer id, so a lookup by file name misses it and the outbox is
    // never pruned.
    writeFileSync(
      join(checkpointRoot, "minimax-runtime.json"),
      JSON.stringify({ version: 1, producerId: "minimax-code", successfulThrough: new Date().toISOString() }),
    );
    const summary = await pruneCollectorSentryOutboxes({ stateRoot, checkpointRoot, log: () => {} });
    assert.equal(summary.outboxes, 1, "the outbox is swept");
    assert.equal(summary.pruned, 6, "and its receipts are pruned against its own checkpoint");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

await test("a checkpoint for another producer does not authorize a prune", async () => {
  const { base, stateRoot, checkpointRoot } = scratch();
  try {
    const root = writeOutbox(stateRoot, "producer-foreign", { sent: 8, daysAgo: 400 });
    await recordCollectorSentryIdentity(root, { producerId: "minimax-code" });
    // The file is named after the producer, but it records a different one: a
    // watermark authorizes the deletion of receipts, so it has to belong to the
    // producer it is used against.
    writeFileSync(
      join(checkpointRoot, "minimax-code.json"),
      JSON.stringify({ version: 1, producerId: "somebody-else", successfulThrough: new Date().toISOString() }),
    );
    assert.equal(await readCollectorCheckpoint("minimax-code", checkpointRoot), null);
    const summary = await pruneCollectorSentryOutboxes({ stateRoot, checkpointRoot, log: () => {} });
    assert.equal(summary.outboxes, 0, "the outbox is not swept against another producer's watermark");
    assert.equal(countEvents(root), 8, "and its receipts are left alone");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

await test("a checkpoint dated in the future is not a watermark", async () => {
  const { base, stateRoot, checkpointRoot } = scratch();
  try {
    const root = writeOutbox(stateRoot, "producer-skewed", { sent: 8, daysAgo: 400 });
    await recordCollectorSentryIdentity(root, { producerId: "claude-code" });
    writeFileSync(
      join(checkpointRoot, "claude-code.json"),
      JSON.stringify({ version: 1, producerId: "claude-code", successfulThrough: new Date(Date.now() + DAY).toISOString() }),
    );
    assert.equal(await readCollectorCheckpoint("claude-code", checkpointRoot), null);
    const summary = await pruneCollectorSentryOutboxes({ stateRoot, checkpointRoot, log: () => {} });
    assert.equal(summary.outboxes, 0, "a skewed clock does not authorize a prune");
    assert.equal(countEvents(root), 8, "and its receipts are left alone");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

await test("an empty outbox of a producer with no checkpoint is still reclaimed", async () => {
  const { base, stateRoot, checkpointRoot } = scratch();
  try {
    const root = writeOutbox(stateRoot, "producer-no-checkpoint-empty");
    await recordCollectorSentryIdentity(root, { producerId: "never-ran" });
    ageOutbox(root, 30);
    const summary = await pruneCollectorSentryOutboxes({ stateRoot, checkpointRoot, log: () => {} });
    assert.equal(summary.skipped.length, 1, "no receipt may be pruned without a checkpoint");
    assert.equal(summary.skipped[0].reason, "no-checkpoint");
    assert.equal(summary.reclaimed.length, 1, "but an empty outbox of a dead instance is still reclaimed");
    assert.equal(existsSync(root), false, "and its directory is gone");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

await test("an orphan threshold that does not make sense stops the sweep", async () => {
  const { base, stateRoot, checkpointRoot } = scratch();
  try {
    const root = writeOutbox(stateRoot, "producer-live", { sent: 2, daysAgo: 400 });
    await recordCollectorSentryIdentity(root, { producerId: "claude-code" });
    writeCheckpoint(checkpointRoot, "claude-code");
    for (const threshold of [Number.NaN, 0, -1, Number.POSITIVE_INFINITY]) {
      await assert.rejects(
        () => pruneCollectorSentryOutboxes({ stateRoot, checkpointRoot, orphanAfterDays: threshold, log: () => {} }),
        /orphan threshold/i,
        `a threshold of ${threshold} must not disable the deletion gate`,
      );
    }
    assert.equal(existsSync(root), true, "and no outbox was deleted");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

await test("a checkpoint named by the collector's state key governs its outbox", async () => {
  const { base, stateRoot, checkpointRoot } = scratch();
  try {
    // The minimax collector checkpoints under "minimax-runtime" while its
    // outbox belongs to the producer "minimax-code", so the outbox records the
    // key it checkpoints under and the sweep finds the checkpoint by that key.
    const root = writeOutbox(stateRoot, "producer-state-key", { sent: 6, daysAgo: 400 });
    await recordCollectorSentryIdentity(root, {
      producerId: "minimax-code",
      checkpointKey: "minimax-runtime",
    });
    writeCheckpoint(checkpointRoot, "minimax-runtime");
    const summary = await pruneCollectorSentryOutboxes({ stateRoot, checkpointRoot, log: () => {} });
    assert.equal(summary.skipped.length, 0, "the outbox is not skipped for want of a checkpoint");
    assert.equal(summary.outboxes, 1, "it is swept");
    assert.equal(summary.pruned, 6, "and its receipts are pruned against that checkpoint");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

await test("an outbox whose checkpoint cannot be found is still skipped", async () => {
  const { base, stateRoot, checkpointRoot } = scratch();
  try {
    // Without the recorded key there is no way to tell which checkpoint
    // governs the outbox, and a watermark from another collector must never
    // authorize the deletion of these receipts.
    const root = writeOutbox(stateRoot, "producer-unknown-key", { sent: 6, daysAgo: 400 });
    await recordCollectorSentryIdentity(root, { producerId: "minimax-code" });
    writeCheckpoint(checkpointRoot, "minimax-runtime");
    const summary = await pruneCollectorSentryOutboxes({ stateRoot, checkpointRoot, log: () => {} });
    assert.equal(summary.skipped.length, 1, "the outbox is skipped");
    assert.equal(summary.skipped[0].reason, "no-checkpoint");
    assert.equal(countEvents(root), 6, "and its receipts are left alone");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

await test("a collector that writes after the prune keeps its outbox from being reclaimed", async () => {
  const { base, stateRoot, checkpointRoot } = scratch();
  try {
    // The window Jet named: the sweep has counted the outbox empty, and a
    // collector writes into it at that moment.  The reclaim takes the outbox's
    // write lock, which is the lock the collector's own writes take, so the
    // collector's row cannot land in a directory that is being removed.
    const root = writeOutbox(stateRoot, "producer-writing", { daysAgo: 400 });
    await recordCollectorSentryIdentity(root, { producerId: "claude-code" });
    writeCheckpoint(checkpointRoot, "claude-code");
    ageOutbox(root, 30);
    const writer = new DatabaseSync(join(root, "outbox.sqlite"));
    let armed = false;
    const summary = await pruneCollectorSentryOutboxes({
      stateRoot,
      checkpointRoot,
      log: (line) => {
        if (!armed && line.startsWith("pruned")) {
          armed = true;
          writer.exec("BEGIN IMMEDIATE");
          writer.prepare("INSERT INTO events (id,payload,state,sent_at) VALUES (?,?,?,?)").run(
            "arriving-row",
            JSON.stringify({ ts: new Date().toISOString() }),
            "sent",
            Date.now(),
          );
        }
      },
    });
    assert.equal(summary.reclaimed.length, 0, "an outbox a collector is writing into is not reclaimed");
    assert.equal(existsSync(root), true, "and its directory is left in place");
    try { writer.exec("COMMIT"); } catch { /* the directory is gone: the row went with it */ }
    assert.equal(countEvents(root), 1, "with the row the collector added still in it");
    writer.close();
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

await test("an identity recorded without a checkpoint key keeps the one already recorded", async () => {
  // The pass that sends events does not know the checkpoint key, while the pass
  // that finds nothing to send does.  The key that was already recorded is what
  // tells a maintenance job which checkpoint governs the outbox, so the event
  // path must not reset it.
  const { base, stateRoot } = scratch();
  try {
    const root = writeOutbox(stateRoot, "producer-keyed", { daysAgo: 400 });
    await recordCollectorSentryIdentity(root, { producerId: "minimax-code", checkpointKey: "minimax-runtime" });
    await recordCollectorSentryIdentity(root, { producerId: "minimax-code" });
    const identity = await readCollectorSentryIdentity(root);
    assert.equal(identity.checkpointKey, "minimax-runtime", "the recorded key survives a pass that does not carry one");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

await test("a checkpoint file is checked against its schema before its fields are read", async () => {
  // The checkpoint file is untrusted input, and the watermark it holds decides
  // which receipts may be removed, so a file that is not the shape of a
  // checkpoint proves nothing.
  const { base, checkpointRoot } = scratch();
  try {
    writeFileSync(
      join(checkpointRoot, "claude-code.json"),
      JSON.stringify({ version: 1, producerId: "claude-code", successfulThrough: 1767225600000 }),
    );
    assert.equal(await readCollectorCheckpoint("claude-code", checkpointRoot), null, "a watermark that is not a date proves nothing");
    writeFileSync(
      join(checkpointRoot, "claude-code.json"),
      JSON.stringify({ version: 1, producerId: "claude-code", successfulThrough: new Date().toISOString() }),
    );
    assert.ok(await readCollectorCheckpoint("claude-code", checkpointRoot), "a checkpoint of the right shape is a watermark");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

await test("the reclaim waits for a collector's write instead of failing", async () => {
  // The reclaim takes the same write lock the collector's own writes take, so
  // a collector that is writing at that moment holds the lock for longer than
  // the reclaim's first attempt waits.  The reclaim waits for it rather than
  // failing the outbox for a lock that lasts a moment.
  const { base, stateRoot } = scratch();
  try {
    const root = writeOutbox(stateRoot, "producer-locked", { daysAgo: 400 });
    const writer = new DatabaseSync(join(root, "outbox.sqlite"));
    writer.exec("PRAGMA busy_timeout=1000;");
    writer.exec("BEGIN IMMEDIATE");
    writer.prepare("INSERT INTO events (id,payload,state,sent_at) VALUES (?,?,?,?)").run(
      "held-row",
      JSON.stringify({ ts: new Date().toISOString() }),
      "sent",
      Date.now(),
    );
    // The write holds the lock for longer than the reclaim's busy timeout, so
    // the reclaim has to try again to get it.
    const release = setTimeout(() => {
      try { writer.exec("COMMIT"); } catch { /* the reclaim took the lock first */ }
    }, 1400);
    const result = await reclaimEmptyCollectorSentryOutbox(root);
    clearTimeout(release);
    assert.equal(result.reclaimed, false, "an outbox that holds a receipt is not reclaimed");
    assert.equal(result.receipts, 1, "and the collector's row is counted once the lock is held");
    try { writer.exec("ROLLBACK"); } catch { /* the write was committed */ }
    writer.close();
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

await test("a receipt written into an outbox that was reclaimed is written again", async () => {
  // The window the review named: a collector has already opened the outbox
  // when the reclaim removes it, so the collector's write fails, because the
  // database's write-ahead log went with the directory.  The receipt is
  // written again into a new outbox, so the collector keeps the receipt it
  // was told it had stored.
  const { base, stateRoot } = scratch();
  try {
    const root = writeOutbox(stateRoot, "producer-reclaimed", { sent: 0 });
    let reclaimed = null;
    await writeCollectorSentryReceipts(root, [{ eventId: "held-row" }], {
      onOpen: async () => {
        // The reclaim runs between the open and the write, once.
        if (reclaimed) return;
        reclaimed = await reclaimEmptyCollectorSentryOutbox(root);
      },
    });
    assert.equal(reclaimed?.reclaimed, true, "the empty outbox was reclaimed under the waiting writer");
    assert.equal(countEvents(root), 1, "the receipt is in the outbox at the path again");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

console.log(`${passes} passed, ${failures} failed`);
if (failures) process.exit(1);
