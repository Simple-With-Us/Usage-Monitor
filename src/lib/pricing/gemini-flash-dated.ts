// Gemini 3.6 / 3.8 Flash effective-dated pricing, including the two
// deprecated ids Google now routes to Gemini 3.8 Flash.
//
// Models on this schedule:
//   gemini-3.8-flash  — current model, native schedule below.
//   gemini-3.6-flash  — previous generation; Google prints the same
//     Standard schedule for it, including the Jan 1, 2027 doubling.
//   gemini-3.7-flash  — deprecated and removed from the pricing page;
//     requests route to gemini-3.8-flash (changelog).  The exact routing
//     effective date could not be re-verified from the changelog on
//     Dec 26, 2026 (one fetch was rate-limited), so this module prices
//     the id on the 3.8 schedule for every date; the flat override it
//     replaces held August 2026 OpenRouter Batch-tier values, which are
//     known-stale for current traffic.
//   gemini-3.7-flash:batch — the batch variant of the same routing, at
//     half the Standard schedule (the Batch/Flex cache-read rate is half
//     of Standard; the same half applies across the row).
//   gemini-2.5-pro    — deprecated Nov 2, 2026; from Dec 1, 2026 all
//     requests route to gemini-3.8-flash and bill at 3.8 Flash rates
//     (changelog).  Before that instant the id keeps its last published
//     rates (the values the flat override already carried, sourced from
//     the August 2026 LiteLLM/OpenRouter rows); Google no longer
//     publishes the model's own page, so those legacy figures cannot be
//     re-verified against a current official source.
//
// Standard schedule (USD per 1M tokens, ai.google.dev pricing page,
// fetched Dec 26, 2026):
//   through 2026-12-31: input $0.75, output $3.75, cached input $0.075
//   from 2027-01-01:    input $1.50, output $7.50, cached input $0.15
// Explicit-cache storage ($0.50 per 1M tokens/hour, doubling to $1.00 on
// the same Jan 1, 2027 boundary) is billed by TTL duration, not per
// token, and no producer here reports storage hours, so it is not
// modeled as a per-token rate.
//
// Google publishes no per-token cache-creation rate for these models:
// implicit caching has no write charge (written tokens bill as input)
// and explicit caching bills storage by the hour.  Cache-creation tokens
// on the routed/current schedule are therefore priced at the input rate
// and marked incomplete, mirroring deepseek-payg.ts's treatment of its
// unpublished cache-write rate: the figure uses the rate the tokens
// actually bill at, and the flag says no published write rate exists.
// On the legacy 2.5 Pro period the entry's own cache-creation value is
// used and the sum is complete, as it was under the flat override.
//
// Like the other dated modules, getModelPricing returns null for these
// ids so a date-less caller never applies one period's rates to another
// period.  Agents overview prices each event from occurredAt here.
//
// The Jan 12, 2027 Gemini 4 cache-write change does NOT apply to these
// models: "Gemini 3 and earlier models: Caching behavior and pricing do
// not change" (caching page, fetched Dec 26, 2026).
//
// Sources (fetched Dec 26, 2026):
//   https://ai.google.dev/gemini-api/docs/pricing
//   https://ai.google.dev/gemini-api/docs/caching
//   https://ai.google.dev/gemini-api/docs/changelog

import type { ModelPricingEntry } from "./model-pricing";

/** UTC instant the doubled Flash rates take effect: 2027-01-01T00:00:00Z. */
export const GEMINI_FLASH_DOUBLED_FROM_MS = Date.UTC(2027, 0, 1);

/** UTC instant gemini-2.5-pro requests route to 3.8 Flash rates: 2026-12-01T00:00:00Z. */
export const GEMINI_25_PRO_ROUTED_FROM_MS = Date.UTC(2026, 11, 1);

type Rates = { input: number; output: number; cacheRead: number };

/** Published Standard USD per 1M tokens for the 3.6 / 3.8 Flash schedule. */
const USD_PER_MILLION = {
  current: { input: 0.75, output: 3.75, cacheRead: 0.075 },
  doubled: { input: 1.5, output: 7.5, cacheRead: 0.15 },
} as const;

/** gemini-2.5-pro's last published rates (USD per 1M), in force for this
 * module until the Dec 1, 2026 routing. */
const LEGACY_25_PRO_USD_PER_MILLION = {
  input: 1.25,
  output: 5,
  cacheRead: 0.3125,
  cacheCreation: 0.125,
} as const;

const NATIVE_IDS = new Set(["gemini-3.6-flash", "gemini-3.8-flash", "gemini-3.7-flash"]);
const DATED_MODEL_IDS = new Set([...NATIVE_IDS, "gemini-2.5-pro"]);

interface ParsedId {
  id: string;
  /** 0.5 for `:batch` ids, 1 otherwise. */
  tierFactor: number;
}

