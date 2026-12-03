import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import type { AiRequestInput } from "@/lib/otlp/ai-request-mapper";

// ---------------------------------------------------------------------------
// AiRequest persistence (UM-1590)
// ---------------------------------------------------------------------------
// Upsert on dedupeKey, filling only columns that are still null, so the
// Claude Code `api_request` log event and the `llm_request` trace span for
// the same request_id merge into one row whichever arrives first.
//
// Codex reports one call in two events: `codex.api_request` (duration to
// response headers, status) and, later, `codex.sse_event` response.completed
// (tokens, TTFT).  The api_request lands as a pending row; the completion
// attaches to the newest pending row of the same conversation within
// CODEX_STITCH_WINDOW_MS, sets occurredAt to the completion time and the
// duration to completion - request start.  A completion with no pending row
// is stored on its own.  A replayed completion is recognised by its exact
// (sessionId, occurredAt) on an already-completed row.
//
// The two records travel in separate OTLP batches, so they can be persisted
// in either order (UM-1600).  When the completion is stored first it becomes
// a row with tokens and no duration, and the api_request that arrives later
// joins that row instead of adding a second half-row for the same call.  One
// model call is one AiRequest row either way.
//
// Callers must hold the ingest admission token: rows are read then written.
// ---------------------------------------------------------------------------

const CODEX_STITCH_WINDOW_MS = 30 * 60_000;

const MERGEABLE_FIELDS = [
  "seat",
  "project",
  "billingMode",
  "sessionId",
  "requestedModel",
  "servedModel",
  "durationMs",
  "ttftMs",
  "inputTokens",
  "outputTokens",
  "cacheReadTokens",
  "cacheWriteTokens",
  "cacheWrite5mTokens",
  "cacheWrite1hTokens",
  "reasoningTokens",
  "costUsd",
  "costSource",
  "speed",
  "effort",
  "querySource",
  "statusCode",
  "error",
] as const;

type MergeableField = (typeof MERGEABLE_FIELDS)[number];
type AiRequestRow = Prisma.AiRequestGetPayload<object>;

export interface PersistAiRequestsResult {
  inserted: number;
  merged: number;
  duplicates: number;
  /** Inputs that produced a new row or merged new fields (duplicates excluded). */
  persistedInputs: AiRequestInput[];
}

function mergeSources(existing: string, source: string): string {
  const set = new Set(existing.split("+").filter(Boolean));
  set.add(source);
  return [...set].sort().join("+");
}

function createData(input: AiRequestInput): Prisma.AiRequestCreateInput {
  const data: Prisma.AiRequestCreateInput = {
    dedupeKey: input.dedupeKey,
    harness: input.harness,
    sources: input.source,
    occurredAt: input.occurredAt,
  };
  for (const field of MERGEABLE_FIELDS) {
    const value = input[field];
    if (value !== undefined) (data as Record<string, unknown>)[field] = value;
  }
  return data;
}

/** Fields of `input` that fill nulls on `existing`; empty when nothing changes. */
function coalesceUpdate(existing: AiRequestRow, input: AiRequestInput): Prisma.AiRequestUpdateInput {
  const update: Record<string, unknown> = {};
  for (const field of MERGEABLE_FIELDS) {
    const incoming = input[field as MergeableField];
    if (incoming !== undefined && existing[field as MergeableField] == null) update[field] = incoming;
  }
  const sources = mergeSources(existing.sources, input.source);
  if (sources !== existing.sources) update.sources = sources;
  return update as Prisma.AiRequestUpdateInput;
}

async function upsertCoalesce(input: AiRequestInput): Promise<"inserted" | "merged" | "duplicate"> {
  const existing = await prisma.aiRequest.findUnique({ where: { dedupeKey: input.dedupeKey } });
  if (existing) {
    const update = coalesceUpdate(existing, input);
    if (Object.keys(update).length === 0) return "duplicate";
    await prisma.aiRequest.update({ where: { id: existing.id }, data: update });
    return "merged";
  }
  try {
    await prisma.aiRequest.create({ data: createData(input) });
    return "inserted";
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      // Lost a race with another writer; fold into the row it created.
      const row = await prisma.aiRequest.findUnique({ where: { dedupeKey: input.dedupeKey } });
      if (!row) throw error;
      const update = coalesceUpdate(row, input);
      if (Object.keys(update).length === 0) return "duplicate";
      await prisma.aiRequest.update({ where: { id: row.id }, data: update });
      return "merged";
    }
    throw error;
  }
}

