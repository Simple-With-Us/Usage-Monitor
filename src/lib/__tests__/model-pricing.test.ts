import { describe, it, expect } from "vitest";
import {
  deriveTokenCostUsd,
  getModelPricing,
  resolvePricingKey,
  PRICING_SNAPSHOT_META,
} from "../pricing/model-pricing";

describe("resolvePricingKey", () => {
  it("resolves bare catalog keys exactly", () => {
    expect(resolvePricingKey("claude-sonnet-4-5")).toBe("claude-sonnet-4-5");
  });

  it("resolves dated model variants directly present in the catalog", () => {
    expect(resolvePricingKey("claude-sonnet-4-5-20250929")).toBe("claude-sonnet-4-5-20250929");
  });

  it("strips provider prefixes progressively", () => {
    expect(resolvePricingKey("anthropic/claude-sonnet-4-5")).toBe("claude-sonnet-4-5");
    expect(resolvePricingKey("openrouter/anthropic/claude-sonnet-4-5")).toBe("claude-sonnet-4-5");
  });

  it("fuzzy-matches alias suffixes to the longest catalog prefix", () => {
    // e.g. a producer reports "claude-sonnet-4-5-latest"; the catalog only
    // lists the base and dated keys.
    expect(resolvePricingKey("claude-sonnet-4-5-latest")).toBe("claude-sonnet-4-5");
  });

  it("returns null for unknown models instead of guessing", () => {
    expect(resolvePricingKey("definitely-not-a-real-model-xyz")).toBeNull();
    expect(resolvePricingKey("")).toBeNull();
  });

  it("prices Grok Build model ids against xAI list rates without rewriting LiteLLM", () => {
    expect(resolvePricingKey("grok-4.6-build")).toBe("grok-4.6-build");
    expect(resolvePricingKey("xai/grok-4.5-build")).toBe("xai/grok-4.5-build");
    const grok46 = getModelPricing("grok-4.6-build");
    expect(grok46?.pricing.input_cost_per_token).toBeCloseTo(2e-6, 12);
    expect(grok46?.pricing.output_cost_per_token).toBeCloseTo(6e-6, 12);
    expect(grok46?.pricing.cache_read_input_token_cost).toBeCloseTo(5e-7, 12);
    const derived = deriveTokenCostUsd(grok46!.pricing, {
      input: 1_000_000,
      output: 1_000_000,
      cacheRead: 1_000_000,
    });
    expect(derived.complete).toBe(true);
    expect(derived.costUsd).toBeCloseTo(8.5, 6);
  });

  it("does not apply a flat Gemini Flash catalog rate without an event date", () => {
    // gemini-3.6 / 3.7 / 3.8 Flash and gemini-2.5-pro are effective-dated
    // (routing to 3.8 Flash; the schedule doubles on Jan 1, 2027) and are
    // priced per event in gemini-flash-dated.ts; see
    // gemini-flash-dated.test.ts for the dated assertions.
    expect(resolvePricingKey("gemini-3.7-flash")).toBeNull();
    expect(resolvePricingKey("google/gemini-3.7-flash")).toBeNull();
    expect(resolvePricingKey("google/gemini-3.7-flash:batch")).toBeNull();
    expect(resolvePricingKey("gemini-3.6-flash")).toBeNull();
    expect(resolvePricingKey("gemini-3.8-flash")).toBeNull();
    expect(resolvePricingKey("gemini-2.5-pro")).toBeNull();
    expect(getModelPricing("gemini-2.5-pro")).toBeNull();
  });

  it("prices GPT-6 Astra at official OpenAI API-equivalent rates", () => {
    const astra = getModelPricing("gpt-6-astra");
    expect(astra?.pricing.input_cost_per_token).toBeCloseTo(10e-6, 12);
    expect(astra?.pricing.cache_read_input_token_cost).toBeCloseTo(1e-6, 12);
    expect(astra?.pricing.output_cost_per_token).toBeCloseTo(50e-6, 12);
    const derived = deriveTokenCostUsd(astra!.pricing, {
      input: 1_000_000,
      cacheRead: 1_000_000,
      output: 1_000_000,
    });
    expect(derived.costUsd).toBeCloseTo(61, 6);
  });

  it("prices the current Codex standard models and leaves Spark unknown", () => {
    const cases = [
      ["gpt-5.6-luna", 0.2e-6, 0.02e-6, 1.2e-6],
      ["gpt-5.6-terra", 2e-6, 0.2e-6, 12e-6],
      ["gpt-5.6-sol", 5e-6, 0.5e-6, 20e-6],
    ] as const;
    for (const [model, input, cacheRead, output] of cases) {
      const pricing = getModelPricing(model)?.pricing;
      expect(pricing?.input_cost_per_token).toBeCloseTo(input, 12);
      expect(pricing?.cache_read_input_token_cost).toBeCloseTo(cacheRead, 12);
      expect(pricing?.output_cost_per_token).toBeCloseTo(output, 12);
    }
    expect(resolvePricingKey("gpt-5.3-codex-spark")).toBeNull();
  });

  it("prices OpenAI cache writes on the GPT-5.6+ overrides (1.25x / 2.5x input)", () => {
    // developers.openai.com prompt-caching guide, verified Dec 26, 2026:
    // GPT-5.6 and later bill cache writes at 1.25x input (30m TTL) and
    // 2.5x input (12h TTL, carried in the above_1hr bucket).  Before
    // this fix the overrides shadowed snapshot rows that already
    // carried the 1.25x write rate and dropped it entirely.
    const cases = [
      ["gpt-5.6-luna", 0.25e-6, 0.5e-6],
      ["gpt-5.6-terra", 2.5e-6, 5e-6],
      ["gpt-5.6-sol", 6.25e-6, 12.5e-6],
      ["gpt-6-astra", 12.5e-6, 25e-6],
    ] as const;
    for (const [model, write, writeLong] of cases) {
      const pricing = getModelPricing(model)?.pricing;
      expect(pricing?.cache_creation_input_token_cost).toBeCloseTo(write, 12);
      expect(pricing?.cache_creation_input_token_cost_above_1hr).toBeCloseTo(writeLong, 12);
    }
    const derived = deriveTokenCostUsd(getModelPricing("gpt-5.6-sol")!.pricing, {
      cacheCreation: 1_000_000,
      cacheCreation1h: 1_000_000,
    });
    expect(derived.complete).toBe(true);
    expect(derived.costUsd).toBeCloseTo(18.75, 6);
  });

  it("prices MiniMax M4 and M3.1-Flash at MiniMax list rates with no write charge", () => {
    // platform.minimax.io pricing overview (updated 2026-12-18): M4
    // $0.80 / $3.10 / $0.05 cached; M3.1-Flash $0.15 / $0.60 / $0.015
    // cached per 1M.  No cache-write rate is published for either.
    const m4 = getModelPricing("minimax-m4")?.pricing;
    expect(m4?.input_cost_per_token).toBeCloseTo(0.8e-6, 12);
    expect(m4?.output_cost_per_token).toBeCloseTo(3.1e-6, 12);
    expect(m4?.cache_read_input_token_cost).toBeCloseTo(0.05e-6, 12);
    expect(m4?.cache_creation_input_token_cost).toBeUndefined();
    const flash = getModelPricing("minimax/minimax-m3.1-flash")?.pricing;
    expect(flash?.input_cost_per_token).toBeCloseTo(0.15e-6, 12);
    expect(flash?.cache_read_input_token_cost).toBeCloseTo(0.015e-6, 12);
    expect(flash?.cache_creation_input_token_cost).toBeUndefined();
    // The plan-only preview id is a different model and stays unpriced.
    expect(resolvePricingKey("minimax-m3.1-flash-preview")).toBeNull();
  });

  it("prices Claude Opus 5 at Anthropic list rates (not retired Opus 4.1)", () => {
    const pricing = getModelPricing("claude-opus-5")?.pricing;
    expect(pricing?.input_cost_per_token).toBeCloseTo(5e-6, 12);
    expect(pricing?.output_cost_per_token).toBeCloseTo(25e-6, 12);
    expect(pricing?.cache_read_input_token_cost).toBeCloseTo(0.5e-6, 12);
    expect(pricing?.cache_creation_input_token_cost).toBeCloseTo(6.25e-6, 12);
    const derived = deriveTokenCostUsd(pricing!, {
      input: 1_000_000,
      output: 1_000_000,
      cacheRead: 1_000_000,
      cacheCreation: 1_000_000,
    });
    expect(derived.complete).toBe(true);
    expect(derived.costUsd).toBeCloseTo(36.75, 6);
  });

  it("prices Claude Opus 5.5 explicitly instead of fuzzy-matching Opus 5", () => {
    expect(resolvePricingKey("claude-opus-5-5")).toBe("claude-opus-5-5");
    expect(resolvePricingKey("claude-opus-5.5")).toBe("claude-opus-5-5");
    const pricing = getModelPricing("claude-opus-5-5")?.pricing;
    expect(pricing?.input_cost_per_token).toBeCloseTo(4e-6, 12);
    expect(pricing?.output_cost_per_token).toBeCloseTo(20e-6, 12);
    expect(pricing?.cache_read_input_token_cost).toBeCloseTo(0.2e-6, 12);
    expect(pricing?.cache_creation_input_token_cost).toBeCloseTo(5e-6, 12);
  });

  it("prices Claude Sonnet 5.5 explicitly", () => {
    expect(resolvePricingKey("claude-sonnet-5-5")).toBe("claude-sonnet-5-5");
    const pricing = getModelPricing("claude-sonnet-5-5")?.pricing;
    expect(pricing?.input_cost_per_token).toBeCloseTo(2e-6, 12);
    expect(pricing?.cache_read_input_token_cost).toBeCloseTo(0.1e-6, 12);
    expect(pricing?.output_cost_per_token).toBeCloseTo(10e-6, 12);
    expect(pricing?.cache_creation_input_token_cost).toBeCloseTo(2.5e-6, 12);
  });

  it("prices Claude Sonnet 5 with 5m cache-write rate", () => {
    const pricing = getModelPricing("claude-sonnet-5")?.pricing;
    expect(pricing?.input_cost_per_token).toBeCloseTo(2e-6, 12);
    expect(pricing?.cache_read_input_token_cost).toBeCloseTo(0.2e-6, 12);
    expect(pricing?.output_cost_per_token).toBeCloseTo(10e-6, 12);
    expect(pricing?.cache_creation_input_token_cost).toBeCloseTo(2.5e-6, 12);
  });

  it("prices grok-4.7 at xAI list rates", () => {
    expect(resolvePricingKey("grok-4.7")).toBe("grok-4.7");
    const pricing = getModelPricing("grok-4.7")?.pricing;
    expect(pricing?.input_cost_per_token).toBeCloseTo(2e-6, 12);
    expect(pricing?.output_cost_per_token).toBeCloseTo(6e-6, 12);
    expect(pricing?.cache_read_input_token_cost).toBeCloseTo(5e-7, 12);
    const derived = deriveTokenCostUsd(pricing!, {
      input: 1_000_000,
      output: 1_000_000,
      cacheRead: 1_000_000,
    });
    expect(derived.complete).toBe(true);
    expect(derived.costUsd).toBeCloseTo(8.5, 6);
  });

  it("does not apply a flat DeepSeek V4 catalog rate without an event time", () => {
    // The LiteLLM snapshot still has one stale rate for these ids.  Peak and
    // off-peak are priced per event in deepseek-payg.ts, not from that row.
    expect(resolvePricingKey("deepseek-v4-flash")).toBeNull();
    expect(resolvePricingKey("deepseek-v4-pro")).toBeNull();
    expect(resolvePricingKey("deepseek-flash")).toBeNull();
    expect(resolvePricingKey("deepseek/deepseek-v4-pro")).toBeNull();
    expect(resolvePricingKey("openrouter/deepseek/deepseek-v4-flash-20260913")).toBeNull();
    expect(getModelPricing("deepseek/deepseek-v4-pro")).toBeNull();
    expect(getModelPricing("deepseek-flash")).toBeNull();
  });

  it("does not apply a flat Gemini 4 catalog rate without an event date", () => {
    // The LiteLLM snapshot's Argon rows hold only the introductory rates
    // (through Nov 30, 2026) and Carbon has no row at all.  Both models are
    // priced per event in gemini4-dated.ts; see gemini4-dated.test.ts for
    // the November vs December assertions.
    expect(resolvePricingKey("gemini-4-argon")).toBeNull();
    expect(resolvePricingKey("gemini/gemini-4-argon")).toBeNull();
    expect(resolvePricingKey("gemini-4-carbon")).toBeNull();
    expect(getModelPricing("gemini-4-argon")).toBeNull();
    expect(getModelPricing("google/gemini-4-carbon")).toBeNull();
  });

  it("caches lookups without changing results", () => {
    const first = resolvePricingKey("gpt-4o");
    const second = resolvePricingKey("gpt-4o");
    expect(first).toBe("gpt-4o");
    expect(second).toBe(first);
  });
});

