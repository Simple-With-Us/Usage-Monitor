import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { setupPrismaSqliteTestDb } from "@/lib/__tests__/setup-test-db";

// Exercises the Codex api_request -> response.completed stitch against a
// REAL throwaway SQLite database (never the dev `data`/`dev.db`), not a
// mocked Prisma client.
//
// Codex reports one model call in two OTLP records: `codex.api_request` when
// the response headers arrive and `codex.sse_event` response.completed when
// the response ends.  They travel in separate batches, so the receiver can
// persist them in either order.  UM-1600: when the completion was stored
// first, the api_request that arrived later used to add a SECOND row for the
// same model call (one row with the tokens and no duration, one row with the
// duration and no tokens).  One model call is one AiRequest row either way.

let dbPath: string;
let prisma: typeof import("@/lib/prisma").prisma;
let persistAiRequests: typeof import("@/lib/ai-requests").persistAiRequests;
let mapOtlpLogsToAiRequests: typeof import("@/lib/otlp/ai-request-mapper").mapOtlpLogsToAiRequests;
let codexApiRequestPayload: typeof import("@/lib/otlp/__tests__/ai-request-fixtures").codexApiRequestPayload;
let codexCompletionPayload: typeof import("@/lib/otlp/__tests__/ai-request-fixtures").codexCompletionPayload;

const API_AT = Date.parse("2026-10-17T15:10:00.900Z");
const COMPLETION_AT = Date.parse("2026-10-17T15:10:06.000Z");
/** api_request 900 ms of headers, so the call started at 15:10:00.000. */
const TOTAL_MS = COMPLETION_AT - (API_AT - 900);

beforeAll(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-requests-db-test-"));
  dbPath = path.join(dir, "test.db");
  process.env.DATABASE_URL = `file:${dbPath}`;

  setupPrismaSqliteTestDb(dbPath);

  ({ persistAiRequests } = await import("@/lib/ai-requests"));
  ({ prisma } = await import("@/lib/prisma"));
  ({ mapOtlpLogsToAiRequests } = await import("@/lib/otlp/ai-request-mapper"));
  ({ codexApiRequestPayload, codexCompletionPayload } = await import(
    "@/lib/otlp/__tests__/ai-request-fixtures"
  ));
}, 60_000);

afterAll(async () => {
  await prisma?.$disconnect();
  if (dbPath && fs.existsSync(dbPath)) fs.rmSync(dbPath);
});

beforeEach(async () => {
  await prisma.aiRequest.deleteMany({ where: { harness: "codex" } });
});

function apiInputs() {
  return mapOtlpLogsToAiRequests(codexApiRequestPayload() as never).requests;
}

function completionInputs() {
  return mapOtlpLogsToAiRequests(codexCompletionPayload() as never).requests;
}

describe("codex api_request / response.completed stitch", () => {
  it("stitches a completion that was stored before its api_request into one row", async () => {
    const [completion] = completionInputs();
    const [api] = apiInputs();

    await persistAiRequests([completion]);
    expect(await prisma.aiRequest.count()).toBe(1);

    // The api_request arrives late and must join the completion's row.
    await persistAiRequests([api]);
    const rows = await prisma.aiRequest.findMany({ orderBy: { occurredAt: "asc" } });
    expect(rows).toHaveLength(1);
    expect(rows[0].outputTokens).toBe(1200);
    expect(rows[0].inputTokens).toBe(5000);
    expect(rows[0].ttftMs).toBe(1400);
    expect(rows[0].durationMs).toBe(TOTAL_MS);
  });

  it("stitches a completion that arrives after its api_request into one row", async () => {
    const [api] = apiInputs();
    const [completion] = completionInputs();

    await persistAiRequests([api]);
    expect(await prisma.aiRequest.count()).toBe(1);

    await persistAiRequests([completion]);
    const rows = await prisma.aiRequest.findMany();
    expect(rows).toHaveLength(1);
    expect(rows[0].outputTokens).toBe(1200);
    expect(rows[0].durationMs).toBe(TOTAL_MS);
  });

  it("treats a replayed completion as a duplicate, not a second row", async () => {
    const [api] = apiInputs();
    const [completion] = completionInputs();

    await persistAiRequests([api, completion]);
    const again = await persistAiRequests([api, completion]);
    expect(again.inserted).toBe(0);
    expect(again.merged).toBe(0);
    expect(await prisma.aiRequest.count()).toBe(1);
  });

  it("treats a redelivered api_request that already joined a completion as a duplicate", async () => {
    const [completion] = completionInputs();
    const [api] = apiInputs();

    // The completion was stored first and the api_request joined its row.
    await persistAiRequests([completion]);
    await persistAiRequests([api]);
    expect(await prisma.aiRequest.count()).toBe(1);

    // The exporter redelivers the same api_request.  It was never stored
    // under its own key, so without the key handover this added a second,
    // token-less row for the same model call.
    const again = await persistAiRequests([api]);
    expect(again.inserted).toBe(0);
    expect(again.merged).toBe(0);
    expect(await prisma.aiRequest.count()).toBe(1);

    const rows = await prisma.aiRequest.findMany();
    expect(rows[0].outputTokens).toBe(1200);
    expect(rows[0].durationMs).toBe(TOTAL_MS);
  });

  it("keeps two different calls in one conversation as two rows", async () => {
    const [api] = apiInputs();
    const [completion] = completionInputs();
    const secondApi = { ...api, dedupeKey: "codex|api|second-call", occurredAt: new Date(COMPLETION_AT + 1000) };
    const secondCompletion = {
      ...completion,
      dedupeKey: "codex|done|second-call",
      occurredAt: new Date(COMPLETION_AT + 5000),
    };

    await persistAiRequests([api, completion]);
    await persistAiRequests([secondApi, secondCompletion]);

    const rows = await prisma.aiRequest.findMany({ orderBy: { occurredAt: "asc" } });
    expect(rows).toHaveLength(2);
    expect(rows.every((row) => row.outputTokens === 1200)).toBe(true);
  });
});
