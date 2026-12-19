import {
  normalizeQuotaWindowKey,
  rollupQuotaWindowKey,
} from "./quota-window-display.mjs";

// Shared builder for `metricType: "quota"` remaining-percent events.
//
// The Antigravity collector (scripts/fleet-usage-collector.mjs and
// scripts/antigravity-usage-collector.mjs) has emitted this shape since
// 2026-08: `credits` is the percent REMAINING, `limit` is always 100, and the
// reset time / window label / model live in `metadata`.  The read path
// (src/lib/quota-windows.ts `projectQuotaWindows`) derives
// `remainingPercent = credits / limit` from exactly those fields.
//
// Every subscription-quota provider must therefore emit the same shape, or the
// dashboard silently drops it.  This module is that one definition.

/** A provider-neutral description of one subscription quota window. */
/**
 * @typedef {object} QuotaWindowReading
 * @property {string} bucketId      Stable id for this window within the provider.
 * @property {string} label         Human label, sentence case, e.g. "5h window".
 * @property {string|null} quotaWindow  Short window token, e.g. "5h", "7d", "weekly".
 * @property {number|null} remainingPercent  0-100, or null when not reported.
 * @property {number|null} usedPercent       0-100, or null when not reported.
 * @property {string|null} resetAt  ISO-8601 instant the window refreshes.
 * @property {string|null} planType Subscription plan name, when the provider states it.
 * @property {string|null} modelId  Model this window is scoped to, when applicable.
 * @property {boolean} remainingUnknown
 * @property {boolean} isExhausted
 */

/**
 * Display name for Antigravity's shared non-Gemini model pool.  `agy` and
 * `antigravity-usage` name that group "Claude and GPT models"; the dashboard,
 * the iOS app and the Mac app all show it as "Third-Party Models".  Only the
 * human `label` is rewritten -- `metadata.modelGroup`, bucket ids, series keys
 * and event ids keep the raw CLI value so stored data and idempotency do not
 * move.  Mirrors `antigravityDisplayLabel` in src/lib/quota-windows.ts, which
 * also fixes labels already ingested.
 */
export const ANTIGRAVITY_THIRD_PARTY_LABEL = "Third-Party";

/** Map a raw Antigravity group name onto its display name; others pass through. */
export function antigravityGroupDisplayName(name) {
  if (typeof name !== "string") return name;
  return /^\s*claude\s*(?:and|&|\/|\+|,)\s*gpt(?:[\s-]*models?)?\s*$/i.test(name)
    ? ANTIGRAVITY_THIRD_PARTY_LABEL
    : name;
}

/** Clamp to a sane 0-100 percentage, or null when the input is not a number. */
export function clampPercent(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  if (n < 0) return 0;
  if (n > 100) return 100;
  return Math.round(n * 100) / 100;
}

/**
 * Normalise a timestamp to ISO-8601.  Accepts an ISO string, epoch seconds, or
 * epoch milliseconds.  Returns null for anything it cannot read, never throws.
 */
export function toIsoTimestamp(value) {
  if (value == null) return null;
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    // Epoch seconds vs milliseconds: 1e12 ms is 2001, 1e12 s is year 33658.
    const ms = value < 1e11 ? value * 1000 : value;
    const date = new Date(ms);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (/^\d+$/.test(trimmed)) return toIsoTimestamp(Number(trimmed));
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
  }
  return null;
}

/**
 * Derive a short window token from a window length in seconds.  Providers
 * report the length rather than a name, and the names drift, so never hard-code
 * "primary = 5h": read the seconds.
 */
export function windowLabelFromSeconds(seconds) {
  const n = Number(seconds);
  if (!Number.isFinite(n) || n <= 0) return null;
  const hours = n / 3600;
  if (hours < 1.5) return "1h";
  if (hours <= 12) return `${Math.round(hours)}h`;
  if (hours <= 30) return "daily";
  if (hours <= 24 * 8) return "weekly";
  if (hours <= 24 * 32) return "monthly";
  return `${Math.round(hours / 24)}d`;
}

/**
 * Build the ExternalUsageEvent for one window reading.
 *
 * `eventId` includes the reset instant (or the current hour when the provider
 * reports none) AND the observation time.  Ingest hashes (producerId, eventId)
 * and 409s on a replay whose credits, occurredAt, or metadata differ — it does
 * not upsert.  Keying only on resetAt froze the dashboard at the first
 * 15-minute sample until the window rolled.  `projectQuotaWindows` already
 * keeps the latest row per bucket.  Dedicated antigravity-usage-collector.mjs
 * already salts eventId with occurredAt for the same reason.
 */
