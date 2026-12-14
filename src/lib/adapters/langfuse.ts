import {
  AdapterError,
  configurationError,
  errorResult,
  fetchJson,
  parseNumber,
  type AdapterExternalBillingRecord,
  type FetchJsonOptions,
  type UsageResult,
} from "./helpers";

const DEFAULT_HOST = "https://cloud.langfuse.com";

type EventTimeMetricsView =
  | "traces"
  | "observations"
  | "scores-numeric"
  | "scores-categorical";

type MetricsView = EventTimeMetricsView | "billable-units";

interface MetricsResult {
  count: number;
  trackedLlmCostUsd: number | null;
  trackedLlmCostCoverage: "unknown";
}

function invalidResponse(view: MetricsView, message: string): never {
  throw new AdapterError(
    `Langfuse returned an invalid ${view} metrics response: ${message}`,
    { code: "INVALID_RESPONSE" }
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readNonnegativeMetric(
  view: MetricsView,
  value: unknown,
  field: string,
  integer: boolean
): number {
  const parsed = parseNumber(value);
  if (
    parsed == null ||
    parsed < 0 ||
    (integer && !Number.isSafeInteger(parsed))
  ) {
    invalidResponse(
      view,
      `${field} must be a ${integer ? "non-negative integer" : "finite non-negative number"}`
    );
  }
  return parsed;
}

function fetchOptions(host: string): FetchJsonOptions {
  return { security: host === DEFAULT_HOST ? "trusted" : "untrusted" };
}

function metricsQuery(
  view: MetricsView,
  fromTimestamp: string,
  toTimestamp: string
): Record<string, unknown> {
  // Metrics API v2 (GET /api/public/v2/metrics): the v1 endpoint was
  // removed from Langfuse Cloud on 2026-11-16 (it now answers 410), and
  // the v2 "traces" view no longer exists.  A trace count is the count of
  // root observations in the observations view (one per trace), per
  // Langfuse's deprecated-API migration guide.  The other views carry
  // over unchanged.
  if (view === "traces") {
    return {
      view: "observations",
      dimensions: [],
      metrics: [{ measure: "count", aggregation: "count" }],
      filters: [
        {
          column: "isRootObservation",
          operator: "=",
          value: true,
          type: "boolean",
        },
      ],
      fromTimestamp,
      toTimestamp,
    };
  }
  return {
    view,
    dimensions: [],
    metrics: [
      { measure: "count", aggregation: "count" },
      ...(view === "observations"
        ? [{ measure: "totalCost", aggregation: "sum" }]
        : []),
    ],
    filters: [],
    fromTimestamp,
    toTimestamp,
  };
}

async function fetchMetrics(
  apiKey: string,
  host: string,
  view: MetricsView,
  fromTimestamp: string,
  toTimestamp: string
): Promise<MetricsResult> {
  const query = new URLSearchParams({
    query: JSON.stringify(metricsQuery(view, fromTimestamp, toTimestamp)),
  });
  const response = await fetchJson(
    `${host}/api/public/v2/metrics?${query.toString()}`,
    { headers: { Authorization: `Basic ${apiKey}` } },
    fetchOptions(host)
  );

  if (!response.ok) {
    errorResult(response.status, { response: response.data });
  }
  if (!isRecord(response.data) || !Array.isArray(response.data.data)) {
    invalidResponse(view, "data must be an array");
  }

  let count = 0;
  let trackedLlmCostUsd = 0;
  let hasTrackedCost = response.data.data.length === 0;
  let hasUnknownTrackedCost = false;

  for (const row of response.data.data) {
    if (!isRecord(row)) {
      invalidResponse(view, "each data row must be an object");
    }
    count += readNonnegativeMetric(view, row.count_count, "count_count", true);

    if (view === "observations") {
      if (row.sum_totalCost == null) {
        hasUnknownTrackedCost = true;
      } else {
        trackedLlmCostUsd += readNonnegativeMetric(
          view,
          row.sum_totalCost,
          "sum_totalCost",
          false
        );
        hasTrackedCost = true;
      }
    }
  }

  return {
    count,
    trackedLlmCostUsd:
      view === "observations" && hasTrackedCost && !hasUnknownTrackedCost
        ? trackedLlmCostUsd
        : null,
    // A numeric aggregate is a useful known-cost diagnostic, but it does not
    // prove every observation had provider/model pricing metadata.
    trackedLlmCostCoverage: "unknown",
  };
}

interface BillableUnitsResult {
  total: number;
  byType: {
    traces: number;
    observations: number;
    scores: number;
    facetResults: number;
  };
}

async function fetchBillableUnits(
  apiKey: string,
  host: string,
  fromTimestamp: string,
  toTimestamp: string
): Promise<BillableUnitsResult> {
  const view = "billable-units" as const;
  // The v2 "billable-units" view reads Langfuse's billing ledger: units
  // are counted by ingestion time (ingested_at), not by event time, and
  // the count includes Topics facet results, which no event-time view
  // can see.  It is the same figure the Langfuse usage and billing
  // pages report.  The ledger is not backfilled, so a period that
  // predates the ledger's recording start returns nothing for it.
  const query = new URLSearchParams({
    query: JSON.stringify({
      view,
      dimensions: [{ field: "unitType" }],
      metrics: [{ measure: "count", aggregation: "count" }],
      filters: [],
      fromTimestamp,
      toTimestamp,
    }),
  });
  const response = await fetchJson(
    `${host}/api/public/v2/metrics?${query.toString()}`,
    { headers: { Authorization: `Basic ${apiKey}` } },
    fetchOptions(host)
  );

  if (!response.ok) {
    errorResult(response.status, { response: response.data });
  }
  if (!isRecord(response.data) || !Array.isArray(response.data.data)) {
    invalidResponse(view, "data must be an array");
  }

  const byType = { traces: 0, observations: 0, scores: 0, facetResults: 0 };
  let total = 0;
  for (const row of response.data.data) {
    if (!isRecord(row)) {
      invalidResponse(view, "each data row must be an object");
    }
    const count = readNonnegativeMetric(
      view,
      row.count_count,
      "count_count",
      true
    );
    total += count;
    switch (row.unitType) {
      case "trace":
        byType.traces += count;
        break;
      case "observation":
        byType.observations += count;
        break;
      case "score":
        byType.scores += count;
        break;
      case "topic_facet_summary":
        byType.facetResults += count;
        break;
      default:
        // A unit type the ledger adds later still counts toward the
        // total above; it just has no named bucket here yet.
        break;
    }
  }

  return { total, byType };
}

export async function fetchUsage(
  apiKey: string,
  config?: Record<string, unknown>
): Promise<UsageResult> {
  const publicKey = config?.publicKey ?? apiKey;
  const secretKey = config?.secretKey;
  const configuredHost = config?.host;

  if (typeof publicKey !== "string" || publicKey.trim() === "") {
    configurationError("publicKey must be a non-empty string");
  }
  if (typeof secretKey !== "string" || secretKey.trim() === "") {
    configurationError("secretKey is required in config (Langfuse secret key)");
  }
  if (configuredHost != null && typeof configuredHost !== "string") {
    configurationError("host must be a string");
  }

  const host = (configuredHost || DEFAULT_HOST).replace(/\/+$/, "");
  const auth = Buffer.from(`${publicKey}:${secretKey}`).toString("base64");
  const now = new Date();
  const monthStart = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)
  ).toISOString();
  const periodEnd = now.toISOString();
  const views: EventTimeMetricsView[] = [
    "traces",
    "observations",
    "scores-numeric",
    "scores-categorical",
  ];
  const [results, billableUnits] = await Promise.all([
    Promise.all(
      views.map((view) => fetchMetrics(auth, host, view, monthStart, periodEnd))
    ),
    fetchBillableUnits(auth, host, monthStart, periodEnd),
  ]);
  const byView = Object.fromEntries(
    views.map((view, index) => [view, results[index]])
  ) as Record<EventTimeMetricsView, MetricsResult>;
  // The usage total is the billing ledger's figure (the billable-units
  // view above), not the sum of the event-time views: the ledger counts
  // units at ingestion time and includes Topics facet results, so at a
  // month boundary the two figures legitimately differ.  The per-view
  // counts below stay as the event-time breakdown behind the metadata
  // records.  trackedLlmCostUsd remains the underlying model cost and
  // Langfuse's own invoice stays unreported (langfuseInvoiceCost:
  // false) — the three values are kept separate, never merged.
  const billableUnitCount = billableUnits.total;

  const labels: Record<
    EventTimeMetricsView,
    { serviceName: string; usageUnit: string }
  > = {
    traces: { serviceName: "Traces", usageUnit: "traces" },
    observations: { serviceName: "Observations", usageUnit: "observations" },
    "scores-numeric": {
      serviceName: "Numeric/boolean scores",
      usageUnit: "numeric_scores",
    },
    "scores-categorical": {
      serviceName: "Categorical scores",
      usageUnit: "categorical_scores",
    },
  };
  const records: AdapterExternalBillingRecord[] = views.map((view) => ({
    externalId: `mtd:${monthStart.slice(0, 10)}:${view}`,
    kind: "billing_period",
    serviceName: labels[view].serviceName,
    status: "usage_reported",
    currentPeriodStart: monthStart,
    currentPeriodEnd: periodEnd,
    usageQuantity: byView[view].count,
    usageUnit: labels[view].usageUnit,
    rollupRole: "metadata",
    dateKind: "report_through",
  }));

  return {
    balance: null,
    // Langfuse's totalCost metric is the cost of model calls observed in the
    // project. It is not Langfuse's own subscription or usage invoice.
    totalCost: null,
    totalRequests: billableUnitCount,
    credits: null,
    rawData: {
      period: {
        scope: "calendar_month_to_date",
        start: monthStart,
        end: periodEnd,
      },
      billableUnitCount,
      billableUnitCounts: {
        traces: billableUnits.byType.traces,
        observations: billableUnits.byType.observations,
        scores: billableUnits.byType.scores,
        facetResults: billableUnits.byType.facetResults,
      },
      unitCounts: {
        traces: byView.traces.count,
        observations: byView.observations.count,
        numericScores: byView["scores-numeric"].count,
        categoricalScores: byView["scores-categorical"].count,
      },
      trackedLlmCostUsd: byView.observations.trackedLlmCostUsd,
      trackedLlmCostCoverage:
        byView.observations.trackedLlmCostCoverage,
      capabilities: {
        billableUnitUsage: true,
        trackedLlmCost: byView.observations.trackedLlmCostUsd != null,
        langfuseInvoiceCost: false,
        subscriptionStatus: false,
      },
    },
    externalBilling: {
      source: "langfuse-metrics-v2",
      authoritative: true,
      records,
    },
  };
}
