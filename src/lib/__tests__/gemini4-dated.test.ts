import { describe, it, expect } from "vitest";
import {
  gemini4CacheWritePerMillion,
  gemini4PricingForDate,
  gemini4RatePeriod,
  isGemini4DatedModel,
  priceGemini4UsageEvent,
  projectGemini4CacheCostUsd,
  sumGemini4DatedEvents,
  GEMINI_4_CACHE_WRITE_FROM_MS,
} from "../pricing/gemini4-dated";
import { getModelPricing, resolvePricingKey } from "../pricing/model-pricing";

// Gemini 4 Argon / Carbon introductory rates run through Nov 30, 2026 and
// double on Dec 1, 2026 (input $2 -> $4, output $10 -> $20, cached input
// $0.10 -> $0.20 per 1M tokens).  Neon ($3 / $15 / $0.15), Hydrogen and
// Helium ($1.50 / $7.50 / $0.075) carry a single published Standard
// schedule.  The LiteLLM snapshot holds only the introductory Argon
// rates and no rows for the other models, so all of them are priced per
// event from occurredAt and the flat lookup stays null.
//
// Cache writes: no surcharge through Jan 11, 2027 (written tokens bill at
// the base input rate); from Jan 12, 2027 they cost 1.25x the base input
// rate on all Gemini 4 models (Google release notes, Dec 11, 2026).
const NOV_15 = new Date("2026-11-15T12:00:00Z");
const NOV_30_END = new Date("2026-11-30T23:59:59Z");
const DEC_1_START = new Date("2026-12-01T00:00:00Z");
const DEC_15 = new Date("2026-12-15T12:00:00Z");
const JAN_11_2027_END = new Date("2027-01-11T23:59:59Z");
const JAN_12_2027_START = new Date("2027-01-12T00:00:00Z");
const JAN_15_2027 = new Date("2027-01-15T12:00:00Z");

describe("isGemini4DatedModel", () => {
  it("matches every Gemini 4 model bare and provider-prefixed", () => {
    expect(isGemini4DatedModel("gemini-4-argon")).toBe(true);
    expect(isGemini4DatedModel("gemini-4-carbon")).toBe(true);
    expect(isGemini4DatedModel("gemini-4-neon")).toBe(true);
    expect(isGemini4DatedModel("gemini-4-hydrogen")).toBe(true);
    expect(isGemini4DatedModel("gemini-helium")).toBe(true);
    expect(isGemini4DatedModel("gemini/gemini-4-argon")).toBe(true);
    expect(isGemini4DatedModel("vertex_ai/gemini-4-argon")).toBe(true);
    expect(isGemini4DatedModel("google/gemini-4-carbon")).toBe(true);
    expect(isGemini4DatedModel("google/gemini-4-neon")).toBe(true);
  });

  it("does not match other Gemini models or the cyber-permissive variant", () => {
    expect(isGemini4DatedModel("gemini-3.8-flash")).toBe(false);
    expect(isGemini4DatedModel("vertex_ai/gemini-4-argon-cyber-permissive")).toBe(false);
    expect(isGemini4DatedModel("")).toBe(false);
  });
});

describe("gemini4PricingForDate", () => {
  it("prices a November date at the introductory rates", () => {
    for (const model of ["gemini-4-argon", "gemini-4-carbon"]) {
      const entry = gemini4PricingForDate(model, NOV_15);
      expect(entry?.input_cost_per_token).toBeCloseTo(2e-6, 12);
      expect(entry?.output_cost_per_token).toBeCloseTo(1e-5, 12);
      expect(entry?.cache_read_input_token_cost).toBeCloseTo(1e-7, 12);
    }
  });

  it("prices a December date at the doubled rates", () => {
    for (const model of ["gemini-4-argon", "gemini-4-carbon"]) {
      const entry = gemini4PricingForDate(model, DEC_15);
      expect(entry?.input_cost_per_token).toBeCloseTo(4e-6, 12);
      expect(entry?.output_cost_per_token).toBeCloseTo(2e-5, 12);
      expect(entry?.cache_read_input_token_cost).toBeCloseTo(2e-7, 12);
    }
  });

  it("turns at the Dec 1, 2026 UTC boundary", () => {
    expect(gemini4RatePeriod(NOV_30_END)).toBe("introductory");
    expect(gemini4RatePeriod(DEC_1_START)).toBe("doubled");
    expect(gemini4PricingForDate("gemini-4-argon", NOV_30_END)?.input_cost_per_token).toBeCloseTo(2e-6, 12);
    expect(gemini4PricingForDate("gemini-4-argon", DEC_1_START)?.input_cost_per_token).toBeCloseTo(4e-6, 12);
  });

  it("prices Neon, Hydrogen, and Helium at their single published schedules", () => {
    const neon = gemini4PricingForDate("gemini-4-neon", DEC_15);
    expect(neon?.input_cost_per_token).toBeCloseTo(3e-6, 12);
    expect(neon?.output_cost_per_token).toBeCloseTo(15e-6, 12);
    expect(neon?.cache_read_input_token_cost).toBeCloseTo(0.15e-6, 12);
    for (const model of ["gemini-4-hydrogen", "gemini-helium"]) {
      const entry = gemini4PricingForDate(model, DEC_15);
      expect(entry?.input_cost_per_token).toBeCloseTo(1.5e-6, 12);
      expect(entry?.output_cost_per_token).toBeCloseTo(7.5e-6, 12);
      expect(entry?.cache_read_input_token_cost).toBeCloseTo(0.075e-6, 12);
    }
    // No earlier period is published for these models: a November date
    // prices at the same schedule.
    expect(gemini4PricingForDate("gemini-4-neon", NOV_15)?.input_cost_per_token).toBeCloseTo(3e-6, 12);
  });

  it("returns null for other models and invalid dates", () => {
    expect(gemini4PricingForDate("gemini-3.8-flash", NOV_15)).toBeNull();
    expect(gemini4PricingForDate("gemini-4-argon", new Date("not-a-date"))).toBeNull();
  });
});

