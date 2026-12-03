import { createHash } from "node:crypto";

function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (value instanceof Date) return value.toISOString();
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stable(value[key])]));
}
export const fingerprint = (row) => createHash("sha256").update(JSON.stringify(stable(row ?? null))).digest("hex");
export function createStoredPlanDigest() {
  const hash = createHash("sha256").update("[");
  let first = true;
  return { add({ proof, rowFingerprint, keeperFingerprint }) {
    if (!first) hash.update(",");
    first = false; hash.update(JSON.stringify(stable({ proof, rowFingerprint, keeperFingerprint })));
  }, finish() { return hash.update("]").digest("hex"); } };
}
export const storedPlanDigest = (approved) => { const hash = createStoredPlanDigest(); approved.forEach((entry) => hash.add(entry)); return hash.finish(); };

function mergeHostProofs(proofs) {
  const groups = new Map(), requiredKeepers = new Set();
  for (const proof of proofs) {
    requiredKeepers.add(proof.keeperIdempotencyKey);
    const entries = groups.get(proof.idempotencyKey) ?? [];
    entries.push(proof); groups.set(proof.idempotencyKey, entries);
  }
  const normalized = [], skipped = { proofConflicts: 0, keeperDependencies: 0 };
  for (const [key, entries] of groups) {
    if (requiredKeepers.has(key)) { skipped.keeperDependencies++; continue; }
    const semantic = ({ sourceProofHash, keeperSourceProofHash, ...proof }) => proof;
    if (new Set(entries.map((proof) => fingerprint(semantic(proof)))).size !== 1) { skipped.proofConflicts++; continue; }
    normalized.push({ ...entries[0], sourceEvidence: entries.map(({ sourceProofHash, keeperSourceProofHash }) => ({ sourceProofHash, keeperSourceProofHash })) });
  }
  return { normalized, skipped };
}

/**
 * The metadata keys that name which collector instance stored a row.
 *
 * The host dimension is what separates two copies of one call stored by two
 * different collector instances, so a pair of rows that differ here is a
 * cross-host pair and a pair that agrees here is not.
 */
export const HOST_KEYS = ["host.name", "_producerInstanceId"];

/** The metadata keys that name which project a row belongs to. */
export const PROJECT_KEYS = ["project", "project.name", "projectName"];

/**
 * The shape a stored Claude Code token row must have for the cleanup to touch
 * it.
 *
 * These are the conditions that do not depend on which pair is being checked:
 * the row has to be a transcript row of the Claude Code collector, priced as an
 * estimate, with none of the fields a poll, a verification or a tiered price
 * would have filled in.  They live here, in one place, because the plan that
 * finds the rows and the library that approves them have to agree on them: a
 * plan that nominated a keeper the library would refuse would count rows as
 * removable that the apply path then refuses, one by one, and the cleanup
 * would delete nothing while the plan claimed it would.
 */
export const STORED_ROW_SHAPE = {
  columns: {
    sourceApp: "claude-code",
    provider: "anthropic",
    service: "claude-code",
    metricType: "usage",
    unit: "token",
    billingMode: "estimated",
    confidence: "estimated",
  },
  nullColumns: [
    "costUsd",
    "requests",
    "credits",
    "limit",
    "providerRequestId",
    "verifiedCostUsd",
    "verifiedAt",
    "verificationStatus",
    "verifiedSource",
    "windowStart",
    "windowEnd",
    "limitWindow",
    "tier",
  ],
  collector: "transcript",
};

/**
 * The SQL that selects the rows of this shape.
 *
 * The plan's query uses it so that the rows it considers are exactly the rows
 * the library will approve, and the model's key must be the row's own model,
 * which is what the library checks against the pair's model.
 */
export function storedRowPredicateSql() {
  const parts = Object.entries(STORED_ROW_SHAPE.columns).map(
    ([column, value]) => `"${column}" = '${value}'`,
  );
  for (const column of STORED_ROW_SHAPE.nullColumns) parts.push(`"${column}" IS NULL`);
  parts.push(`json_extract("metadata", '$.collector') = '${STORED_ROW_SHAPE.collector}'`);
  parts.push(`json_extract("metadata", '$.model') IS NOT NULL`);
  parts.push(`"keyRef" = json_extract("metadata", '$.model')`);
  return parts.join(" AND ");
}

/** Whether a stored row has the shape the cleanup is allowed to touch. */
export function isStoredRowEligible(row) {
  if (!row) return false;
  for (const [column, value] of Object.entries(STORED_ROW_SHAPE.columns)) {
    if (row[column] !== value) return false;
  }
  for (const column of STORED_ROW_SHAPE.nullColumns) {
    if (row[column] != null) return false;
  }
  if (row.metadata?.collector !== STORED_ROW_SHAPE.collector) return false;
  if (typeof row.metadata?.model !== "string" || !row.metadata.model) return false;
  if (row.keyRef !== row.metadata.model) return false;
  return true;
}