async function stitchCodexCompletion(input: AiRequestInput): Promise<"inserted" | "merged" | "duplicate"> {
  const byKey = await prisma.aiRequest.findUnique({ where: { dedupeKey: input.dedupeKey } });
  if (byKey) return upsertCoalesce(input);
  if (!input.sessionId) return upsertCoalesce(input);

  const replay = await prisma.aiRequest.findFirst({
    where: {
      harness: "codex",
      sessionId: input.sessionId,
      occurredAt: input.occurredAt,
      outputTokens: { not: null },
    },
    select: { id: true },
  });
  if (replay) return "duplicate";

  const pending = await prisma.aiRequest.findFirst({
    where: {
      harness: "codex",
      sessionId: input.sessionId,
      outputTokens: null,
      inputTokens: null,
      error: null,
      occurredAt: {
        gte: new Date(input.occurredAt.getTime() - CODEX_STITCH_WINDOW_MS),
        lte: input.occurredAt,
      },
    },
    orderBy: { occurredAt: "desc" },
  });
  if (!pending) return upsertCoalesce(input);

  // pending.occurredAt is when headers arrived; minus its duration is the start.
  const startMs = pending.occurredAt.getTime() - (pending.durationMs ?? 0);
  const totalMs = Math.max(0, input.occurredAt.getTime() - startMs);
  const update = coalesceUpdate(pending, { ...input, durationMs: undefined });
  await prisma.aiRequest.update({
    where: { id: pending.id },
    data: {
      ...update,
      durationMs: Math.min(totalMs, 2_147_483_647),
      occurredAt: input.occurredAt,
    },
  });
  return "merged";
}

/**
 * The Codex api_request of a call whose completion was already stored: join
 * that row instead of inserting a second half-row for the same model call.
 * The completion row keeps its own time; the duration is the total, measured
 * from the api_request's start (its headers time minus its own duration).
 */
async function mergeCodexApiIntoStoredCompletion(input: AiRequestInput): Promise<"merged" | null> {
  if (!input.sessionId) return null;
  const completion = await prisma.aiRequest.findFirst({
    where: {
      harness: "codex",
      sessionId: input.sessionId,
      durationMs: null,
      outputTokens: { not: null },
      occurredAt: {
        gte: input.occurredAt,
        lte: new Date(input.occurredAt.getTime() + CODEX_STITCH_WINDOW_MS),
      },
    },
    orderBy: { occurredAt: "asc" },
  });
  if (!completion) return null;

  const startMs = input.occurredAt.getTime() - (input.durationMs ?? 0);
  const totalMs = Math.max(0, completion.occurredAt.getTime() - startMs);
  const update = coalesceUpdate(completion, { ...input, durationMs: undefined });
  const durationMs = Math.min(totalMs, 2_147_483_647);
  try {
    await prisma.aiRequest.update({
      where: { id: completion.id },
      data: {
        ...update,
        durationMs,
        // The row answers to the api_request's key from here on.  The
        // api_request was never stored under its own key, because it joined
        // this row, so a redelivered api_request would not find it and would
        // add a second, token-less row for the same model call.  With the key
        // handed over, the redelivery finds THIS row and is a duplicate.  The
        // completion's own replay is still caught by its (sessionId,
        // occurredAt) check, because the row keeps the completion's time.
        dedupeKey: input.dedupeKey,
      },
    });
  } catch (error) {
    if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== "P2002") throw error;
    // The api_request already has a row of its own, so its key cannot be
    // taken over.  Merge the fields and leave the completion's key in place;
    // the api_request's own row is the one a redelivery finds.
    await prisma.aiRequest.update({
      where: { id: completion.id },
      data: { ...update, durationMs },
    });
  }
  return "merged";
}

/** A Codex api_request: join the completion that arrived first, else store it. */
async function persistCodexApi(input: AiRequestInput): Promise<"inserted" | "merged" | "duplicate"> {
  const merged = await mergeCodexApiIntoStoredCompletion(input);
  if (merged) return merged;
  return upsertCoalesce(input);
}

export async function persistAiRequests(inputs: AiRequestInput[]): Promise<PersistAiRequestsResult> {
  const result: PersistAiRequestsResult = { inserted: 0, merged: 0, duplicates: 0, persistedInputs: [] };
  // Oldest first, so a Codex api_request in the same batch precedes its completion.
  const ordered = [...inputs].sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime());
  for (const input of ordered) {
    const outcome =
      input.kind === "codex-completion"
        ? await stitchCodexCompletion(input)
        : input.kind === "codex-api"
          ? await persistCodexApi(input)
          : await upsertCoalesce(input);
    if (outcome === "inserted") {
      result.inserted += 1;
      result.persistedInputs.push(input);
    } else if (outcome === "merged") {
      result.merged += 1;
      result.persistedInputs.push(input);
    } else result.duplicates += 1;
  }
  return result;
}
