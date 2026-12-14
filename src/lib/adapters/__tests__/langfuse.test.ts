import { afterEach, describe, expect, it, vi } from "vitest";
import { AdapterError } from "../helpers";
import { fetchUsage } from "../langfuse";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function queryFromUrl(value: unknown): Record<string, unknown> {
  const query = new URL(String(value)).searchParams.get("query");
  if (!query) throw new Error("missing query");
  return JSON.parse(query) as Record<string, unknown>;
}

function isTraceCountQuery(query: Record<string, unknown>): boolean {
  // v2 has no "traces" view: the trace count is the observations view
  // filtered to root observations, so the mock keys on that filter.
  return (
    Array.isArray(query.filters) &&
    query.filters.some(
      (filter) =>
        typeof filter === "object" &&
        filter !== null &&
        (filter as { column?: unknown }).column === "isRootObservation"
    )
  );
}

function billableRows(counts: {
  trace?: number;
  observation?: number;
  score?: number;
  topicFacetSummary?: number;
}): { data: { unitType: string; count_count: number }[] } {
  const rows: { unitType: string; count_count: number }[] = [];
  if (counts.trace != null)
    rows.push({ unitType: "trace", count_count: counts.trace });
  if (counts.observation != null)
    rows.push({ unitType: "observation", count_count: counts.observation });
  if (counts.score != null)
    rows.push({ unitType: "score", count_count: counts.score });
  if (counts.topicFacetSummary != null)
    rows.push({
      unitType: "topic_facet_summary",
      count_count: counts.topicFacetSummary,
    });
  return { data: rows };
}