describe("deriveTokenCostUsd", () => {
  const sonnet = getModelPricing("claude-sonnet-4-5");
  if (!sonnet) throw new Error("snapshot missing claude-sonnet-4-5 canary");

  it("prices all four Claude token types from the catalog", () => {
    const derived = deriveTokenCostUsd(sonnet.pricing, {
      input: 1_000_000,
      output: 1_000_000,
      cacheRead: 1_000_000,
      cacheCreation: 1_000_000,
    });
    // claude-sonnet-4-5: $3 input, $15 output, $0.30 cache read, $3.75 cache
    // creation per 1M tokens -> $22.05 total.
    expect(derived.complete).toBe(true);
    expect(derived.costUsd).toBeCloseTo(22.05, 6);
  });

  it("flags incomplete derivation when a present token type has no rate", () => {
    const derived = deriveTokenCostUsd(
      { input_cost_per_token: 1e-6 },
      { input: 1000, cacheRead: 5000 }
    );
    expect(derived.complete).toBe(false);
    expect(derived.costUsd).toBeCloseTo(0.001, 9);
  });

  it("uses >200k-context rates only when explicitly requested", () => {
    // Claude 4.6+ bills 1M context at the standard rate, so use a model with a
    // real long-context tier: Grok 4.6 doubles input above 200k ($2 -> $4 per 1M).
    const grok = getModelPricing("grok-4.6")!;
    const base = deriveTokenCostUsd(grok.pricing, { input: 1_000_000 });
    const longCtx = deriveTokenCostUsd(grok.pricing, { input: 1_000_000 }, { above200k: true });
    const viaNewName = deriveTokenCostUsd(grok.pricing, { input: 1_000_000 }, { longContext: true });
    expect(base.costUsd).toBeCloseTo(2, 6);
    expect(longCtx.costUsd).toBeCloseTo(4, 6);
    expect(viaNewName.costUsd).toBeCloseTo(4, 6);
  });

  it("treats zero/negative counts as absent rather than incomplete", () => {
    const derived = deriveTokenCostUsd({ input_cost_per_token: 1e-6 }, { input: 0, cacheRead: -5 });
    expect(derived.complete).toBe(true);
    expect(derived.costUsd).toBe(0);
  });
});

describe("PRICING_SNAPSHOT_META", () => {
  it("carries provenance for the bundled catalog", () => {
    expect(PRICING_SNAPSHOT_META.source).toContain("litellm");
    expect(PRICING_SNAPSHOT_META.modelCount).toBeGreaterThan(1000);
    expect(PRICING_SNAPSHOT_META.upstreamSha256).toMatch(/^[a-f0-9]{64}$/);
  });
});
