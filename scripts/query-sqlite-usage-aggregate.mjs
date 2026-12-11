import { createRequire } from "node:module";
import { isAbsolute } from "node:path";

const require = createRequire(import.meta.url);
const Database = require("better-sqlite3");

const [mode, databasePath, since, until, ...extraArgs] = process.argv.slice(2);
const MODES = new Set(["summary", "daily", "derived", "mtd", "analytics-tokens"]);
const MAX_GROUP_ROWS = 10_000;

/**
 * The seat-token source apps whose quantity is priced as an API-equivalent
 * estimate instead of cash.  This list is the child-side mirror of
 * DERIVED_ANALYTICS_TOKEN_SOURCE_APPS in src/lib/subscription-analytics.ts;
 * src/lib/__tests__/analytics-token-aggregate.test.ts fails when the two
 * drift apart, so the child and the parent can never disagree about which
 * seats are priced.
 */
const ANALYTICS_TOKEN_SOURCE_APPS = [
  "grok-build",
  "openai-codex",
  "antigravity-statusline",
  "github-copilot",
  "deepseek-dsh",
  "opencode",
  "fx",
  "kimi-code",
  "zcode",
];
const validDate = (value) =>
  typeof value === "string" &&
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}\+00:00$/.test(value) &&
  !Number.isNaN(Date.parse(value));

if (
  !MODES.has(mode) ||
  !databasePath ||
  !isAbsolute(databasePath) ||
  !validDate(since) ||
  (mode !== "derived" && !validDate(until)) ||
  extraArgs.length > 0
) {
  process.stderr.write('{"errorName":"InvalidArguments"}\n');
  process.exit(2);
}

const receiptExclusion = `(
  "sourceApp" <> 'billing-receipt-import'
  OR "service" IS NULL OR "service" <> 'api-prepaid-funding'
  OR "label" IS NULL OR "label" <> 'receipt_cash_paid'
  OR "billingMode" <> 'actual' OR "metricType" <> 'cost'
  OR "confidence" <> 'actual'
)`;

// Preserve the prior raw TEXT timestamp/id ordering and millisecond precision;
// SQLite datetime() would reinterpret timestamps and discard fractional seconds.
const queries = {
  summary: `
    WITH "aggregate" AS (
    SELECT
      "sourceApp", "environment", "provider", "service", "label", "projectId",
      "metricType", "unit", "limit", "limitWindow",
      COUNT(*) AS "eventCount",
      COUNT("costUsd") AS "pricedEventCount",
      SUM("costUsd") AS "totalCostUsd",
      SUM("requests") AS "totalRequests",
      SUM("quantity") AS "totalQuantity",
      MAX("occurredAt" || char(1) || "id") AS "packedLatest"
    FROM "ExternalUsageEvent"
    WHERE "occurredAt" >= ? AND "occurredAt" <= ?
      AND "metricType" NOT IN ('quota_sync', 'credit_balance')
      AND ${receiptExclusion}
    GROUP BY
      "sourceApp", "environment", "provider", "service", "label", "projectId",
      "metricType", "unit", "limit", "limitWindow"
    )
    SELECT * FROM "aggregate"
    ORDER BY "packedLatest" ASC
    LIMIT ${MAX_GROUP_ROWS + 1}
  `,
  daily: `
    SELECT
      date("occurredAt") AS "day",
      COALESCE(SUM("costUsd"), 0) AS "totalUsd"
    FROM "ExternalUsageEvent"
    WHERE "occurredAt" >= ? AND "occurredAt" <= ?
      AND "metricType" NOT IN ('quota_sync', 'credit_balance')
    GROUP BY date("occurredAt")
    ORDER BY "day" ASC
    LIMIT ${MAX_GROUP_ROWS + 1}
  `,
  derived: `
    SELECT
      COALESCE(SUM(json_extract("metadata", '$._derivedCostUsd')), 0) AS "totalUsd",
      COUNT(json_extract("metadata", '$._derivedCostUsd')) AS "eventCount"
    FROM "ExternalUsageEvent"
    WHERE "occurredAt" >= ?
  `,
  mtd: `
    SELECT
      "provider", "sourceApp", "service", "label", "projectId", "metricType",
      SUM("costUsd") AS "totalCostUsd",
      COUNT(*) AS "eventCount",
      COUNT("costUsd") AS "pricedEventCount"
    FROM "ExternalUsageEvent"
    WHERE "occurredAt" >= ? AND "occurredAt" <= ?
      AND "metricType" NOT IN ('quota_sync', 'credit_balance')
      AND ${receiptExclusion}
    GROUP BY "provider", "sourceApp", "service", "label", "projectId", "metricType"
    LIMIT ${MAX_GROUP_ROWS + 1}
  `,
  // The seat-token totals the parent used to pull row by row.  The parent
  // only ever consumed the SUM per group, so aggregating here keeps the
  // result identical while moving 100k+ rows of work off the Node main
  // thread: Prisma 7 drives SQLite synchronously, so an in-process scan of
  // this size blocks HTTP and the scheduler for many seconds.
  "analytics-tokens": `
    SELECT
      "sourceApp", "provider", "service", "keyRef", "label",
      COALESCE(SUM("quantity"), 0) AS "quantity"
    FROM "ExternalUsageEvent"
    WHERE "occurredAt" >= ? AND "occurredAt" <= ?
      AND "metricType" = 'usage'
      AND "unit" = 'token'
      AND "sourceApp" IN (${ANALYTICS_TOKEN_SOURCE_APPS.map((app) => `'${app}'`).join(", ")})
    GROUP BY "sourceApp", "provider", "service", "keyRef", "label"
    LIMIT ${MAX_GROUP_ROWS + 1}
  `,
};

let db;
try {
  db = new Database(databasePath, {
    readonly: true,
    fileMustExist: true,
    timeout: 1_000,
  });
  db.pragma("cache_size = -2000");
  db.pragma("mmap_size = 0");
  db.pragma("temp_store = FILE");
  const params = mode === "derived" ? [since] : [since, until];
  const rows = db.prepare(queries[mode]).all(...params);
  if (mode !== "derived" && rows.length > MAX_GROUP_ROWS) {
    throw new Error("Aggregate result exceeds the row limit");
  }
  process.stdout.write(JSON.stringify(rows));
} catch (error) {
  process.stderr.write(
    `${JSON.stringify({ errorName: error instanceof Error ? error.name : "Error" })}\n`
  );
  process.exitCode = 1;
} finally {
  db?.close();
}