/**
 * Whether a candidate and its keeper are the same call stored by two
 * collector instances.
 *
 * A within-transcript pair is two copies of one call stored by one instance, so
 * every key must agree.  A cross-host pair is the same call stored by two
 * instances, so the host keys must differ and the project keys must agree: a
 * pair that disagreed on the project would be two different calls that happen
 * to share a session and a message id.
 */
export function sameGroupKeys(row, keeper, proof = {}) {
  if (!row || !keeper) return false;
  const agree = (keys) => keys.every((key) => row.metadata?.[key] === keeper.metadata?.[key]);
  const differ = (keys) => keys.some((key) => row.metadata?.[key] !== keeper.metadata?.[key]);
  if (proof.crossHost) return differ(HOST_KEYS) && agree(PROJECT_KEYS);
  return agree([...HOST_KEYS, ...PROJECT_KEYS]);
}

function matches(row, proof, keeper = false) {
  return isStoredRowEligible(row) &&
    row.label === proof.label && row.quantity === proof.quantity &&
    row.keyRef === proof.model && row.metadata?.model === proof.model &&
    new Date(row.occurredAt).toISOString() === (keeper ? proof.keeperOccurredAt : proof.occurredAt);
}

export async function buildStoredClaudeDuplicatePlan(client, proofs, { onProgress = async () => {} } = {}) {
  const merged = mergeHostProofs(proofs);
  proofs = merged.normalized;
  const approved = [], skipped = { absent: 0, keeperAbsent: 0, mismatch: 0, compactedOrPreviouslyPruned: 0, ...merged.skipped };
  const historicalTombstoneQuantities = {};
  await onProgress({ phase: "proofs-normalized", normalizedProofs: proofs.length, matchedCandidates: 0 });
  const seen = new Set();
  for (let offset = 0; offset < proofs.length; offset += 200) {
    const batch = proofs.slice(offset, offset + 200);
    const keys = [...new Set(batch.flatMap((proof) => [proof.idempotencyKey, proof.keeperIdempotencyKey]))];
    const rows = await client.externalUsageEvent.findMany({ where: { idempotencyKey: { in: keys } } });
    const byKey = new Map(rows.map((row) => [row.idempotencyKey, row]));
    const missingKeys = batch.filter((proof) => !byKey.has(proof.idempotencyKey)).map((proof) => proof.idempotencyKey);
    const tombstones = missingKeys.length ? await client.externalUsageEventTombstone.findMany({ where: { idempotencyKey: { in: missingKeys } }, select: { idempotencyKey: true, occurredAt: true } }) : [];
    const pruned = new Map(tombstones.map((row) => [row.idempotencyKey, row]));
    for (const proof of batch) {
      if (seen.has(proof.idempotencyKey)) throw new Error("Duplicate candidate identity in proof manifest");
      seen.add(proof.idempotencyKey);
      if (proof.idempotencyKey === proof.keeperIdempotencyKey) throw new Error("Candidate is its own keeper");
      const row = byKey.get(proof.idempotencyKey), keeper = byKey.get(proof.keeperIdempotencyKey);
      if (!row) {
        skipped.absent++;
        const tombstone = pruned.get(proof.idempotencyKey);
        if (tombstone && new Date(tombstone.occurredAt).toISOString() === proof.occurredAt) {
          skipped.compactedOrPreviouslyPruned++;
          historicalTombstoneQuantities[proof.label] = (historicalTombstoneQuantities[proof.label] ?? 0) + proof.quantity;
        }
        continue;
      }
      if (!keeper) { skipped.keeperAbsent++; continue; }
      if (!matches(row, proof) || !matches(keeper, proof, true) ||
        row.projectId !== keeper.projectId || row.environment !== keeper.environment ||
        !sameGroupKeys(row, keeper, proof)) { skipped.mismatch++; continue; }
      approved.push({ proof, row, keeper, rowFingerprint: fingerprint(row), keeperFingerprint: fingerprint(keeper) });
    }
    if ((offset + 200) % 1000 === 0 || offset + 200 >= proofs.length) {
      await onProgress({ phase: "matching-proofs", processedProofs: Math.min(offset + 200, proofs.length), normalizedProofs: proofs.length, matchedCandidates: approved.length, skipped: { ...skipped } });
    }
  }
  const deleted = new Set(approved.map(({ row }) => row.idempotencyKey));
  if (approved.some(({ keeper }) => deleted.has(keeper.idempotencyKey))) throw new Error("Plan would delete a required keeper");
  return { approved, skipped, historicalTombstoneQuantities, digest: storedPlanDigest(approved) };
}

