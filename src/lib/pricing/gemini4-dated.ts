// Gemini 4 effective-dated pricing.
//
// Models on this schedule (Google's pricing page heads its sections with
// the element names; the API ids are the names themselves):
//   gemini-4-carbon, gemini-4-neon, gemini-4-hydrogen, gemini-helium
// plus gemini-4-argon, deprecated Dec 15, 2026: requests to it route to
// gemini-4-carbon at Carbon rates (changelog, Dec 15, 2026), so it keeps
// Carbon's schedule here.
//
// Argon / Carbon rates are effective-dated in two periods:
//   introductory (through 2026-11-30): input $2.00, output $10.00,
//     cached input $0.10 per 1M tokens
//   from 2026-12-01: input $4.00, output $20.00, cached input $0.20 per 1M
// Neon ($3.00 / $15.00 / $0.15), Hydrogen ($1.50 / $7.50 / $0.075), and
// Helium ($1.50 / $7.50 / $0.075) have a single published Standard schedule;
// no earlier period for them is published, so they price at those rates for
// every date this module is asked about.
//
// The bundled LiteLLM snapshot carries the Argon rows at the introductory
// rates only and has no Carbon / Neon / Hydrogen / Helium rows at all, so a
// flat lookup would misprice or miss these models.  Like DeepSeek PAYG
// (deepseek-payg.ts), they are therefore priced per event from occurredAt
// here, and getModelPricing returns null for them so a date-less caller
// never applies one period's rates to another period.
//
// The Dec 1, 2026 boundary is the UTC instant 2026-12-01T00:00:00Z: an
// event at or after it pays the doubled rates, an event before it pays the
// introductory rates.
//
// Cache writes (release notes Dec 11, 2026; identical warnings on the
// pricing and caching pages, verified Dec 26, 2026):
//   - Through Jan 11, 2027 cache writes have no surcharge: written tokens
//     bill at the base input rate in effect.
//   - From Jan 12, 2027, cache writes on all Gemini 4 models cost 1.25x the
//     service tier's base input rate (Standard tier is what this module
//     prices).  Batch jobs are excluded by Google "for now" and keep free
//     implicit caching; no producer here reports Gemini 4 batch usage, so
//     no batch variant is modeled.
//   - The announcement says "all Gemini 4 models" without enumerating them;
//     Helium's id carries no "4", so its inclusion is Google's ambiguity,
//     not a settled reading.  Helium is priced with the write rule applied
//     (it is Hydrogen's successor at identical rates); if Google excludes
//     it, only its cache-write lines change.
//   Before this schedule was published, cache-creation tokens were priced
//   at the cached-input rate and marked incomplete (no write rate was
//   published).  The published treatment above replaces that: the write
//   rate is now a published rate in both periods, so cache-creation sums
//   are complete.
//
// The five-minute window (caching page, "What changes on January 12,
// 2027"): once context is written, it stays eligible for the 95% read
// discount for a default minimum window (TTL) of 5 minutes.  It is a
// discount-eligibility floor, NOT a billed minimum: reads are billed per
// cached token whenever they happen.  projectGemini4CacheCostUsd below is
// where the window enters projected cost: a projected read that lands
// after the window has run out on the last write budgets a re-write of the
// prefix at the write rate then in effect.
//
// The vertex_ai/gemini-4-argon-cyber-permissive variant is a distinct model
// id with its own snapshot row (already at the doubled rates); it is NOT
// part of this schedule and keeps resolving through the catalog.
//
// Sources (fetched Dec 26, 2026):
//   https://ai.google.dev/gemini-api/docs/pricing
//   https://ai.google.dev/gemini-api/docs/caching
//   https://ai.google.dev/gemini-api/docs/changelog

import type { ModelPricingEntry } from "./model-pricing";

/** UTC instant the doubled Argon / Carbon rates take effect: 2026-12-01T00:00:00Z. */
export const GEMINI_4_DOUBLED_FROM_MS = Date.UTC(2026, 11, 1);

