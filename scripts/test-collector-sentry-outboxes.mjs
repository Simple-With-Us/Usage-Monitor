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

console.log(`${passes} passed, ${failures} failed`);
if (failures) process.exit(1);
