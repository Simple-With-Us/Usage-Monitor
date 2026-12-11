import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// CC-237 seq 548 fixture: the Muse Assist pair in its persisted shape, driven
// through the REAL Prisma 7 / better-sqlite3 adapter and the loader's raw
// window query — not a mocked $queryRaw.  Jet's hypothesis: the SQL CASE
// yields an integer, but if the driver hands it back as a BigInt (1n), the
// loader's `row.isConfirmation === 1` check misclassifies every ranked
// confirmation as a measurement, the confirmation array comes back empty,
// and no confirmedAt is ever stamped — while the fallback path (in-memory
// metadata check) classifies correctly.

const holder = vi.hoisted(() => ({
  client: null as any,
}));

vi.mock("@/lib/prisma", () => ({
  prisma: new Proxy(
    {},
    {
      get: (_target, prop) => holder.client?.[prop],
    },
  ),
}));
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));

import type { PrismaClient } from "@prisma/client";

import { createPrismaClient } from "@/lib/create-prisma-client";
import { loadLatestQuotaWindowEvents } from "@/lib/quota-events-loader";
import { setupPrismaSqliteTestDb } from "./setup-test-db";

const PLAN = "The user is on the Power subscription";
const SINCE = new Date("2026-12-01T00:00:00.000Z");
const CONFIRMED_AT = "2026-12-10T23:55:00.000Z";

let dir: string;
let realClient: PrismaClient;

function measurementMeta(bucketId: string, quotaWindow: string, resetAt: string | null) {
  return {
    bucketId,
    quotaWindow,
    resetAt,
    planType: PLAN,
    source: "subscription-status-cli",
    _producerInstanceId: "htch-runtime",
  };
}

function confirmationMeta(
  bucketId: string,
  quotaWindow: string,
  confirmedCredits: number,
  confirmedResetAt: string | null,
) {
  return {
    ...measurementMeta(bucketId, quotaWindow, confirmedResetAt),
    confirmation: true,
    confirmedCredits,
    confirmedResetAt,
    confirmedPlanType: PLAN,
  };
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "um-quota-driver-fixture-"));
  const dbPath = join(dir, "fixture.db");
  setupPrismaSqliteTestDb(dbPath);
  process.env.DATABASE_URL = `file:${dbPath}`;
  realClient = createPrismaClient();
  holder.client = realClient;

  const base = {
    sourceApp: "muse-usage-collector",
    provider: "muse",
    service: "muse",
    metricType: "quota",
    limit: 100,
  };
  await realClient.externalUsageEvent.createMany({
    data: [
      {
        ...base,
        id: "fixture-weekly-measure",
        idempotencyKey: "fixture-weekly-measure",
        label: "Weekly",
        credits: 93,
        occurredAt: new Date("2026-12-10T22:40:50.437Z"),
        metadata: measurementMeta("muse:free-weekly", "weekly", "2026-12-17T01:18:00.000Z"),
      },
      {
        ...base,
        id: "fixture-extra-measure",
        idempotencyKey: "fixture-extra-measure",
        label: "Additional tokens",
        credits: 81,
        occurredAt: new Date("2026-12-08T11:40:00.000Z"),
        metadata: measurementMeta("muse:additional-tokens", "balance", null),
      },
      {
        ...base,
        id: "fixture-weekly-confirm",
        idempotencyKey: "fixture-weekly-confirm",
        label: "Weekly",
        credits: null,
        occurredAt: new Date(CONFIRMED_AT),
        metadata: confirmationMeta("muse:free-weekly", "weekly", 93, "2026-12-17T01:18:00.000Z"),
      },
      {
        ...base,
        id: "fixture-extra-confirm",
        idempotencyKey: "fixture-extra-confirm",
        label: "Additional tokens",
        credits: null,
        occurredAt: new Date(CONFIRMED_AT),
        metadata: confirmationMeta("muse:additional-tokens", "balance", 81, null),
      },
      {
        // A confirmation with NO measurement anywhere: it must never
        // surface as a measurement (or at all) on either read path.
        ...base,
        id: "fixture-orphan-confirm",
        idempotencyKey: "fixture-orphan-confirm",
        label: "Orphan",
        credits: null,
        occurredAt: new Date(CONFIRMED_AT),
        metadata: confirmationMeta("muse:confirmation-only", "balance", 50, null),
      },
    ],
  });
});

afterAll(async () => {
  await realClient?.$disconnect();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe("CC-237 seq 548 — real Prisma/SQLite driver fixture", () => {
  it("records the runtime type the driver returns for the SQL CASE flag", async () => {
    const rows = await realClient.$queryRaw<Array<{ isConfirmation: unknown }>>`
      SELECT CASE WHEN json_extract("metadata", '$.confirmation') = 1 THEN 1 ELSE 0 END AS "isConfirmation"
      FROM "ExternalUsageEvent"
      WHERE "metricType" = 'quota'
    `;
    const types = rows.map((r) => typeof r.isConfirmation).sort();
    // Diagnostic surface for the lane record: types only, never values/ids.
    console.log("[fixture] isConfirmation driver types:", JSON.stringify(types));
    expect(rows).toHaveLength(5);
    // Every row's flag must be the integer 1 or 0 in SOME numeric form; the
    // loader verdict below is what this fixture exists to pin.
    for (const row of rows) {
      expect([0, 1]).toContain(Number(row.isConfirmation));
    }
  });

  it("primary path (raw window query): both confirmations attach, none becomes a measurement", async () => {
    holder.client = realClient;
    const rows = await loadLatestQuotaWindowEvents(SINCE);
    expect(rows).toHaveLength(2);
    const weekly = rows.find((r) => r.label === "Weekly");
    const extra = rows.find((r) => r.label === "Additional tokens");
    expect(weekly?.credits).toBe(93);
    expect(extra?.credits).toBe(81);
    expect(weekly?.confirmedAt).toBe(CONFIRMED_AT);
    expect(extra?.confirmedAt).toBe(CONFIRMED_AT);
    // No confirmation row leaked in as a measurement.
    expect(rows.every((r) => r.credits !== null)).toBe(true);
    expect(rows.some((r) => r.label === "Orphan")).toBe(false);
  });

  it("fallback path (bounded findMany): same classification and attach", async () => {
    holder.client = {
      $queryRaw: async () => {
        throw new Error("fixture: force fallback");
      },
      externalUsageEvent: realClient.externalUsageEvent,
    };
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const rows = await loadLatestQuotaWindowEvents(SINCE);
      expect(rows).toHaveLength(2);
      const weekly = rows.find((r) => r.label === "Weekly");
      const extra = rows.find((r) => r.label === "Additional tokens");
      expect(weekly?.confirmedAt).toBe(CONFIRMED_AT);
      expect(extra?.confirmedAt).toBe(CONFIRMED_AT);
      expect(rows.every((r) => r.credits !== null)).toBe(true);
      expect(rows.some((r) => r.label === "Orphan")).toBe(false);
    } finally {
      errorSpy.mockRestore();
      holder.client = realClient;
    }
  });
});
