#!/usr/bin/env node
/**
 * Plan the cross-host cleanup of the ledger's duplicated Claude Code rows.
 *
 * Two collector instances can each hold a copy of the same Claude Code
 * transcript, and each posts the same call, so the ledger stores one call
 * twice.  The two copies differ only in which instance stored them, so the
 * session id, the message id, the label, the model, the quantity and the
 * occurrence are the same on both, and the ledger's token and cost totals
 * count the call twice.
 *
 * This finds those groups and writes a proof manifest: it names, for every
 * row that is a copy, the row that is the keeper.  It mutates nothing.  The
 * manifest is the input to `cleanup-claude-duplicate-lines.mjs`, which builds
 * the reviewed plan, and the apply path verifies a full backup before it
 * deletes anything.
 *
 * The keeper is the NEWEST row of a group.  That is the row the collector
 * will post again: the current scheme re-posts its overlap window under one
 * event id per call, so the newest row is the one a future post dedupes
 * against, and the older rows are the ones the collector will never post
 * again.  Keeping an older row instead would let the duplicate come back on
 * the next pass.
 *
 * The keeper is the newest row of the WHOLE group, not the newest row the
 * window happens to hold.  A group whose newest row was written after the
 * window ends still has that row as its keeper, because that is the row the
 * collector will post against; choosing an older row instead would leave the
 * group's newest row standing beside it, and the pair would survive every
 * later run.
 *
 * The window bounds what the plan may touch.  `--since` and `--until` are
 * both required: a plan over the whole ledger would hold every row in memory
 * at once, and the ledger grows.  Only the rows the window holds are
 * candidates; the keeper is chosen from the whole group, and the rows are
 * streamed out of the database one at a time.
 *
 * A group is only cleaned when the copies really are copies.  The rows must
 * agree on the label, the model, the quantity and the occurrence, and they
 * must differ in the host dimension, which is what names the instance that
 * stored a row.  Two rows that disagree on the project are two different
 * calls that happen to share a session and a message id, and they are left
 * alone.
 *
 * Only rows of the shape the cleanup library approves are considered.  That
 * shape is defined once, in the library, and the query below uses the same
 * definition: a plan that nominated a keeper the library would refuse would
 * count rows as removable that the apply path then refuses, and the cleanup
 * would delete nothing while the plan claimed it would.
 *
 * Usage:
 *   node scripts/plan-claude-cross-host-duplicate-cleanup.mjs --manifest-dir DIR
 *     --since ISO --until ISO [--dry-run]
 */