export function buildQuotaEvent({
  provider,
  service,
  reading,
  source,
  occurredAtIso = new Date().toISOString(),
  reportedAtIso,
  machine,
}) {
  const remaining = reading.remainingUnknown ? null : clampPercent(reading.remainingPercent);
  const used =
    reading.usedPercent != null
      ? clampPercent(reading.usedPercent)
      : remaining == null
        ? null
        : Math.round((100 - remaining) * 100) / 100;
  const seriesKey = reading.resetAt ?? `${occurredAtIso.slice(0, 13)}:00`;
  const reportedAt = toIsoTimestamp(reportedAtIso ?? reading.reportedAt ?? occurredAtIso);
  const { windowKey: normalizedKey, rawKey } = normalizeQuotaWindowKey({
    quotaWindow: reading.quotaWindow,
    bucketId: reading.bucketId,
    label: reading.label,
    modelId: reading.modelId,
  });
  const windowKey = rollupQuotaWindowKey(normalizedKey);
  return {
    eventId: `subq:${provider}:${reading.bucketId}:${seriesKey}:${occurredAtIso}`,
    provider,
    service,
    label: reading.label,
    metricType: "quota",
    billingMode: "actual",
    confidence: "actual",
    limit: 100,
    // `credits` must be a NUMBER in the shared v2 contract, so an unreported
    // window omits the field entirely rather than sending null; the read path
    // already treats a missing `credits` as "not reported".
    ...(remaining == null ? {} : { credits: remaining }),
    // NOT `limitWindow`: the shared v2 contract restricts that to
    // minute|day|month|run, and a "5h"/"weekly" value fails the whole batch
    // server-side with nothing visible on the dashboard.  The window token
    // lives in metadata.quotaWindow, which is what projectQuotaWindows reads.
    occurredAt: occurredAtIso,
    metadata: {
      // Extras first so the shared contract fields below always win.
      ...(reading.metadataExtras &&
      typeof reading.metadataExtras === "object" &&
      !Array.isArray(reading.metadataExtras)
        ? reading.metadataExtras
        : {}),
      confirmation: false,
      bucketId: reading.bucketId,
      quotaWindow: reading.quotaWindow,
      resetAt: reading.resetAt,
      planType: reading.planType,
      modelId: reading.modelId,
      usedPercent: used,
      isExhausted: Boolean(reading.isExhausted),
      remainingUnknown: Boolean(reading.remainingUnknown),
      scale: "percent_0_100",
      source,
      reportedAt,
      windowKey,
      rawKey,
      ...(machine ? { machine } : {}),
    },
  };
}

/**
 * Build a CONFIRMATION record for one window reading.
 *
 * A confirmation is not a measurement and never carries `credits`: it asserts
 * that a producer re-observed, at `confirmedAtIso`, exactly the values in
 * `reading` (remaining percent, reset instant, plan) and found them unchanged
 * from the measurement already ingested.  Collectors emit one only after a
 * successful, complete, current parse whose values match the last posted
 * measurement; a missing, failing, partial, or replayed parse emits none.
 *
 * The read path (`src/lib/quota-events-loader.ts`) never projects a
 * confirmation as a window.  It attaches `confirmedAt` to the measurement it
 * names — matched on the confirmed values, not on position — and
 * `src/lib/quota-groups.ts` judges freshness by that confirmation time while
 * the measurement's own `reportedAt` / `occurredAt` stay exactly as measured.
 * Because a confirmation carries no credits and changes no projected value,
 * it cannot trigger usage or reset alerts, and it never makes an old
 * measurement look newly measured.
 *
 * `eventId` lives in its own `subq-confirm:` namespace and is salted with the
 * confirmation time, so each tick's confirmation is a distinct row and an
 * ingest replay of the same confirmation dedupes instead of double-counting.
 */