function parseId(model: string): ParsedId | null {
  let basename = model.trim().toLowerCase().split("/").pop() || "";
  let tierFactor = 1;
  if (basename.endsWith(":batch")) {
    tierFactor = 0.5;
    basename = basename.slice(0, -":batch".length);
  }
  return DATED_MODEL_IDS.has(basename) ? { id: basename, tierFactor } : null;
}

/** The dated model id for a producer-reported name, or null when the name
 * is not on this schedule.  Matching is on the basename (a trailing
 * `:batch` is a tier marker, not part of the id). */
export function geminiFlashDatedModelId(model: string): string | null {
  return parseId(model)?.id ?? null;
}

export function isGeminiFlashDatedModel(model: string): boolean {
  return parseId(model) != null;
}

function isLegacy25Pro(parsed: ParsedId, occurredAt: Date): boolean {
  return parsed.id === "gemini-2.5-pro" && occurredAt.getTime() < GEMINI_25_PRO_ROUTED_FROM_MS;
}

function ratesFor(parsed: ParsedId, occurredAt: Date): Rates {
  if (isLegacy25Pro(parsed, occurredAt)) {
    const legacy = LEGACY_25_PRO_USD_PER_MILLION;
    return { input: legacy.input, output: legacy.output, cacheRead: legacy.cacheRead };
  }
  const base =
    occurredAt.getTime() >= GEMINI_FLASH_DOUBLED_FROM_MS
      ? USD_PER_MILLION.doubled
      : USD_PER_MILLION.current;
  return {
    input: base.input * parsed.tierFactor,
    output: base.output * parsed.tierFactor,
    cacheRead: base.cacheRead * parsed.tierFactor,
  };
}

/** Catalog-shaped pricing entry for a dated Flash model on a given date,
 * or null when the model is not on this schedule or the date is invalid.
 * cache_creation is set only on the legacy 2.5 Pro period (the one period
 * with a published per-token value in the entry this module replaces);
 * on the current schedule there is no published per-token write rate, so
 * the field is absent and flat derivation flags the sum incomplete. */
export function geminiFlashPricingForDate(
  model: string,
  occurredAt: Date,
): ModelPricingEntry | null {
  const parsed = parseId(model);
  if (!parsed) return null;
  if (!(occurredAt instanceof Date) || Number.isNaN(occurredAt.getTime())) return null;
  const rates = ratesFor(parsed, occurredAt);
  return {
    input_cost_per_token: rates.input / 1_000_000,
    output_cost_per_token: rates.output / 1_000_000,
    cache_read_input_token_cost: rates.cacheRead / 1_000_000,
    ...(isLegacy25Pro(parsed, occurredAt)
      ? {
          cache_creation_input_token_cost:
            LEGACY_25_PRO_USD_PER_MILLION.cacheCreation / 1_000_000,
        }
      : {}),
    litellm_provider: "gemini",
    mode: "chat",
  };
}

export interface GeminiFlashDatedEvent {
  model: string;
  occurredAt: Date;
  label?: string | null;
  quantity?: number | null;
}

export interface GeminiFlashDatedSum {
  costUsd: number;
  /** False when a token could not be priced from a published rate: an
   * unknown label, an invalid event date, or cache-creation tokens on
   * the current schedule (priced at the input rate because Google
   * publishes no per-token write rate for these models). */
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
 * `token:cacheCreation` on the current schedule is priced at the input
 * rate and marked incomplete (no published write rate — see the header);
 * on the legacy 2.5 Pro period it uses the legacy entry's cache-creation
 * rate and is complete.  `token:inputUnsplit` is priced as input and
 * marked incomplete.  Any other label is left out of the sum and marked
 * incomplete.
 */
export function priceGeminiFlashUsageEvent(
  event: GeminiFlashDatedEvent,
): GeminiFlashDatedSum | null {
  const parsed = event.model ? parseId(event.model) : null;
  if (!parsed) return null;
  const quantity = Number(event.quantity);
  if (!Number.isFinite(quantity) || quantity <= 0) {
    return { costUsd: 0, complete: true, seenQuantity: 0 };
  }
  const entry = geminiFlashPricingForDate(event.model, event.occurredAt);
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
    if (entry.cache_creation_input_token_cost != null) {
      return {
        costUsd: quantity * entry.cache_creation_input_token_cost,
        complete: true,
        seenQuantity: quantity,
      };
    }
    return {
      costUsd: quantity * (entry.input_cost_per_token ?? 0),
      complete: false,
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

export function sumGeminiFlashDatedEvents(
  events: readonly GeminiFlashDatedEvent[],
): GeminiFlashDatedSum {
  let costUsd = 0;
  let complete = true;
  let seenQuantity = 0;
  for (const event of events) {
    const priced = priceGeminiFlashUsageEvent(event);
    if (!priced) continue;
    costUsd += priced.costUsd;
    seenQuantity += priced.seenQuantity;
    if (!priced.complete) complete = false;
  }
  return { costUsd, complete, seenQuantity };
}
