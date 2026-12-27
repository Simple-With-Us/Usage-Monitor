import { describe, it, expect } from "vitest";
import {
  geminiFlashPricingForDate,
  isGeminiFlashDatedModel,
  priceGeminiFlashUsageEvent,
  sumGeminiFlashDatedEvents,
  GEMINI_25_PRO_ROUTED_FROM_MS,
  GEMINI_FLASH_DOUBLED_FROM_MS,
} from "../pricing/gemini-flash-dated";
import { getModelPricing, resolvePricingKey } from "../pricing/model-pricing";

// Gemini 3.6 / 3.8 Flash Standard schedule (USD per 1M tokens, Google
// pricing page, Dec 26, 2026): input $0.75, output $3.75, cached input
// $0.075 through Dec 31, 2026; every rate doubles from Jan 1, 2027.
// gemini-3.7-flash is deprecated and routes to 3.8 Flash; gemini-2.5-pro
// routes to 3.8 Flash from Dec 1, 2026 and keeps its last published
// rates before that.
const NOV_15 = new Date("2026-11-15T12:00:00Z");
const NOV_30_END = new Date("2026-11-30T23:59:59Z");
const DEC_1_START = new Date("2026-12-01T00:00:00Z");
const DEC_15 = new Date("2026-12-15T12:00:00Z");
const DEC_31_END = new Date("2026-12-31T23:59:59Z");
const JAN_1_START = new Date("2027-01-01T00:00:00Z");
const JAN_15_2027 = new Date("2027-01-15T12:00:00Z");

describe("isGeminiFlashDatedModel", () => {
  it("matches the schedule's ids bare, prefixed, and with the batch marker", () => {
    expect(isGeminiFlashDatedModel("gemini-3.8-flash")).toBe(true);
    expect(isGeminiFlashDatedModel("gemini-3.6-flash")).toBe(true);
    expect(isGeminiFlashDatedModel("gemini-3.7-flash")).toBe(true);
    expect(isGeminiFlashDatedModel("gemini-3.7-flash:batch")).toBe(true);
    expect(isGeminiFlashDatedModel("gemini-2.5-pro")).toBe(true);
    expect(isGeminiFlashDatedModel("google/gemini-3.7-flash")).toBe(true);
    expect(isGeminiFlashDatedModel("gemini/gemini-2.5-pro")).toBe(true);
  });

  it("does not match Gemini 4 or other models", () => {
    expect(isGeminiFlashDatedModel("gemini-4-carbon")).toBe(false);
    expect(isGeminiFlashDatedModel("gemini-2.5-flash")).toBe(false);
    expect(isGeminiFlashDatedModel("")).toBe(false);
  });
});

describe("geminiFlashPricingForDate", () => {
  it("prices the current schedule through Dec 31, 2026", () => {
    for (const model of ["gemini-3.8-flash", "gemini-3.6-flash", "gemini-3.7-flash"]) {
      const entry = geminiFlashPricingForDate(model, DEC_15);
      expect(entry?.input_cost_per_token).toBeCloseTo(0.75e-6, 12);
      expect(entry?.output_cost_per_token).toBeCloseTo(3.75e-6, 12);
      expect(entry?.cache_read_input_token_cost).toBeCloseTo(0.075e-6, 12);
      // No published per-token cache-write rate on this schedule.
      expect(entry?.cache_creation_input_token_cost).toBeUndefined();
    }
  });

  it("doubles every rate at the Jan 1, 2027 UTC boundary", () => {
    expect(GEMINI_FLASH_DOUBLED_FROM_MS).toBe(Date.UTC(2027, 0, 1));
    expect(geminiFlashPricingForDate("gemini-3.8-flash", DEC_31_END)?.input_cost_per_token).toBeCloseTo(0.75e-6, 12);
    expect(geminiFlashPricingForDate("gemini-3.8-flash", JAN_1_START)?.input_cost_per_token).toBeCloseTo(1.5e-6, 12);
    expect(geminiFlashPricingForDate("gemini-3.8-flash", JAN_15_2027)?.cache_read_input_token_cost).toBeCloseTo(0.15e-6, 12);
  });

  it("prices the batch marker at half the Standard schedule", () => {
    const entry = geminiFlashPricingForDate("gemini-3.7-flash:batch", DEC_15);
    expect(entry?.input_cost_per_token).toBeCloseTo(0.375e-6, 12);
    expect(entry?.output_cost_per_token).toBeCloseTo(1.875e-6, 12);
    expect(entry?.cache_read_input_token_cost).toBeCloseTo(0.0375e-6, 12);
    expect(geminiFlashPricingForDate("gemini-3.7-flash:batch", JAN_15_2027)?.input_cost_per_token).toBeCloseTo(0.75e-6, 12);
  });

  it("keeps gemini-2.5-pro on its legacy rates before Dec 1, 2026", () => {
    expect(GEMINI_25_PRO_ROUTED_FROM_MS).toBe(Date.UTC(2026, 11, 1));
    const entry = geminiFlashPricingForDate("gemini-2.5-pro", NOV_15);
    expect(entry?.input_cost_per_token).toBeCloseTo(1.25e-6, 12);
    expect(entry?.output_cost_per_token).toBeCloseTo(5e-6, 12);
    expect(entry?.cache_read_input_token_cost).toBeCloseTo(0.3125e-6, 12);
    expect(entry?.cache_creation_input_token_cost).toBeCloseTo(0.125e-6, 12);
    expect(geminiFlashPricingForDate("gemini-2.5-pro", NOV_30_END)?.input_cost_per_token).toBeCloseTo(1.25e-6, 12);
  });

  it("routes gemini-2.5-pro to the 3.8 Flash schedule from Dec 1, 2026", () => {
    const entry = geminiFlashPricingForDate("gemini-2.5-pro", DEC_1_START);
    expect(entry?.input_cost_per_token).toBeCloseTo(0.75e-6, 12);
    expect(entry?.cache_read_input_token_cost).toBeCloseTo(0.075e-6, 12);
    expect(geminiFlashPricingForDate("gemini-2.5-pro", JAN_15_2027)?.input_cost_per_token).toBeCloseTo(1.5e-6, 12);
  });

  it("returns null for other models and invalid dates", () => {
    expect(geminiFlashPricingForDate("gemini-4-carbon", DEC_15)).toBeNull();
    expect(geminiFlashPricingForDate("gemini-3.8-flash", new Date("not-a-date"))).toBeNull();
  });
});

