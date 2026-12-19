import { Prisma } from "@prisma/client";
import * as Sentry from "@sentry/nextjs";

import { prisma } from "@/lib/prisma";
import type {
  ProducerLivenessSighting,
  QuotaEventLike,
} from "@/lib/quota-windows";

export type { ProducerLivenessSighting };

/**
 * Latest raw quota event per (producer identity, series) inside the lookback
 * window.  Matches `projectQuotaWindows`'s dedupe partition without a flat
 * `take` that evicts low-cadence producers.
 * Equal observations prefer the producer settings revision, then receipt time and row ID.
 * Legacy events without a revision remain receipt ordered.
 *
 * Confirmation rows (metadata.confirmation = true, emitted by a collector
 * that re-observed a window unchanged — see buildQuotaConfirmationEvent in
 * scripts/lib/quota-event.mjs) rank in their OWN partition beside the
 * measurements, never instead of them: a confirmation is not a measurement
 * and must never become the projected window.  The newest confirmation per
 * partition is folded onto its measurement by attachQuotaConfirmations as
 * `confirmedAt`, which the read side uses for staleness only.
 */
export async function loadLatestQuotaWindowEvents(since: Date): Promise<QuotaEventLike[]> {
  if (typeof prisma.$queryRaw !== "function") {
    return loadFallback(since);
  }

  try {
    const rows = await prisma.$queryRaw<
      Array<{
        provider: string;
        service: string | null;
        sourceApp: string | null;
        label: string | null;
        credits: number | null;
        limit: number | null;
        occurredAt: Date;
        metadata: unknown;
        // The Prisma SQLite driver returns this computed integer flag as a
        // BigInt at runtime (verified by the driver fixture test), whatever
        // the declared element type says.
        isConfirmation: number | bigint;
      }>
    >(Prisma.sql`
      SELECT
        "provider",
        "service",
        "sourceApp",
        "label",
        "credits",
        "limit",
        "occurredAt",
        "metadata",
        "isConfirmation"
      FROM (
        SELECT
          "provider",
          "service",
          "sourceApp",
          "label",
          "credits",
          "limit",
          "occurredAt",
          "metadata",
          "isConfirmation",
          ROW_NUMBER() OVER (
            PARTITION BY "producerKey", "seriesKey", "isConfirmation"
            ORDER BY "occurredAt" DESC,
              "planRevision" DESC,
              "createdAt" DESC, "id" DESC
          ) AS "rn"
        FROM (
          SELECT
            "provider",
            "service",
            "sourceApp",
            "label",
            "credits",
            "limit",
            "occurredAt",
            "metadata",
            "createdAt",
            "id",
            -- A confirmation row asserts its measurement is still current;
            -- it is ranked apart so it can never evict the measurement it
            -- names.  json_extract returns 1 for a JSON true.
            CASE WHEN "rawConfirmation" = 1 THEN 1 ELSE 0 END AS "isConfirmation",
            -- Bounds-checked revision from the single extraction below: typeof
            -- mirrors json_type for JSON numbers, and NULL/text sorts as 0.
            CASE WHEN typeof("rawPlanRevision") IN ('integer', 'real')
              AND "rawPlanRevision" > 0
              AND "rawPlanRevision" < 1.7976931348623157e308
              THEN "rawPlanRevision" ELSE 0 END AS "planRevision",
            -- Partition identity, mirroring projectQuotaWindows' asString():
            -- only a non-blank string counts, surrounding whitespace is
            -- ignored, and anything else (NULL, "", "  ", a number) falls
            -- through to the next candidate.  The in-memory fallback in
            -- loadFallback computes the same key.
            COALESCE(
              CASE WHEN typeof("rawProducerId") = 'text'
                THEN TRIM("rawProducerId", char(32, 9, 10, 11, 12, 13)) END,
              ''
            ) AS "producerKey",
            COALESCE(
              NULLIF(CASE WHEN typeof("rawModelId") = 'text'
                THEN TRIM("rawModelId", char(32, 9, 10, 11, 12, 13)) END, ''),
              NULLIF(CASE WHEN typeof("rawBucketId") = 'text'
                THEN TRIM("rawBucketId", char(32, 9, 10, 11, 12, 13)) END, ''),
              "provider" || ':' || COALESCE("label", '')
            ) AS "seriesKey"
          FROM (
            SELECT
              "provider",
              "service",
              "sourceApp",
              "label",
              "credits",
              "limit",
              "occurredAt",
              "metadata",
              "createdAt",
              "id",
              -- One metadata JSON parse per extracted key, all in this one
              -- level; the levels above only read these columns.
              json_extract("metadata", '$.planUserUpdatedAt') AS "rawPlanRevision",
              json_extract("metadata", '$._producerInstanceId') AS "rawProducerId",
              json_extract("metadata", '$.modelId') AS "rawModelId",
              json_extract("metadata", '$.bucketId') AS "rawBucketId",
              json_extract("metadata", '$.confirmation') AS "rawConfirmation"
            FROM "ExternalUsageEvent"
            WHERE "metricType" = 'quota'
              AND "occurredAt" >= ${since}
          ) AS "withRawKeys"
        ) AS "withRevision"
      ) AS "ranked"
      WHERE "rn" = 1
    `);
    if (!Array.isArray(rows)) return [];
    const measurements: QuotaEventLike[] = [];
    const confirmations: QuotaEventLike[] = [];
    for (const row of rows) {
      const { isConfirmation, ...event } = row;
      // The driver hands the CASE flag back as a BigInt, and a BigInt one
      // is not `=== 1`: a strict number check classifies every ranked
      // confirmation as a measurement, so the confirmation set comes back
      // empty AND the confirmation rows leak into the measurement set.
      // Compare numerically so exactly the integer one counts in either
      // runtime form; every other value stays a measurement.
      if (Number(isConfirmation) === 1) confirmations.push(event);
      else measurements.push(event);
    }
    return attachQuotaConfirmations(measurements, confirmations);
  } catch (err) {
    console.error(
      "[quota-events-loader] window query failed; falling back to bounded findMany",
      err,
    );
    try {
      Sentry.captureException(err);
    } catch {
      /* Sentry not initialized in this env; never let observability break the fallback */
    }
    return loadFallback(since);
  }
}