describe("cache writes (Jan 12, 2027 rule)", () => {
  it("bills writes at the base input rate through Jan 11, 2027", () => {
    expect(gemini4CacheWritePerMillion("gemini-4-carbon", DEC_15)).toBeCloseTo(4, 9);
    expect(gemini4CacheWritePerMillion("gemini-4-carbon", JAN_11_2027_END)).toBeCloseTo(4, 9);
    expect(gemini4CacheWritePerMillion("gemini-4-neon", DEC_15)).toBeCloseTo(3, 9);
    expect(gemini4CacheWritePerMillion("gemini-4-hydrogen", DEC_15)).toBeCloseTo(1.5, 9);
  });

  it("bills writes at 1.25x the base input rate from Jan 12, 2027", () => {
    expect(GEMINI_4_CACHE_WRITE_FROM_MS).toBe(Date.UTC(2027, 0, 12));
    expect(gemini4CacheWritePerMillion("gemini-4-carbon", JAN_12_2027_START)).toBeCloseTo(5, 9);
    expect(gemini4CacheWritePerMillion("gemini-4-carbon", JAN_15_2027)).toBeCloseTo(5, 9);
    expect(gemini4CacheWritePerMillion("gemini-4-neon", JAN_15_2027)).toBeCloseTo(3.75, 9);
    expect(gemini4CacheWritePerMillion("gemini-4-hydrogen", JAN_15_2027)).toBeCloseTo(1.875, 9);
    expect(gemini4CacheWritePerMillion("gemini-helium", JAN_15_2027)).toBeCloseTo(1.875, 9);
    // November writes on the two-period models use the November input rate.
    expect(gemini4CacheWritePerMillion("gemini-4-carbon", NOV_15)).toBeCloseTo(2, 9);
  });

  it("carries the dated write rate on the pricing entry", () => {
    expect(
      gemini4PricingForDate("gemini-4-carbon", DEC_15)?.cache_creation_input_token_cost,
    ).toBeCloseTo(4e-6, 12);
    expect(
      gemini4PricingForDate("gemini-4-carbon", JAN_15_2027)?.cache_creation_input_token_cost,
    ).toBeCloseTo(5e-6, 12);
    expect(
      gemini4PricingForDate("gemini-4-neon", JAN_15_2027)?.cache_creation_input_token_cost,
    ).toBeCloseTo(3.75e-6, 12);
  });

  it("prices a cache-creation event at the write treatment, complete", () => {
    const before = priceGemini4UsageEvent({
      model: "gemini-4-carbon",
      occurredAt: DEC_15,
      label: "token:cacheCreation",
      quantity: 1_000_000,
    });
    expect(before?.complete).toBe(true);
    expect(before?.costUsd).toBeCloseTo(4, 6);
    const after = priceGemini4UsageEvent({
      model: "gemini-4-carbon",
      occurredAt: JAN_15_2027,
      label: "token:cacheCreation",
      quantity: 1_000_000,
    });
    expect(after?.complete).toBe(true);
    expect(after?.costUsd).toBeCloseTo(5, 6);
  });
});

