import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Prisma } from "@prisma/client";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setupPrismaSqliteTestDb } from "./setup-test-db";
import { DERIVED_ANALYTICS_TOKEN_SOURCE_APPS } from "../subscription-analytics";

// The seat-token scan used to run inside the parent process as a paged
// $queryRaw loop.  Prisma 7 drives SQLite synchronously on the Node main
// thread, so a month of seat-token rows blocked HTTP requests and the
// scheduler for many seconds at a time: the host watchdog saw /api/health
// miss its twelve second budget and restarted the app.  The scan now runs in
// the same short-lived read-only child the other large aggregates use, and
// this file proves the child returns exactly what the parent used to build.

let dbPath: string;
let prisma: typeof import("@/lib/prisma").prisma;
let querySqliteUsageAggregate: typeof import("@/lib/sqlite-usage-aggregates").querySqliteUsageAggregate;

beforeAll(async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "analytics-token-aggregate-"));
  dbPath = path.join(directory, "test.db");
  process.env.DATABASE_URL = `file:${dbPath}`;
  process.env.ENCRYPTION_KEY = "46".repeat(32);
  setupPrismaSqliteTestDb(dbPath);
  ({ prisma } = await import("@/lib/prisma"));
  ({ querySqliteUsageAggregate } = await import("@/lib/sqlite-usage-aggregates"));
}, 60_000);

afterAll(async () => {
  await prisma?.$disconnect();
  if (dbPath && fs.existsSync(dbPath)) {
    fs.rmSync(path.dirname(dbPath), { recursive: true, force: true });
  }
});

beforeEach(async () => {
  vi.restoreAllMocks();
  await prisma.externalUsageEvent.deleteMany();
});

const SINCE = new Date("2026-10-01T00:00:00.000Z");
const UNTIL = new Date("2026-10-05T00:00:00.000Z");

let seq = 0;
function tokenEvent(overrides: Record<string, unknown> = {}) {
  seq += 1;
  return {
    id: `analytics-token-${seq}`,
    idempotencyKey: `analytics-token-${seq}`,
    sourceApp: "openai-codex",
    provider: "openai",
    service: "codex-cli",
    metricType: "usage",
    unit: "token",
    label: "token:input",
    keyRef: "gpt-4o-mini",
    quantity: 1_000,
    billingMode: "estimated",
    confidence: "estimated",
    occurredAt: new Date("2026-10-03T10:00:00.000Z"),
    ...overrides,
  };
}

function groupKey(row: {
  sourceApp: string;
  provider: string;
  service: string | null;
  keyRef: string | null;
  label: string | null;
}) {
  return JSON.stringify([row.sourceApp, row.provider, row.service, row.keyRef, row.label]);
}

describe("seat-token aggregate child", () => {
  it("keeps the child's source-app list identical to the parent's derived-analytics list", () => {
    const script = fs.readFileSync(
      path.join(process.cwd(), "scripts", "query-sqlite-usage-aggregate.mjs"),
      "utf8"
    );
    const match = script.match(/const ANALYTICS_TOKEN_SOURCE_APPS = \[([\s\S]*?)\];/);
    expect(match).not.toBeNull();
    const childApps = Array.from(match![1].matchAll(/"([^"]+)"/g)).map((m) => m[1]);
    expect(childApps).toEqual(Array.from(DERIVED_ANALYTICS_TOKEN_SOURCE_APPS));
  });

  it("returns the same per-group token totals the in-process scan built", async () => {
    await prisma.externalUsageEvent.createMany({
      data: [
        tokenEvent({ quantity: 1_000 }),
        tokenEvent({ quantity: 500 }),
        tokenEvent({ label: "token:output", quantity: 250 }),
        tokenEvent({ keyRef: "gpt-4o", quantity: 100 }),
        // A seat that is not priced as an API-equivalent estimate stays out.
        tokenEvent({
          sourceApp: "claude-code",
          provider: "anthropic",
          service: "claude-code",
          quantity: 9_999,
        }),
        // A cost row is not a token row.
        tokenEvent({ metricType: "cost", unit: null, quantity: null }),
      ],
    });

    const child = await querySqliteUsageAggregate<
      Array<{
        sourceApp: string;
        provider: string;
        service: string | null;
        keyRef: string | null;
        label: string | null;
        quantity: number;
      }>
    >("analytics-tokens", SINCE, UNTIL);

    const legacy = await prisma.$queryRaw<
      Array<{
        sourceApp: string;
        provider: string;
        service: string | null;
        keyRef: string | null;
        label: string | null;
        quantity: number;
      }>
    >(Prisma.sql`
      SELECT "sourceApp", "provider", "service", "keyRef", "label",
        COALESCE(SUM("quantity"), 0) AS "quantity"
      FROM "ExternalUsageEvent"
      WHERE "occurredAt" >= ${SINCE.toISOString()}
        AND "occurredAt" <= ${UNTIL.toISOString()}
        AND "metricType" = 'usage' AND "unit" = 'token'
        AND "sourceApp" IN (${Prisma.join(DERIVED_ANALYTICS_TOKEN_SOURCE_APPS)})
      GROUP BY "sourceApp", "provider", "service", "keyRef", "label"
    `);

    const childByKey = new Map(child.map((row) => [groupKey(row), row.quantity]));
    expect(childByKey.size).toBe(legacy.length);
    for (const row of legacy) {
      expect(childByKey.get(groupKey(row))).toBeCloseTo(Number(row.quantity), 6);
    }
    // Claude stays exact and priced, so it never appears in this aggregate.
    expect(
      childByKey.has(
        groupKey({
          sourceApp: "claude-code",
          provider: "anthropic",
          service: "claude-code",
          keyRef: "gpt-4o-mini",
          label: "token:input",
        })
      )
    ).toBe(false);
  });

  it("reads the seat tokens through the child instead of an in-process scan", () => {
    const source = fs.readFileSync(
      path.join(process.cwd(), "src", "lib", "external-usage-events.ts"),
      "utf8"
    );
    expect(source).toContain('"analytics-tokens"');
    // The old paged scan carried its own SQL inline; it is gone.
    expect(source).not.toContain(`"unit" = 'token'`);
  });

  it("still prices the seat tokens as an API-equivalent estimate", async () => {
    await prisma.externalUsageEvent.createMany({
      data: [tokenEvent({ quantity: 1_000_000 })],
    });

    const { sumMonthToDateExternalCostByProvider } = await import(
      "../external-usage-events"
    );
    const byProvider = await sumMonthToDateExternalCostByProvider(SINCE, SINCE, UNTIL);
    const openai = byProvider.get("openai");
    // gpt-4o-mini input is 1.5e-07 per token in the bundled catalog, so
    // 1,000,000 input tokens are an API-equivalent estimate of 0.15 USD.
    expect(openai?.estimatedApiEquivalentUsd).toBeCloseTo(0.15, 8);
    // The estimate is never cash.
    expect(openai?.usagePushed).toBe(0);
  });
});