/**
 * The whitespace `asString` trims: space, tab, LF, VT, FF, CR.  The window
 * query trims the same set with `TRIM(x, char(32, 9, 10, 11, 12, 13))`.
 */
const SERIES_WHITESPACE = /^[ \t\n\v\f\r]+|[ \t\n\v\f\r]+$/g;

/** Rows per page when the degraded path walks the window. */
const FALLBACK_PAGE_SIZE = 500;

/** `asString` as the window query computes it: a non-blank trimmed string, else null. */
function seriesText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const text = value.replace(SERIES_WHITESPACE, "");
  return text === "" ? null : text;
}

/** Parsed metadata record for a stored row, whether the driver hands back
 *  the SQLite JSON column as TEXT or as an already-parsed object. */
function metaRecord(metadata: unknown): Record<string, unknown> {
  if (typeof metadata === "string") {
    try {
      const parsed: unknown = JSON.parse(metadata);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // Unparseable metadata carries no confirmation; treat as empty.
    }
    return {};
  }
  if (metadata && typeof metadata === "object" && !Array.isArray(metadata)) {
    return metadata as Record<string, unknown>;
  }
  return {};
}

/** True when a stored row is a confirmation record rather than a measurement. */
export function isQuotaConfirmation(metadata: unknown): boolean {
  const value = metaRecord(metadata).confirmation;
  return value === true || value === 1;
}

function confirmationPartitionKey(row: {
  provider: string;
  label?: string | null;
  metadata?: unknown;
}): string {
  const meta = metaRecord(row.metadata);
  const series =
    seriesText(meta.modelId) ??
    seriesText(meta.bucketId) ??
    `${row.provider}:${row.label ?? ""}`;
  const producer = seriesText(meta._producerInstanceId) ?? "";
  return `${producer}\0${series}`;
}

function confirmedValueMatches(
  measurement: QuotaEventLike,
  confirmation: QuotaEventLike,
): boolean {
  const measurementMeta = metaRecord(measurement.metadata);
  const confirmationMeta = metaRecord(confirmation.metadata);
  const confirmedCredits = confirmationMeta.confirmedCredits;
  if (typeof confirmedCredits !== "number" || measurement.credits == null) {
    return false;
  }
  if (confirmedCredits !== measurement.credits) return false;
  const confirmedReset = seriesText(confirmationMeta.confirmedResetAt);
  const measuredReset = seriesText(measurementMeta.resetAt);
  if (confirmedReset !== measuredReset) return false;
  const confirmedPlan = seriesText(confirmationMeta.confirmedPlanType);
  const measuredPlan = seriesText(measurementMeta.planType);
  return confirmedPlan === measuredPlan;
}