/** UTC instant paid cache writes take effect: 2027-01-12T00:00:00Z. */
export const GEMINI_4_CACHE_WRITE_FROM_MS = Date.UTC(2027, 0, 12);

/** Cache-write multiplier from GEMINI_4_CACHE_WRITE_FROM_MS: 1.25x base input. */
export const GEMINI_4_CACHE_WRITE_MULTIPLIER = 1.25;

/** Default minimum window a written prefix stays eligible for the 95%
 * cache-read discount, from Jan 12, 2027: 5 minutes. */
export const GEMINI_4_CACHE_READ_WINDOW_MS = 5 * 60 * 1000;

type Rates = { input: number; output: number; cacheRead: number };

/** Models whose rates double on Dec 1, 2026. */
const TWO_PERIOD_MODELS = new Set(["gemini-4-argon", "gemini-4-carbon"]);

/** Published USD per 1M tokens for the two Argon / Carbon periods. */
const USD_PER_MILLION = {
  introductory: { input: 2, output: 10, cacheRead: 0.1 },
  doubled: { input: 4, output: 20, cacheRead: 0.2 },
} as const;

/** Published Standard USD per 1M tokens for the single-period models. */
const SINGLE_PERIOD_USD_PER_MILLION: Record<string, Rates> = {
  "gemini-4-neon": { input: 3, output: 15, cacheRead: 0.15 },
  "gemini-4-hydrogen": { input: 1.5, output: 7.5, cacheRead: 0.075 },
  "gemini-helium": { input: 1.5, output: 7.5, cacheRead: 0.075 },
};

const DATED_MODEL_IDS = new Set([
  ...TWO_PERIOD_MODELS,
  ...Object.keys(SINGLE_PERIOD_USD_PER_MILLION),
]);

export type Gemini4RatePeriod = keyof typeof USD_PER_MILLION;

/** The dated model id for a producer-reported name, or null when the name
 * is not one of the effective-dated Gemini 4 models.  Matching is on the
 * basename so provider-prefixed ids (`gemini/gemini-4-argon`,
 * `vertex_ai/gemini-4-argon`, `google/gemini-4-carbon`) all resolve, while
 * distinct variants such as `gemini-4-argon-cyber-permissive` do not. */
export function gemini4DatedModelId(model: string): string | null {
  const basename = model.trim().toLowerCase().split("/").pop() || "";
  return DATED_MODEL_IDS.has(basename) ? basename : null;
}

export function isGemini4DatedModel(model: string): boolean {
  return gemini4DatedModelId(model) != null;
}

/** Which period of the Argon / Carbon schedule a timestamp falls in.  An
 * invalid date is reported as introductory by this helper, but the pricing
 * entry point below refuses to price an invalid date at all. */
export function gemini4RatePeriod(occurredAt: Date): Gemini4RatePeriod {
  return occurredAt.getTime() >= GEMINI_4_DOUBLED_FROM_MS ? "doubled" : "introductory";
}

function ratesFor(modelId: string, occurredAt: Date): Rates {
  if (TWO_PERIOD_MODELS.has(modelId)) {
    return USD_PER_MILLION[gemini4RatePeriod(occurredAt)];
  }
  return SINGLE_PERIOD_USD_PER_MILLION[modelId];
}

/** Cache-write price in USD per 1M tokens for a model on a date: the base
 * input rate through Jan 11, 2027, 1.25x the base input rate from
 * Jan 12, 2027. */
export function gemini4CacheWritePerMillion(model: string, occurredAt: Date): number | null {
  const modelId = gemini4DatedModelId(model);
  if (!modelId) return null;
  if (!(occurredAt instanceof Date) || Number.isNaN(occurredAt.getTime())) return null;
  const { input } = ratesFor(modelId, occurredAt);
  return occurredAt.getTime() >= GEMINI_4_CACHE_WRITE_FROM_MS
    ? input * GEMINI_4_CACHE_WRITE_MULTIPLIER
    : input;
}