/** Caller must persist a protected backup and verify its digest before calling. */
export async function applyStoredClaudeDuplicatePlan(client, plan, { reviewedDigest, backupDigest, reviewedBackupDigest, onOperation = () => {} } = {}) {
  if (plan.digest !== storedPlanDigest(plan.approved) || plan.digest !== reviewedDigest ||
    !/^[a-f0-9]{64}$/.test(backupDigest ?? "") || backupDigest !== reviewedBackupDigest) throw new Error("Reviewed plan and verified backup digest required");
  if (plan.approved.some((entry) => fingerprint(entry.row) !== entry.rowFingerprint || fingerprint(entry.keeper) !== entry.keeperFingerprint)) {
    throw new Error("Stored backup row differs from its reviewed fingerprint");
  }
  let deleted = 0;
  for (let offset = 0; offset < plan.approved.length; offset += 100) {
    const batch = plan.approved.slice(offset, offset + 100);
    await client.$transaction(async (tx) => {
      onOperation("writer-lock");
      await tx.$executeRaw`UPDATE "ExternalUsageEvent" SET "quantity" = "quantity" WHERE "id" = ${batch[0].row.id}`;
      const keys = [...new Set(batch.flatMap(({ row, keeper }) => [row.idempotencyKey, keeper.idempotencyKey]))];
      onOperation("reread-rows");
      const current = await tx.externalUsageEvent.findMany({ where: { idempotencyKey: { in: keys } } });
      const byKey = new Map(current.map((row) => [row.idempotencyKey, row]));
      for (const entry of batch) {
        if (fingerprint(byKey.get(entry.row.idempotencyKey)) !== entry.rowFingerprint ||
          fingerprint(byKey.get(entry.keeper.idempotencyKey)) !== entry.keeperFingerprint) {
          throw new Error("Candidate or keeper changed after review; remaining cleanup aborted");
        }
      }
      onOperation("write-tombstones");
      await tx.externalUsageEventTombstone.createMany({ data: batch.map(({ row }) => ({ idempotencyKey: row.idempotencyKey, occurredAt: row.occurredAt })) });
      onOperation("delete-candidates");
      const result = await tx.externalUsageEvent.deleteMany({ where: { id: { in: batch.map(({ row }) => row.id) } } });
      if (result.count !== batch.length) throw new Error("Exact deletion count mismatch");
      onOperation("commit-shard");
    }, { timeout: 300_000 });
    deleted += batch.length;
    // SQLite has one writer, and the live application is writing too.  The
    // cleanup takes the write lock a thousand times over, so it pauses between
    // shards and lets the application have it.  Without the pause the
    // application's own writes wait behind the cleanup and time out, which
    // fails the application's scheduler tick - a cleanup that breaks the
    // service it is cleaning up is not worth the bytes it reclaims.
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return { deleted, tombstonesWritten: deleted, keepersPreserved: plan.approved.length };
}

export async function verifyAppliedStoredClaudePlan(client, plan) {
  let candidatesRemaining = 0, matchingTombstones = 0, keeperChecksFailed = 0;
  for (let offset = 0; offset < plan.approved.length; offset += 100) {
    const batch = plan.approved.slice(offset, offset + 100);
    const keys = [...new Set(batch.flatMap(({ row, keeper }) => [row.idempotencyKey, keeper.idempotencyKey]))];
    const rows = await client.externalUsageEvent.findMany({ where: { idempotencyKey: { in: keys } } });
    const byKey = new Map(rows.map((row) => [row.idempotencyKey, row]));
    const tombstones = await client.externalUsageEventTombstone.findMany({ where: { idempotencyKey: { in: batch.map(({ row }) => row.idempotencyKey) } }, select: { idempotencyKey: true, occurredAt: true } });
    const pruned = new Map(tombstones.map((row) => [row.idempotencyKey, row]));
    for (const entry of batch) {
      if (byKey.has(entry.row.idempotencyKey)) candidatesRemaining++;
      const tombstone = pruned.get(entry.row.idempotencyKey);
      if (tombstone && new Date(tombstone.occurredAt).toISOString() === new Date(entry.row.occurredAt).toISOString()) matchingTombstones++;
      if (fingerprint(byKey.get(entry.keeper.idempotencyKey)) !== entry.keeperFingerprint) keeperChecksFailed++;
    }
  }
  return { verified: candidatesRemaining === 0 && matchingTombstones === plan.approved.length && keeperChecksFailed === 0,
    candidatesRemaining, matchingTombstones, keeperChecksFailed };
}