/**
 * Fold confirmation rows onto the measurements they name.
 *
 * A confirmation attaches only when it belongs to the measurement's
 * partition, was recorded at or after the measurement, and its confirmed
 * values (credits, resetAt, planType) exactly equal the measurement's — a
 * confirmation for superseded values attaches to nothing rather than
 * freshening a measurement it never observed.  The measurement row itself
 * is returned unmodified apart from the additive `confirmedAt` stamp; its
 * occurredAt and values never move.
 */
export function attachQuotaConfirmations(
  measurements: QuotaEventLike[],
  confirmations: QuotaEventLike[],
): QuotaEventLike[] {
  if (confirmations.length === 0) return measurements;
  const byPartition = new Map<string, QuotaEventLike>();
  for (const measurement of measurements) {
    byPartition.set(confirmationPartitionKey(measurement), measurement);
  }
  for (const confirmation of confirmations) {
    const measurement = byPartition.get(confirmationPartitionKey(confirmation));
    if (!measurement) continue;
    const confirmedMs = new Date(confirmation.occurredAt).getTime();
    const measuredMs = new Date(measurement.occurredAt).getTime();
    if (!Number.isFinite(confirmedMs) || !Number.isFinite(measuredMs)) continue;
    if (confirmedMs < measuredMs) continue;
    if (!confirmedValueMatches(measurement, confirmation)) continue;
    const confirmedIso = new Date(confirmedMs).toISOString();
    if (!measurement.confirmedAt || measurement.confirmedAt < confirmedIso) {
      measurement.confirmedAt = confirmedIso;
    }
  }
  return measurements;
}

type FallbackRow = {
  id: string;
  createdAt: Date;
  provider: string;
  service: string | null;
  sourceApp: string | null;
  label: string | null;
  credits: number | null;
  limit: number | null;
  occurredAt: Date;
  metadata: unknown;
};