describe("priceGemini4UsageEvent", () => {
  it("prices 1M of each token type at $12.10 in November and $24.20 in December", () => {
    for (const [date, expected] of [
      [NOV_15, 12.1],
      [DEC_15, 24.2],
    ] as const) {
      const sum = sumGemini4DatedEvents([
        { model: "gemini-4-argon", occurredAt: date, label: "token:input", quantity: 1_000_000 },
        { model: "gemini-4-argon", occurredAt: date, label: "token:output", quantity: 1_000_000 },
        { model: "gemini-4-argon", occurredAt: date, label: "token:cacheRead", quantity: 1_000_000 },
      ]);
      expect(sum.complete).toBe(true);
      expect(sum.costUsd).toBeCloseTo(expected, 6);
    }
  });

  it("splits a sum across the Dec 1 boundary by each event's own date", () => {
    const sum = sumGemini4DatedEvents([
      { model: "gemini-4-carbon", occurredAt: NOV_15, label: "token:input", quantity: 1_000_000 },
      { model: "gemini-4-carbon", occurredAt: DEC_15, label: "token:input", quantity: 1_000_000 },
    ]);
    // $2.00 of November input + $4.00 of December input.
    expect(sum.costUsd).toBeCloseTo(6, 6);
    expect(sum.seenQuantity).toBe(2_000_000);
  });

  it("ignores other models and empty quantities", () => {
    expect(
      priceGemini4UsageEvent({
        model: "claude-sonnet-4-5",
        occurredAt: NOV_15,
        label: "token:input",
        quantity: 100,
      }),
    ).toBeNull();
    expect(
      priceGemini4UsageEvent({
        model: "gemini-4-argon",
        occurredAt: NOV_15,
        label: "token:input",
        quantity: 0,
      }),
    ).toEqual({ costUsd: 0, complete: true, seenQuantity: 0 });
  });
});

describe("projectGemini4CacheCostUsd (five-minute read window)", () => {
  const SEED = new Date("2027-01-12T09:00:00Z");

  it("budgets no re-write for reads inside the window", () => {
    const projection = projectGemini4CacheCostUsd("gemini-4-carbon", 1_000_000, SEED, [
      { occurredAt: new Date("2027-01-12T09:03:00Z"), quantity: 1_000_000 },
      { occurredAt: new Date("2027-01-12T09:05:00Z"), quantity: 1_000_000 },
    ]);
    // One write at 1.25x ($5.00) + two reads at $0.20.
    expect(projection?.writes).toBe(1);
    expect(projection?.costUsd).toBeCloseTo(5.4, 6);
    expect(projection?.readTokens).toBe(2_000_000);
  });

  it("budgets a re-write for a read after the window runs out", () => {
    const projection = projectGemini4CacheCostUsd("gemini-4-carbon", 1_000_000, SEED, [
      { occurredAt: new Date("2027-01-12T09:03:00Z"), quantity: 1_000_000 },
      { occurredAt: new Date("2027-01-12T09:20:00Z"), quantity: 1_000_000 },
    ]);
    // Write $5.00 + read $0.20 + re-write $5.00 + read $0.20.
    expect(projection?.writes).toBe(2);
    expect(projection?.costUsd).toBeCloseTo(10.4, 6);
  });

  it("restarts the window from each re-write", () => {
    const projection = projectGemini4CacheCostUsd("gemini-4-neon", 1_000_000, SEED, [
      { occurredAt: new Date("2027-01-12T09:20:00Z"), quantity: 1_000_000 },
      { occurredAt: new Date("2027-01-12T09:24:00Z"), quantity: 1_000_000 },
    ]);
    // Neon writes are $3.75, reads $0.15: write + (re-write + read) + read.
    expect(projection?.writes).toBe(2);
    expect(projection?.costUsd).toBeCloseTo(3.75 + 3.75 + 0.15 + 0.15, 6);
  });

  it("returns null off-schedule and for a bad seed", () => {
    expect(projectGemini4CacheCostUsd("gemini-3.8-flash", 1_000_000, SEED, [])).toBeNull();
    expect(
      projectGemini4CacheCostUsd("gemini-4-carbon", 1_000_000, new Date("not-a-date"), []),
    ).toBeNull();
    expect(projectGemini4CacheCostUsd("gemini-4-carbon", 0, SEED, [])).toBeNull();
  });
});

describe("flat catalog lookup", () => {
  it("does not apply a flat Gemini 4 catalog rate without an event date", () => {
    expect(resolvePricingKey("gemini-4-argon")).toBeNull();
    expect(resolvePricingKey("gemini/gemini-4-argon")).toBeNull();
    expect(resolvePricingKey("vertex_ai/gemini-4-argon")).toBeNull();
    expect(resolvePricingKey("gemini-4-carbon")).toBeNull();
    expect(resolvePricingKey("gemini-4-neon")).toBeNull();
    expect(resolvePricingKey("gemini-helium")).toBeNull();
    expect(getModelPricing("gemini-4-argon")).toBeNull();
    expect(getModelPricing("google/gemini-4-carbon")).toBeNull();
  });

  it("leaves the cyber-permissive variant on its own snapshot row", () => {
    const variant = getModelPricing("vertex_ai/gemini-4-argon-cyber-permissive");
    expect(variant?.pricing.input_cost_per_token).toBeCloseTo(4e-6, 12);
    expect(variant?.pricing.output_cost_per_token).toBeCloseTo(2e-5, 12);
  });
});