/** Catalog-shaped pricing entry for a dated Gemini 4 model on a given date,
 * or null when the model is not on this schedule or the date is invalid.
 * The entry carries the cache-write rate for the date in
 * cache_creation_input_token_cost. */
export function gemini4PricingForDate(
  model: string,
  occurredAt: Date,
): ModelPricingEntry | null {
  const modelId = gemini4DatedModelId(model);
  if (!modelId) return null;
  if (!(occurredAt instanceof Date) || Number.isNaN(occurredAt.getTime())) return null;
  const rates = ratesFor(modelId, occurredAt);
  const writePerMillion = gemini4CacheWritePerMillion(model, occurredAt);
  return {
    input_cost_per_token: rates.input / 1_000_000,
    output_cost_per_token: rates.output / 1_000_000,
    cache_read_input_token_cost: rates.cacheRead / 1_000_000,
    cache_creation_input_token_cost:
      writePerMillion != null ? writePerMillion / 1_000_000 : undefined,
    litellm_provider: "gemini",
    mode: "chat",
  };
}

export interface Gemini4DatedEvent {
  model: string;
  occurredAt: Date;
  label?: string | null;
  quantity?: number | null;
}

export interface Gemini4DatedSum {
  costUsd: number;
  /** False when a token could not be priced from a published rate: an
   * unknown label or an invalid event date.  Cache-creation tokens price
   * at the published write treatment (input rate through Jan 11, 2027;
   * 1.25x input from Jan 12, 2027) and do not make a sum incomplete. */
  complete: boolean;
  seenQuantity: number;
}

type PricedLabel = "input" | "output" | "cacheRead" | "cacheCreation" | "inputUnsplit" | "other";

function classifyTokenLabel(label: string): PricedLabel {
  const lower = label.toLowerCase();
  if (lower.includes("inputunsplit")) return "inputUnsplit";
  if (
    lower.includes("cacheread") ||
    lower.includes("cache_read") ||
    lower.includes("cache_hit")
  ) {
    return "cacheRead";
  }
  if (
    lower.includes("cachecreation") ||
    lower.includes("cache_creation") ||
    lower.includes("cache_write")
  ) {
    return "cacheCreation";
  }
  if (lower.includes("output")) return "output";
  if (lower.includes("input")) return "input";
  return "other";
}

/**
 * Price one usage row at the rates in effect on the event's date.
 *
 * Cache hit vs miss is taken from the event label: `token:cacheRead` is the
 * published cached-input rate and `token:input` is the full input rate.
 * `token:cacheCreation` is priced at the published write treatment for the
 * date (see the header).  `token:inputUnsplit` does not say how many tokens
 * were cache hits, so it is priced as input and marked incomplete.  Any
 * other label is left out of the sum and marked incomplete.
 */
export function priceGemini4UsageEvent(event: Gemini4DatedEvent): Gemini4DatedSum | null {
  if (!isGemini4DatedModel(event.model)) return null;
  const quantity = Number(event.quantity);
  if (!Number.isFinite(quantity) || quantity <= 0) {
    return { costUsd: 0, complete: true, seenQuantity: 0 };
  }
  const entry = gemini4PricingForDate(event.model, event.occurredAt);
  if (!entry) return { costUsd: 0, complete: false, seenQuantity: quantity };

  const kind = classifyTokenLabel(event.label || "");
  if (kind === "cacheRead") {
    return {
      costUsd: quantity * (entry.cache_read_input_token_cost ?? 0),
      complete: true,
      seenQuantity: quantity,
    };
  }
  if (kind === "output") {
    return {
      costUsd: quantity * (entry.output_cost_per_token ?? 0),
      complete: true,
      seenQuantity: quantity,
    };
  }
  if (kind === "input") {
    return {
      costUsd: quantity * (entry.input_cost_per_token ?? 0),
      complete: true,
      seenQuantity: quantity,
    };
  }
  if (kind === "cacheCreation") {
    return {
      costUsd: quantity * (entry.cache_creation_input_token_cost ?? 0),
      complete: true,
      seenQuantity: quantity,
    };
  }
  if (kind === "inputUnsplit") {
    return {
      costUsd: quantity * (entry.input_cost_per_token ?? 0),
      complete: false,
      seenQuantity: quantity,
    };
  }
  return { costUsd: 0, complete: false, seenQuantity: quantity };
}