function revision(metadata: unknown): number {
  if (!metadata || typeof metadata !== "object") return 0;
  const value = (metadata as Record<string, unknown>).planUserUpdatedAt;
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function partitionKey(row: FallbackRow): string {
  const meta = (row.metadata && typeof row.metadata === "object"
    ? row.metadata : {}) as Record<string, unknown>;
  const series =
    seriesText(meta.modelId) ??
    seriesText(meta.bucketId) ??
    `${row.provider}:${row.label ?? ""}`;
  const producer = seriesText(meta._producerInstanceId) ?? "";
  return `${producer}\0${series}`;
}

/** True when `a` beats `b` under the window query's ORDER BY. */
function outranks(a: FallbackRow, b: FallbackRow): boolean {
  return (
    a.occurredAt.getTime() - b.occurredAt.getTime()
    || revision(a.metadata) - revision(b.metadata)
    || a.createdAt.getTime() - b.createdAt.getTime()
    || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  ) > 0;
}

async function loadFallback(since: Date): Promise<QuotaEventLike[]> {
  // Prisma cannot partition or order by a JSON scalar on SQLite, so the degraded
  // path walks the window in keyset pages and keeps only the best row per
  // partition as it goes.  Memory is bounded by one page plus one row per
  // partition, never by the window, and nothing is dropped before the revision
  // tie-break has seen it: a flat `take` is applied before that tie-break, so it
  // can discard the very event the rule exists to promote (and evict
  // low-cadence producers), making this path disagree with the window query.
  const best = new Map<string, FallbackRow>();
  const bestConfirmation = new Map<string, FallbackRow>();
  let cursor: string | undefined;
  for (;;) {
    const page: FallbackRow[] = await prisma.externalUsageEvent.findMany({
      where: { metricType: "quota", occurredAt: { gte: since } },
      orderBy: [{ occurredAt: "desc" }, { createdAt: "desc" }, { id: "desc" }],
      take: FALLBACK_PAGE_SIZE,
      ...(cursor === undefined ? {} : { cursor: { id: cursor }, skip: 1 }),
      select: {
        id: true, createdAt: true, provider: true, service: true, sourceApp: true,
        label: true, credits: true, limit: true, occurredAt: true, metadata: true,
      },
    });
    for (const row of page) {
      // Confirmations rank apart from measurements, exactly as in the window
      // query: the newest confirmation per partition is kept, and it can
      // never evict the measurement it names.
      const target = isQuotaConfirmation(row.metadata) ? bestConfirmation : best;
      const key = partitionKey(row);
      const current = target.get(key);
      if (current === undefined || outranks(row, current)) target.set(key, row);
    }
    if (page.length < FALLBACK_PAGE_SIZE) break;
    cursor = page[page.length - 1].id;
  }
  return attachQuotaConfirmations(
    [...best.values()],
    [...bestConfirmation.values()],
  );
}

function livenessSightingFromRow(row: {
  provider: string;
  occurredAt: Date;
  metadata: unknown;
}): ProducerLivenessSighting | null {
  const meta = metaRecord(row.metadata);
  const producerInstanceId = seriesText(meta._producerInstanceId);
  const status = seriesText(meta.livenessStatus);
  if (!producerInstanceId || !status) return null;
  const occurredMs = new Date(row.occurredAt).getTime();
  if (!Number.isFinite(occurredMs)) return null;
  return {
    producerInstanceId,
    provider: row.provider,
    lastSeenAt: new Date(occurredMs).toISOString(),
    status,
  };
}

/**
 * Newest producer-liveness record per (producer instance, provider) inside
 * the lookback window.
 *
 * Liveness records (metricType "health" carrying `metadata.livenessStatus`,
 * emitted by collectors via buildProducerLivenessEvent in
 * scripts/lib/quota-event.mjs) are a producer's "I polled at this time and
 * found this" signal, separate from measurements: a poll that produced no
 * measurement — a no-usage window, a partial parse, an unchanged reading the
 * confirmation gate will not confirm — still proves the producer is alive.
 * The projection folds the newest sighting onto that producer's windows as
 * `producerLastSeenAt` / `producerStatus`, used for staleness only; a
 * liveness record never becomes a window and never moves a measurement.
 * Health rows without a liveness status (the OTLP system mapper's) are not
 * sightings and are excluded here.
 */
export async function loadLatestProducerLiveness(
  since: Date,
): Promise<ProducerLivenessSighting[]> {
  if (typeof prisma.$queryRaw === "function") {
    try {
      const rows = await prisma.$queryRaw<
        Array<{ provider: string; occurredAt: Date; metadata: unknown }>
      >(Prisma.sql`
        SELECT "provider", "occurredAt", "metadata"
        FROM (
          SELECT
            "provider",
            "occurredAt",
            "metadata",
            ROW_NUMBER() OVER (
              PARTITION BY
                COALESCE(json_extract("metadata", '$._producerInstanceId'), ''),
                "provider"
              ORDER BY "occurredAt" DESC, "createdAt" DESC, "id" DESC
            ) AS "rn"
          FROM "ExternalUsageEvent"
          WHERE "metricType" = 'health'
            AND "occurredAt" >= ${since}
            AND json_extract("metadata", '$.livenessStatus') IS NOT NULL
            AND json_extract("metadata", '$._producerInstanceId') IS NOT NULL
        )
        WHERE "rn" = 1
      `);
      if (Array.isArray(rows)) {
        const sightings: ProducerLivenessSighting[] = [];
        for (const row of rows) {
          const sighting = livenessSightingFromRow(row);
          if (sighting) sightings.push(sighting);
        }
        return sightings;
      }
    } catch {
      // Fall through to the portable path below.
    }
  }
  // Portable path: walk the window newest-first in bounded pages and keep
  // the first sighting per (producer instance, provider).  Pages are walked
  // until one comes back short, exactly like loadFallback, so a flat `take`
  // can never evict a low-cadence producer's newest sighting.
  const best = new Map<string, ProducerLivenessSighting>();
  let cursor: string | undefined;
  for (;;) {
    const page: Array<{
      id: string;
      provider: string;
      occurredAt: Date;
      metadata: unknown;
    }> = await prisma.externalUsageEvent.findMany({
      where: { metricType: "health", occurredAt: { gte: since } },
      orderBy: [{ occurredAt: "desc" }, { createdAt: "desc" }, { id: "desc" }],
      take: FALLBACK_PAGE_SIZE,
      ...(cursor === undefined ? {} : { cursor: { id: cursor }, skip: 1 }),
      select: { id: true, provider: true, occurredAt: true, metadata: true },
    });
    for (const row of page) {
      const sighting = livenessSightingFromRow(row);
      if (!sighting) continue;
      const key = `${sighting.producerInstanceId}\0${sighting.provider}`;
      if (!best.has(key)) best.set(key, sighting);
    }
    if (page.length < FALLBACK_PAGE_SIZE) break;
    cursor = page[page.length - 1].id;
  }
  return [...best.values()];
}