describe("priceGeminiFlashUsageEvent", () => {
  it("prices 1M of each token type at $4.575 in December and $9.15 in January", () => {
    for (const [date, expected] of [
      [DEC_15, 4.575],
      [JAN_15_2027, 9.15],
    ] as const) {
      const sum = sumGeminiFlashDatedEvents([
        { model: "gemini-3.7-flash", occurredAt: date, label: "token:input", quantity: 1_000_000 },
        { model: "gemini-3.7-flash", occurredAt: date, label: "token:output", quantity: 1_000_000 },
        { model: "gemini-3.7-flash", occurredAt: date, label: "token:cacheRead", quantity: 1_000_000 },
      ]);
      expect(sum.complete).toBe(true);
      expect(sum.costUsd).toBeCloseTo(expected, 6);
    }
  });

  it("splits a sum across the Jan 1 boundary by each event's own date", () => {
    const sum = sumGeminiFlashDatedEvents([
      { model: "gemini-3.8-flash", occurredAt: DEC_15, label: "token:cacheRead", quantity: 1_000_000 },
      { model: "gemini-3.8-flash", occurredAt: JAN_15_2027, label: "token:cacheRead", quantity: 1_000_000 },
    ]);
    // $0.075 of December cache reads + $0.15 of January cache reads.
    expect(sum.costUsd).toBeCloseTo(0.225, 6);
    expect(sum.seenQuantity).toBe(2_000_000);
  });

  it("prices cache-creation at the input rate, incomplete, on the current schedule", () => {
    const priced = priceGeminiFlashUsageEvent({
      model: "gemini-3.8-flash",
      occurredAt: DEC_15,
      label: "token:cacheCreation",
      quantity: 1_000_000,
    });
    expect(priced?.complete).toBe(false);
    expect(priced?.costUsd).toBeCloseTo(0.75, 6);
  });

  it("prices legacy-period 2.5 Pro cache-creation at its published rate, complete", () => {
    const priced = priceGeminiFlashUsageEvent({
      model: "gemini-2.5-pro",
      occurredAt: NOV_15,
      label: "token:cacheCreation",
      quantity: 1_000_000,
    });
    expect(priced?.complete).toBe(true);
    expect(priced?.costUsd).toBeCloseTo(0.125, 6);
  });

  it("ignores other models and empty quantities", () => {
    expect(
      priceGeminiFlashUsageEvent({
        model: "gemini-4-carbon",
        occurredAt: DEC_15,
        label: "token:input",
        quantity: 100,
      }),
    ).toBeNull();
    expect(
      priceGeminiFlashUsageEvent({
        model: "gemini-3.8-flash",
        occurredAt: DEC_15,
        label: "token:input",
        quantity: 0,
      }),
    ).toEqual({ costUsd: 0, complete: true, seenQuantity: 0 });
  });
});

describe("flat catalog lookup", () => {
  it("does not apply a flat Flash catalog rate without an event date", () => {
    expect(resolvePricingKey("gemini-3.7-flash")).toBeNull();
    expect(resolvePricingKey("gemini-3.6-flash")).toBeNull();
    expect(resolvePricingKey("gemini-3.8-flash")).toBeNull();
    expect(resolvePricingKey("gemini-2.5-pro")).toBeNull();
    expect(getModelPricing("google/gemini-3.7-flash")).toBeNull();
  });
});