export function sumGemini4DatedEvents(
  events: readonly Gemini4DatedEvent[],
): Gemini4DatedSum {
  let costUsd = 0;
  let complete = true;
  let seenQuantity = 0;
  for (const event of events) {
    const priced = priceGemini4UsageEvent(event);
    if (!priced) continue;
    costUsd += priced.costUsd;
    seenQuantity += priced.seenQuantity;
    if (!priced.complete) complete = false;
  }
  return { costUsd, complete, seenQuantity };
}

export interface Gemini4CacheProjection {
  costUsd: number;
  /** Number of prefix writes the projection budgets (the seed write plus
   * one re-write per read that lands outside the eligibility window). */
  writes: number;
  writeTokens: number;
  readTokens: number;
}

/**
 * Project the cost of one cached prefix and a stream of reads against it —
 * the place the five-minute minimum read window enters projected cost.
 *
 * The seed write of `prefixTokens` at `seededAt` is charged at the write
 * rate in effect then.  Each read is charged at the cache-read rate in
 * effect at its own time.  From Jan 12, 2027 a write keeps the prefix
 * eligible for the read discount for GEMINI_4_CACHE_READ_WINDOW_MS; a read
 * landing after that window has run out since the last write budgets a
 * re-write of the whole prefix at the write rate in effect at the read's
 * time, and the window restarts from that re-write.  Writes before
 * Jan 12, 2027 carry no guaranteed window (retention was best-effort), so
 * the first read at or after that instant budgets a re-write too.  Reads
 * are taken in the order given; pass them chronologically.
 *
 * Returns null for a model not on this schedule, an invalid seed date, or
 * a non-positive prefix.
 */
export function projectGemini4CacheCostUsd(
  model: string,
  prefixTokens: number,
  seededAt: Date,
  reads: readonly Gemini4CacheRead[],
): Gemini4CacheProjection | null {
  const modelId = gemini4DatedModelId(model);
  if (!modelId) return null;
  if (!(seededAt instanceof Date) || Number.isNaN(seededAt.getTime())) return null;
  if (!Number.isFinite(prefixTokens) || prefixTokens <= 0) return null;

  let costUsd = 0;
  let writes = 0;
  let writeTokens = 0;
  let readTokens = 0;
  let lastWriteAt = seededAt.getTime();

  const chargeWrite = (atMs: number) => {
    const perMillion = gemini4CacheWritePerMillion(model, new Date(atMs));
    if (perMillion == null) return;
    costUsd += (prefixTokens * perMillion) / 1_000_000;
    writes += 1;
    writeTokens += prefixTokens;
    lastWriteAt = atMs;
  };

  chargeWrite(lastWriteAt);

  for (const read of reads) {
    const atMs = read.occurredAt.getTime();
    if (Number.isNaN(atMs)) continue;
    const quantity = Number(read.quantity);
    if (!Number.isFinite(quantity) || quantity <= 0) continue;
    const windowApplies = lastWriteAt >= GEMINI_4_CACHE_WRITE_FROM_MS;
    const windowExpired = windowApplies
      ? atMs - lastWriteAt > GEMINI_4_CACHE_READ_WINDOW_MS
      : atMs >= GEMINI_4_CACHE_WRITE_FROM_MS;
    if (windowExpired) chargeWrite(atMs);
    const rates = ratesFor(modelId, read.occurredAt);
    costUsd += (quantity * rates.cacheRead) / 1_000_000;
    readTokens += quantity;
  }

  return { costUsd, writes, writeTokens, readTokens };
}

export interface Gemini4CacheRead {
  occurredAt: Date;
  quantity: number;
}