import { createHash } from "node:crypto";
import { closeSync, openSync, writeSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import {
  HOST_KEYS,
  PROJECT_KEYS,
  storedRowPredicateSql,
} from "./lib/claude-duplicate-stored-plan.mjs";
import { parseSqliteDatabasePath } from "./lib/sqlite-database-url.mjs";

/** The cleanup CLI reads at most this many manifests, one per label. */
const MAX_MANIFESTS = 8;

/** The columns the plan compares, named the way the cleanup library names them. */
const ROW_COLUMNS = `
    "id" AS id,
    "idempotencyKey" AS idempotencyKey,
    "label" AS label,
    "keyRef" AS keyRef,
    "quantity" AS quantity,
    "occurredAt" AS occurredAt,
    "createdAt" AS createdAt,
    "projectId" AS projectId,
    "environment" AS environment,
    json_extract("metadata", '$."session.id"') AS sessionId,
    json_extract("metadata", '$."call.id"') AS callId,
    json_extract("metadata", '$."host.name"') AS hostName,
    json_extract("metadata", '$._producerInstanceId') AS instanceId,
    json_extract("metadata", '$.collector') AS collector,
    json_extract("metadata", '$.model') AS model,
    json_extract("metadata", '$.project') AS project,
    json_extract("metadata", '$."project.name"') AS projectName,
    json_extract("metadata", '$.projectName') AS projectNameAlias`;

/**
 * The rows the plan considers, each with the keeper of its group.
 *
 * `eligible` is every row of the shape the cleanup library approves, and the
 * keeper of a group is the group's newest row whichever side of the window it
 * was written on.  The window is applied last, to the candidate side only.
 */
const ELIGIBLE_QUERY = `
  SELECT${ROW_COLUMNS}
  FROM "ExternalUsageEvent"
  WHERE ${storedRowPredicateSql()}
    AND json_extract("metadata", '$."session.id"') IS NOT NULL
    AND json_extract("metadata", '$."call.id"') IS NOT NULL
`;

/**
 * The keeper of every group, as a table the plan can join against.
 *
 * The keepers live in a temporary table with an index on the group, because a
 * join against a query with a window function in it has nothing to look the
 * group up by: SQLite scans the whole set once per row, which on a ledger of
 * this size does not finish.  The temporary table is SQLite's own temp store,
 * so it never touches the ledger's file.
 */
export const KEEPERS_TABLE = `
  CREATE TEMP TABLE "planKeepers" (
    "sessionId" TEXT, "callId" TEXT, "label" TEXT, "idempotencyKey" TEXT,
    "occurredAt" TEXT, "createdAt" TEXT, "keyRef" TEXT, "quantity" REAL,
    "model" TEXT, "hostName" TEXT, "instanceId" TEXT, "project" TEXT,
    "projectName" TEXT, "projectNameAlias" TEXT, "projectId" TEXT,
    "environment" TEXT, "collector" TEXT
  )
`;

const KEEPERS_INSERT = `
  INSERT INTO "planKeepers"
  SELECT "sessionId", "callId", "label", "idempotencyKey", "occurredAt", "createdAt",
    "keyRef", "quantity", "model", "hostName", "instanceId", "project", "projectName",
    "projectNameAlias", "projectId", "environment", "collector"
  FROM (
    SELECT eligible.*,
      ROW_NUMBER() OVER (
        PARTITION BY "sessionId", "callId", "label"
        ORDER BY "createdAt" DESC, "idempotencyKey" DESC
      ) AS "keeperRank"
    FROM (${ELIGIBLE_QUERY}) eligible
  ) ranked
  WHERE "keeperRank" = 1
`;

export const KEEPERS_INDEX = `
  CREATE INDEX "planKeepersGroup" ON "planKeepers" ("sessionId", "callId", "label")
`;

/**
 * The rows the window holds, as a table the plan reads the labels from and
 * joins the keepers against.
 *
 * The window's rows live in a temporary table for the same reason the keepers
 * do: the plan joins two sets by the call they belong to, and a set that only
 * exists as a query has nothing to look a group up by.  The window's rows are
 * also the only rows the plan may touch, so the labels the manifests are
 * opened for are read from here.  A label no row of the window carries is not
 * a label this plan has anything to say about: a manifest for it would be an
 * empty file, and a plan bounded to a window must not fail because the ledger
 * holds labels the window does not.
 */
export const WINDOW_TABLE = `
  CREATE TEMP TABLE "planWindow" (
    "id" TEXT, "idempotencyKey" TEXT, "label" TEXT, "keyRef" TEXT, "quantity" REAL,
    "occurredAt" TEXT, "createdAt" TEXT, "projectId" TEXT, "environment" TEXT,
    "sessionId" TEXT, "callId" TEXT, "hostName" TEXT, "instanceId" TEXT,
    "collector" TEXT, "model" TEXT, "project" TEXT, "projectName" TEXT,
    "projectNameAlias" TEXT
  )
`;

const WINDOW_INSERT = `
  INSERT INTO "planWindow"
  SELECT${ROW_COLUMNS}
  FROM "ExternalUsageEvent"
  WHERE ${storedRowPredicateSql()}
    AND json_extract("metadata", '$."session.id"') IS NOT NULL
    AND json_extract("metadata", '$."call.id"') IS NOT NULL
    AND "createdAt" >= ? AND "createdAt" < ?
`;

export const WINDOW_INDEX = `
  CREATE INDEX "planWindowGroup" ON "planWindow" ("sessionId", "callId", "label")
`;

export const GROUP_QUERY = `
SELECT
  e."id" AS id,
  e."idempotencyKey" AS idempotencyKey,
  e."label" AS label,
  e."keyRef" AS keyRef,
  e."quantity" AS quantity,
  e."occurredAt" AS occurredAt,
  e."createdAt" AS createdAt,
  e."projectId" AS projectId,
  e."environment" AS environment,
  e."sessionId" AS sessionId,
  e."callId" AS callId,
  e."hostName" AS hostName,
  e."instanceId" AS instanceId,
  e."collector" AS collector,
  e."model" AS model,
  e."project" AS project,
  e."projectName" AS projectName,
  e."projectNameAlias" AS projectNameAlias,
  k."idempotencyKey" AS "keeperIdempotencyKey",
  k."occurredAt" AS "keeperOccurredAt",
  k."keyRef" AS "keeperKeyRef",
  k."quantity" AS "keeperQuantity",
  k."model" AS "keeperModel",
  k."hostName" AS "keeperHostName",
  k."instanceId" AS "keeperInstanceId",
  k."project" AS "keeperProject",
  k."projectName" AS "keeperProjectName",
  k."projectNameAlias" AS "keeperProjectNameAlias",
  k."projectId" AS "keeperProjectId",
  k."environment" AS "keeperEnvironment"
FROM "planWindow" e
CROSS JOIN "planKeepers" k
  ON k."sessionId" = e."sessionId"
 AND k."callId" = e."callId"
 AND k."label" IS e."label"
ORDER BY e."createdAt", e."idempotencyKey"
`;

/** The labels the window holds, so the manifests can be opened before the rows. */
export const LABEL_QUERY = `
SELECT DISTINCT "label" AS label FROM "planWindow" WHERE "label" IS NOT NULL
`;

/** The host and project metadata of one row, as the plan compares them. */
export function groupMetadata(row) {
  return {
    "host.name": row.hostName ?? undefined,
    _producerInstanceId: row.instanceId ?? undefined,
    project: row.project ?? undefined,
    "project.name": row.projectName ?? undefined,
    projectName: row.projectNameAlias ?? undefined,
  };
}

/**
 * Whether a candidate row is another copy of the keeper's call.
 *
 * The call must be the same one: the same label, the same model, the same
 * quantity and the same occurrence.  The host dimension must differ, because
 * that is what makes the two rows two copies rather than one row, and the
 * project must agree, because two calls that share a session and a message id
 * but not a project are two different calls.
 */
export function isCopyOfKeeper(candidate, keeper) {
  if (candidate.label !== keeper.label) return false;
  if (candidate.keyRef !== keeper.keyRef || candidate.model !== keeper.model) return false;
  if (candidate.quantity !== keeper.quantity) return false;
  if (new Date(candidate.occurredAt).getTime() !== new Date(keeper.occurredAt).getTime()) return false;
  if (candidate.collector !== "transcript") return false;
  // The library requires the pair to agree on the stored project and the
  // environment as well, so the plan checks them here rather than counting a
  // pair the apply path would refuse.
  if (candidate.projectId !== keeper.projectId) return false;
  if (candidate.environment !== keeper.environment) return false;
  const candidateHost = groupMetadata(candidate);
  const keeperHost = groupMetadata(keeper);
  if (!HOST_KEYS.some((key) => candidateHost[key] !== keeperHost[key])) return false;
  if (!PROJECT_KEYS.every((key) => candidateHost[key] === keeperHost[key])) return false;
  return true;
}

/** A digest of the row's own content, so a proof names the row it examined. */
export function rowProof(row) {
  return createHash("sha256")
    .update(
      JSON.stringify([
        row.idempotencyKey,
        row.label,
        row.keyRef,
        row.quantity,
        new Date(row.occurredAt).toISOString(),
        row.model,
        row.hostName ?? null,
        row.instanceId ?? null,
      ]),
    )
    .digest("hex");
}

/**
 * The candidates of every group, and the keeper of each.
 *
 * The keeper is the newest row of the group, with the idempotency key as the
 * tie-breaker, so the plan is the same on every run.  A row that is not a
 * copy of the keeper is reported and left in place.
 */
export function planGroups(groups) {
  const candidates = [];
  const skipped = { notACopy: 0, singleRow: 0, keeperMissing: 0 };
  const keepers = new Map();
  for (const rows of groups.values()) {
    if (rows.length < 2) { skipped.singleRow += 1; continue; }
    const ordered = [...rows].sort((left, right) =>
      new Date(left.createdAt).getTime() - new Date(right.createdAt).getTime() ||
      left.idempotencyKey.localeCompare(right.idempotencyKey));
    const keeper = ordered[ordered.length - 1];
    keepers.set(keeper.idempotencyKey, keeper);
    for (const candidate of ordered.slice(0, -1)) {
      if (!isCopyOfKeeper(candidate, keeper)) { skipped.notACopy += 1; continue; }
      candidates.push({ candidate, keeper });
    }
  }
  return { candidates, skipped, keepers };
}

/** Group the rows the query returned, by the call they belong to. */
export function groupRows(rows) {
  const groups = new Map();
  for (const row of rows) {
    const key = `${row.sessionId}\x00${row.callId}\x00${row.label}`;
    const bucket = groups.get(key);
    if (bucket) bucket.push(row);
    else groups.set(key, [row]);
  }
  return groups;
}

/**
 * Open the ledger read-only and prepare the keepers and the window's rows.
 *
 * Both sets live in SQLite's temporary store, which is a database of its own,
 * so a connection that may not write the ledger can still hold them.  The
 * keepers are every group's newest row, whichever side of the window it was
 * written on; the window's rows are the only rows the plan may touch.
 */
function openLedger(databasePath, { since, until }) {
  const db = new DatabaseSync(databasePath, { readOnly: true, timeout: 60_000 });
  try {
    db.exec(KEEPERS_TABLE);
    db.exec(KEEPERS_INSERT);
    db.exec(KEEPERS_INDEX);
    db.exec(WINDOW_TABLE);
    db.prepare(WINDOW_INSERT).run(new Date(since).toISOString(), new Date(until).toISOString());
    db.exec(WINDOW_INDEX);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

/** The manifest a label's proofs are written into. */
function manifestHeader(label) {
  return `{"version":1,"mode":"proof-only-no-database-mutation","label":${JSON.stringify(label)},"candidates":[`;
}

/** The file name a label's manifest is written to. */
export function manifestPath(manifestDir, label) {
  return join(manifestDir, `cross-host-${label.replace(/[^a-zA-Z0-9._-]/g, "_")}.json`);
}

async function main() {
  const args = process.argv.slice(2);
  const value = (name) => {
    const index = args.indexOf(name);
    return index >= 0 ? args[index + 1] : undefined;
  };
  const manifestDir = value("--manifest-dir");
  const since = value("--since");
  const until = value("--until");
  const dryRun = args.includes("--dry-run");
  if (!manifestDir) throw new Error("Explicit --manifest-dir required");
  // A plan over the whole ledger would hold every row in memory at once, and
  // the ledger grows, so the window is required rather than optional.
  if (!since || !until) throw new Error("Both --since and --until are required");
  if (Number.isNaN(new Date(since).getTime())) throw new Error("Invalid --since");
  if (Number.isNaN(new Date(until).getTime())) throw new Error("Invalid --until");
  if (new Date(since).getTime() >= new Date(until).getTime()) throw new Error("--since must be before --until");
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error("DATABASE_URL is required");
  const databasePath = parseSqliteDatabasePath(databaseUrl);

  const db = openLedger(databasePath, { since, until });
  const labels = db
    .prepare(LABEL_QUERY)
    .all()
    .map((row) => row.label);
  if (labels.length > MAX_MANIFESTS) {
    throw new Error(`The cleanup CLI reads at most ${MAX_MANIFESTS} manifests and this plan needs ${labels.length}`);
  }

  // One manifest per label, because the cleanup CLI reads a bounded number of
  // manifests and a manifest that holds every label would not fit the size it
  // allows.  The manifests are written as the rows stream past, so the proofs
  // of a label are never all in memory at once.
  const manifests = new Map();
  for (const label of labels) {
    const path = manifestPath(manifestDir, label);
    const hash = createHash("sha256");
    const header = manifestHeader(label);
    hash.update(header);
    // The manifest is written as the rows stream past, so the proofs of a
    // label are never all in memory at once.  The writes are synchronous
    // because a proof is a few hundred bytes and the stream is hundreds of
    // thousands of them.
    const fd = dryRun ? null : openSync(path, "wx", 0o600);
    if (fd !== null) writeSync(fd, header);
    manifests.set(label, { label, path, hash, fd, count: 0, bytes: Buffer.byteLength(header) });
  }

  const totals = {};
  const skipped = { notACopy: 0, keepers: 0 };
  let candidates = 0;
  let groups = 0;
  const seenGroups = new Set();
  const rows = db
    .prepare(GROUP_QUERY)
    .iterate();
  try {
    for (const row of rows) {
      const groupKey = `${row.sessionId}\x00${row.callId}\x00${row.label}`;
      if (!seenGroups.has(groupKey)) { seenGroups.add(groupKey); groups += 1; }
      const keeper = {
        idempotencyKey: row.keeperIdempotencyKey,
        label: row.label,
        keyRef: row.keeperKeyRef,
        model: row.keeperModel,
        quantity: row.keeperQuantity,
        occurredAt: row.keeperOccurredAt,
        collector: row.collector,
        hostName: row.keeperHostName,
        instanceId: row.keeperInstanceId,
        project: row.keeperProject,
        projectName: row.keeperProjectName,
        projectNameAlias: row.keeperProjectNameAlias,
        projectId: row.keeperProjectId,
        environment: row.keeperEnvironment,
      };
      if (row.idempotencyKey === keeper.idempotencyKey) { skipped.keepers += 1; continue; }
      if (!isCopyOfKeeper(row, keeper)) { skipped.notACopy += 1; continue; }
      const label = row.label;
      const manifest = manifests.get(label);
      if (!manifest) throw new Error(`The plan produced a label the manifest set does not hold: ${label}`);
      const proof = {
        idempotencyKey: row.idempotencyKey,
        keeperIdempotencyKey: keeper.idempotencyKey,
        label,
        model: row.model,
        quantity: row.quantity,
        occurredAt: new Date(row.occurredAt).toISOString(),
        keeperOccurredAt: new Date(keeper.occurredAt).toISOString(),
        crossHost: true,
        sourceProofHash: rowProof(row),
        keeperSourceProofHash: rowProof(keeper),
      };
      const serialized = JSON.stringify(proof);
      const chunk = manifest.count ? `,${serialized}` : serialized;
      manifest.hash.update(chunk);
      if (manifest.fd !== null) writeSync(manifest.fd, chunk);
      manifest.count += 1;
      manifest.bytes += Buffer.byteLength(chunk);
      candidates += 1;
      totals[label] = (totals[label] ?? 0) + Number(row.quantity ?? 0);
    }
  } finally {
    rows.return?.();
    db.close();
  }

  const summary = [];
  for (const manifest of manifests.values()) {
    const tail = "]}";
    manifest.hash.update(tail);
    if (manifest.fd !== null) {
      writeSync(manifest.fd, tail);
      closeSync(manifest.fd);
    }
    summary.push({
      label: manifest.label,
      path: manifest.path,
      count: manifest.count,
      sha256: manifest.hash.digest("hex"),
      bytes: manifest.bytes + Buffer.byteLength(tail),
    });
  }

  console.log(JSON.stringify({
    mode: dryRun ? "dry-run" : "plan",
    groups,
    candidates,
    keepers: skipped.keepers,
    skipped,
    totals,
    manifests: summary,
  }));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    const errorName = /^[A-Za-z][A-Za-z0-9]{0,63}$/.test(error?.name ?? "") ? error.name : "Error";
    console.error(JSON.stringify({ phase: "cross-host-cleanup-plan", errorName, message: error?.message }));
    process.exitCode = 1;
  });
}