describe("langfuse adapter", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("takes the usage total from the billable-units ledger view and keeps the event-time breakdown and model cost separate", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-13T15:16:17.000Z"));
    const fetchMock = vi.fn().mockImplementation((url: unknown) => {
      const query = queryFromUrl(url);
      const responses: Record<string, unknown> = {
        traces: { data: [{ count_count: "10" }] },
        observations: {
          data: [{ count_count: "25", sum_totalCost: "3.5" }],
        },
        "scores-numeric": { data: [{ count_count: 4 }] },
        "scores-categorical": { data: [{ count_count: "2" }] },
        // The ledger counts scores as one type and adds the Topics
        // facet results no event-time view can see: 10 + 25 + 6 + 3.
        "billable-units": billableRows({
          trace: 10,
          observation: 25,
          score: 6,
          topicFacetSummary: 3,
        }),
      };
      const key = isTraceCountQuery(query) ? "traces" : String(query.view);
      return Promise.resolve(jsonResponse(responses[key]));
    });
    vi.stubGlobal("fetch", fetchMock);

    const result = await fetchUsage("pk-live", { secretKey: "sk-live" });

    expect(result.totalCost).toBeNull();
    expect(result.totalRequests).toBe(44);
    expect(result.rawData).toMatchObject({
      billableUnitCount: 44,
      billableUnitCounts: {
        traces: 10,
        observations: 25,
        scores: 6,
        facetResults: 3,
      },
      unitCounts: {
        traces: 10,
        observations: 25,
        numericScores: 4,
        categoricalScores: 2,
      },
      trackedLlmCostUsd: 3.5,
      trackedLlmCostCoverage: "unknown",
      capabilities: {
        billableUnitUsage: true,
        trackedLlmCost: true,
        langfuseInvoiceCost: false,
      },
    });
    expect(result.externalBilling).toMatchObject({
      source: "langfuse-metrics-v2",
      authoritative: true,
      records: [
        { usageQuantity: 10, usageUnit: "traces" },
        { usageQuantity: 25, usageUnit: "observations" },
        { usageQuantity: 4, usageUnit: "numeric_scores" },
        { usageQuantity: 2, usageUnit: "categorical_scores" },
      ],
    });

    const queries = fetchMock.mock.calls.map(([url]) => queryFromUrl(url));
    expect(queries.map((query) => query.view)).toEqual([
      "observations",
      "observations",
      "scores-numeric",
      "scores-categorical",
      "billable-units",
    ]);
    for (const [url] of fetchMock.mock.calls) {
      expect(String(url)).toContain("/api/public/v2/metrics");
    }
    for (const query of queries) {
      expect(query.fromTimestamp).toBe("2026-12-01T00:00:00.000Z");
      expect(query.toTimestamp).toBe("2026-12-13T15:16:17.000Z");
      expect(query.dimensions).toEqual(
        query.view === "billable-units" ? [{ field: "unitType" }] : []
      );
    }
    expect(queries[0].filters).toEqual([
      {
        column: "isRootObservation",
        operator: "=",
        value: true,
        type: "boolean",
      },
    ]);
    for (const query of queries.slice(1)) {
      expect(query.filters).toEqual([]);
    }
    expect(queries[1].metrics).toEqual([
      { measure: "count", aggregation: "count" },
      { measure: "totalCost", aggregation: "sum" },
    ]);
    expect(queries[4].metrics).toEqual([
      { measure: "count", aggregation: "count" },
    ]);

    const expectedAuth = `Basic ${Buffer.from("pk-live:sk-live").toString("base64")}`;
    for (const [, init] of fetchMock.mock.calls) {
      expect((init as RequestInit).headers).toMatchObject({
        Authorization: expectedAuth,
      });
    }
  });

  it("counts a facet result and an observation ingested across the month boundary that the event-time sum misses", async () => {
    // Fixture story: early on Dec 2, the event-time views see 1 trace,
    // 2 observations and 1 numeric score with December event times
    // (sum 4).  The billing ledger additionally counts one observation
    // whose event time fell on Nov 30 but which Langfuse ingested on
    // Dec 1, and one Topics facet result, which has no event-time view
    // at all.  The usage total must be the ledger's 6, not the sum's 4.
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-02T00:30:00.000Z"));
    const fetchMock = vi.fn().mockImplementation((url: unknown) => {
      const query = queryFromUrl(url);
      const responses: Record<string, unknown> = {
        traces: { data: [{ count_count: 1 }] },
        observations: {
          data: [{ count_count: 2, sum_totalCost: "0.5" }],
        },
        "scores-numeric": { data: [{ count_count: 1 }] },
        "scores-categorical": { data: [] },
        "billable-units": billableRows({
          trace: 1,
          observation: 3,
          score: 1,
          topicFacetSummary: 1,
        }),
      };
      const key = isTraceCountQuery(query) ? "traces" : String(query.view);
      return Promise.resolve(jsonResponse(responses[key]));
    });
    vi.stubGlobal("fetch", fetchMock);

    const result = await fetchUsage("pk-live", { secretKey: "sk-live" });

    expect(result.totalRequests).toBe(6);
    expect(result.rawData).toMatchObject({
      billableUnitCount: 6,
      billableUnitCounts: {
        traces: 1,
        observations: 3,
        scores: 1,
        facetResults: 1,
      },
      unitCounts: {
        traces: 1,
        observations: 2,
        numericScores: 1,
        categoricalScores: 0,
      },
      trackedLlmCostUsd: 0.5,
    });
    for (const query of fetchMock.mock.calls.map(([url]) =>
      queryFromUrl(url)
    )) {
      expect(query.fromTimestamp).toBe("2026-12-01T00:00:00.000Z");
      expect(query.toTimestamp).toBe("2026-12-02T00:30:00.000Z");
    }
  });

  it("keeps missing underlying-model cost diagnostic instead of treating it as Langfuse $0", async () => {
    const fetchMock = vi.fn().mockImplementation((url: unknown) => {
      const query = queryFromUrl(url);
      if (query.view === "billable-units") {
        return Promise.resolve(
          jsonResponse(
            billableRows({
              trace: 1,
              observation: 2,
              score: 2,
              topicFacetSummary: 1,
            })
          )
        );
      }
      return Promise.resolve(
        jsonResponse({
          data: [
            String(query.view) === "observations" && !isTraceCountQuery(query)
              ? { count_count: 2, sum_totalCost: null }
              : { count_count: 1 },
          ],
        })
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    const result = await fetchUsage("pk-live", { secretKey: "sk-live" });

    expect(result.totalRequests).toBe(6);
    expect(result.totalCost).toBeNull();
    expect(result.rawData).toMatchObject({
      trackedLlmCostUsd: null,
      trackedLlmCostCoverage: "unknown",
    });
  });

  it("fails the authoritative usage sync when any metrics view fails", async () => {
    const fetchMock = vi.fn().mockImplementation((url: unknown) => {
      const query = queryFromUrl(url);
      if (query.view === "scores-categorical") {
        return Promise.resolve(jsonResponse({ message: "forbidden" }, 403));
      }
      if (query.view === "billable-units") {
        return Promise.resolve(
          jsonResponse(billableRows({ trace: 1, observation: 1 }))
        );
      }
      return Promise.resolve(
        jsonResponse({
          data: [
            query.view === "observations"
              ? { count_count: 1, sum_totalCost: 0 }
              : { count_count: 1 },
          ],
        })
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    const error = await fetchUsage("pk-live", { secretKey: "sk-live" }).catch(
      (caught: unknown) => caught
    );

    expect(error).toBeInstanceOf(AdapterError);
    expect(error).toMatchObject({ code: "HTTP_ERROR", status: 403 });
  });

  it("fails the sync when the billable-units view fails instead of falling back to the event-time sum", async () => {
    const fetchMock = vi.fn().mockImplementation((url: unknown) => {
      const query = queryFromUrl(url);
      if (query.view === "billable-units") {
        return Promise.resolve(jsonResponse({ message: "forbidden" }, 403));
      }
      return Promise.resolve(
        jsonResponse({
          data: [
            query.view === "observations" && !isTraceCountQuery(query)
              ? { count_count: 1, sum_totalCost: 0 }
              : { count_count: 1 },
          ],
        })
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    const error = await fetchUsage("pk-live", { secretKey: "sk-live" }).catch(
      (caught: unknown) => caught
    );

    expect(error).toBeInstanceOf(AdapterError);
    expect(error).toMatchObject({ code: "HTTP_ERROR", status: 403 });
  });
});