export function buildQuotaConfirmationEvent({
  provider,
  service,
  reading,
  source,
  confirmedAtIso = new Date().toISOString(),
  machine,
}) {
  const remaining = reading.remainingUnknown ? null : clampPercent(reading.remainingPercent);
  const used =
    reading.usedPercent != null
      ? clampPercent(reading.usedPercent)
      : remaining == null
        ? null
        : Math.round((100 - remaining) * 100) / 100;
  const seriesKey = reading.resetAt ?? `${confirmedAtIso.slice(0, 13)}:00`;
  const { windowKey: normalizedKey, rawKey } = normalizeQuotaWindowKey({
    quotaWindow: reading.quotaWindow,
    bucketId: reading.bucketId,
    label: reading.label,
    modelId: reading.modelId,
  });
  const windowKey = rollupQuotaWindowKey(normalizedKey);
  return {
    eventId: `subq-confirm:${provider}:${reading.bucketId}:${seriesKey}:${confirmedAtIso}`,
    provider,
    service,
    label: reading.label,
    metricType: "quota",
    billingMode: "actual",
    confidence: "actual",
    limit: 100,
    // Deliberately NO `credits`: a confirmation is not a measurement.  The
    // confirmed values ride in metadata under `confirmed*` keys so the read
    // side can match them against the stored measurement before trusting the
    // confirmation.
    occurredAt: confirmedAtIso,
    metadata: {
      bucketId: reading.bucketId,
      quotaWindow: reading.quotaWindow,
      resetAt: reading.resetAt,
      planType: reading.planType,
      modelId: reading.modelId,
      usedPercent: used,
      isExhausted: Boolean(reading.isExhausted),
      remainingUnknown: Boolean(reading.remainingUnknown),
      scale: "percent_0_100",
      source,
      windowKey,
      rawKey,
      confirmation: true,
      confirmedCredits: remaining,
      confirmedResetAt: reading.resetAt,
      confirmedPlanType: reading.planType,
      ...(machine ? { machine } : {}),
    },
  };
}

/**
 * The producer liveness statuses a collector may report.  One vocabulary,
 * shared by every collector that emits liveness and by the read path that
 * projects it (`producerStatus` on the quota-windows response):
 *
 * - `ok` — the poll produced fresh quota readings, posted with this batch
 *   or in the same run.
 * - `no_change` — the poll re-read the provider and found the last posted
 *   readings unchanged, but could not confirm them (for example a partial
 *   parse, which the confirmation gate refuses to confirm).
 * - `no_usage` — the provider answered that the current window has not
 *   started (no activity yet), so there is no reading to publish; the last
 *   real readings stand as readings of their own time.
 * - `no_allowance` — the provider answered but reported no allowance for a
 *   stated reason (for example no active subscription).
 * - `no_readings` — the poll produced nothing parseable at all.
 * - `no_quota_windows` — the provider answered with a payload that carries
 *   no quota windows.
 * - `unavailable` — the provider CLI or API could not be read at all.
 * - `access_token_missing` / `access_token_rejected` — the collector holds
 *   no usable credential for its keychain source.
 */
export const PRODUCER_LIVENESS_STATUSES = [
  "ok",
  "no_change",
  "no_usage",
  "no_allowance",
  "no_readings",
  "no_quota_windows",
  "unavailable",
  "access_token_missing",
  "access_token_rejected",
];

/**
 * Build a producer LIVENESS record for one poll.
 *
 * A liveness record is not a measurement: it carries no credits, no limit
 * and no quantity, and it never becomes a projected window.  It states only
 * that this producer polled at `occurredAtIso` and what the poll found
 * (`metadata.livenessStatus`, one of PRODUCER_LIVENESS_STATUSES).  The
 * ingest stamps the batch's producer instance id into the stored metadata,
 * and the read path (`loadLatestProducerLiveness` in
 * src/lib/quota-events-loader.ts) folds the newest record per producer
 * instance and provider onto that producer's windows as
 * `producerLastSeenAt` / `producerStatus`, which clients use for staleness
 * only — the same separation the confirmation records keep, extended to
 * polls that produced no measurement at all (a no-usage window, a partial
 * parse), where no confirmation could ever be emitted.
 *
 * The event rides the existing v2 ingest as `metricType: "health"` — a
 * member of the shared v2 metric-type enum — so no wire change is needed.
 * `eventId` is salted with the poll time, so each poll persists as its own
 * row and an ingest replay of the same poll dedupes.
 */
export function buildProducerLivenessEvent({
  provider,
  service,
  source,
  status,
  occurredAtIso = new Date().toISOString(),
  machine,
}) {
  return {
    eventId: `liveness:${provider}:${occurredAtIso}`,
    provider,
    service,
    label: "Producer liveness",
    metricType: "health",
    billingMode: "actual",
    confidence: "actual",
    occurredAt: occurredAtIso,
    metadata: {
      livenessStatus: status,
      source,
      ...(machine ? { machine } : {}),
    },
  };
}
