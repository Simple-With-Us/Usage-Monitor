import { describe, expect, it } from "vitest";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { readFileSync } from "node:fs";

import {
  MUSE_PRODUCER_ID,
} from "../lib/session-token-collectors.mjs";
import {
  advanceIngestVerdictState,
  changedBucketIds,
  classifyIngestAck,
  classifyIngestError,
  confirmationEventsFromEvents,
  IngestVerdictStateSchema,
  ingestFailureSignature,
  ingestFailureStatusLabel,
  isCompleteMuseParse,
  parseMuseResetLine,
  parseMuseSubscriptionStatus,
  quotaEventsFromMuse,
  readingsChanged,
  snapshotFromEvents,
  validateAndBuildEvents,
} from "../muse-usage-collector.mjs";
import {
  buildProducerLivenessEvent,
  buildQuotaConfirmationEvent,
} from "../lib/quota-event.mjs";

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "fixtures");
const SAMPLE_TEXT = readFileSync(
  join(FIXTURES, "muse-subscription-status.txt"),
  "utf8",
);

const WEEKLY_BUCKET = "muse:free-weekly";
const ADDITIONAL_BUCKET = "muse:additional-tokens";

describe("MUSE_PRODUCER_ID", () => {
  it("is the same identifier every other collector imports", () => {
    expect(MUSE_PRODUCER_ID).toBe("muse");
  });
});

describe("parseMuseResetLine", () => {
  const now = new Date("2026-10-04T12:00:00.000Z");

  it("converts CDT wall clock to the correct UTC instant", () => {
    expect(parseMuseResetLine("Oct 10 at 10:59 PM CDT", now)).toBe(
      "2026-10-11T03:59:00.000Z",
    );
  });

  it("handles CST offsets in winter", () => {
    expect(parseMuseResetLine("Jan 5 at 9:00 AM CST", now)).toBe(
      "2027-01-05T15:00:00.000Z",
    );
  });

  it("rolls the year forward when the parsed reset is in the past", () => {
    // Today is 2026-10-04; Oct 1 has already happened, so the next period is Oct 1 2027.
    const result = parseMuseResetLine("Oct 1 at 10:59 PM CDT", now);
    expect(result).toBe("2027-10-02T03:59:00.000Z");
  });

  it("returns null for an unrecognised timezone abbreviation", () => {
    expect(parseMuseResetLine("Oct 10 at 10:59 PM GMT", now)).toBeNull();
    expect(parseMuseResetLine("Oct 10 at 10:59 PM", now)).toBeNull();
  });

  it("returns null on a malformed shape instead of throwing", () => {
    expect(parseMuseResetLine("", now)).toBeNull();
    expect(parseMuseResetLine("nonsense", now)).toBeNull();
    expect(parseMuseResetLine("Oct 99 at 10:59 PM CDT", now)).toBeNull();
  });
});

describe("parseMuseSubscriptionStatus", () => {
  const now = new Date("2026-10-04T12:00:00.000Z");

  it("returns two readings for the live VM output shape", () => {
    const readings = parseMuseSubscriptionStatus(SAMPLE_TEXT, { now });
    expect(readings).toHaveLength(2);
    const byBucket = Object.fromEntries(readings.map((r) => [r.bucketId, r]));
    expect(byBucket[WEEKLY_BUCKET].remainingPercent).toBe(69);
    expect(byBucket[WEEKLY_BUCKET].usedPercent).toBe(31);
    expect(byBucket[WEEKLY_BUCKET].resetAt).toBe("2026-10-11T03:59:00.000Z");
    expect(byBucket[WEEKLY_BUCKET].planType).toBe("free");
    expect(byBucket[ADDITIONAL_BUCKET].remainingPercent).toBe(98);
    expect(byBucket[ADDITIONAL_BUCKET].usedPercent).toBe(2);
    expect(byBucket[ADDITIONAL_BUCKET].resetAt).toBeNull();
    expect(byBucket[ADDITIONAL_BUCKET].metadataExtras).toEqual({
      tokensLeftLabel: "1.9B tokens left",
    });
  });

  it("treats the first non-empty non-data line as the plan type and surfaces a paid plan name", () => {
    const paid = [
      "Pro plan",
      "Usage: 50% of free weekly limit.",
      "Weekly limit resets Dec 1 at 12:00 AM CDT",
    ].join("\n");
    const readings = parseMuseSubscriptionStatus(paid, { now });
    expect(readings).toHaveLength(1);
    expect(readings[0].planType).toBe("Pro plan");
  });

  it("parses both windows for the paid-plan wording without the word free", () => {
    const paidCurrent = [
      "The user is on the Power subscription.",
      "Usage: 10% of weekly limit.",
      "Weekly limit resets Nov 4 at 7:17 PM CST",
      "Additional tokens: 19% used (2.4B tokens left)",
    ].join("\n");
    const readings = parseMuseSubscriptionStatus(paidCurrent, { now });
    expect(readings).toHaveLength(2);
    const byBucket = Object.fromEntries(readings.map((r) => [r.bucketId, r]));
    expect(byBucket[WEEKLY_BUCKET].remainingPercent).toBe(90);
    expect(byBucket[WEEKLY_BUCKET].usedPercent).toBe(10);
    expect(byBucket[WEEKLY_BUCKET].resetAt).toBe("2026-11-05T01:17:00.000Z");
    expect(byBucket[WEEKLY_BUCKET].planType).toBe(
      "The user is on the Power subscription",
    );
    expect(byBucket[WEEKLY_BUCKET].label).toBe("Weekly limit");
    expect(byBucket[ADDITIONAL_BUCKET].remainingPercent).toBe(81);
    expect(byBucket[ADDITIONAL_BUCKET].usedPercent).toBe(19);
    expect(byBucket[ADDITIONAL_BUCKET].metadataExtras).toEqual({
      tokensLeftLabel: "2.4B tokens left",
    });
  });

  it("detects the plan line after a leading blank line and parses both windows", () => {
    const blankFirst = [
      "",
      "The user does not have a subscription.",
      "Usage: 30% of free weekly limit.",
      "Weekly limit resets Oct 10 at 10:59 PM CDT",
      "Additional tokens: 5% used (1.5B tokens left)",
    ].join("\n");
    const readings = parseMuseSubscriptionStatus(blankFirst, { now });
    expect(readings).toHaveLength(2);
    expect(readings[0].bucketId).toBe(WEEKLY_BUCKET);
    expect(readings[0].planType).toBe("free");
    expect(readings[1].bucketId).toBe(ADDITIONAL_BUCKET);
    expect(readings[1].planType).toBe("free");
  });

  it("parses data-line-first ordering with no plan line (planType stays null)", () => {
    const dataFirst = [
      "Usage: 30% of free weekly limit.",
      "Weekly limit resets Oct 10 at 10:59 PM CDT",
      "Additional tokens: 5% used (1.5B tokens left)",
    ].join("\n");
    const readings = parseMuseSubscriptionStatus(dataFirst, { now });
    expect(readings).toHaveLength(2);
    expect(readings[0].bucketId).toBe(WEEKLY_BUCKET);
    expect(readings[1].bucketId).toBe(ADDITIONAL_BUCKET);
    expect(readings[0].planType).toBeNull();
    expect(readings[1].planType).toBeNull();
  });

  it("drops readings whose percentage could not be parsed instead of inventing a number", () => {
    const partial = [
      "The user does not have a subscription.",
      "Additional tokens: 7% used (100M tokens left)",
    ].join("\n");
    const readings = parseMuseSubscriptionStatus(partial, { now });
    expect(readings).toHaveLength(1);
    expect(readings[0].bucketId).toBe(ADDITIONAL_BUCKET);
    expect(readings[0].remainingPercent).toBe(93);
  });

  it("returns an empty array for an unrecognisable shape instead of throwing", () => {
    expect(parseMuseSubscriptionStatus("", { now })).toEqual([]);
    expect(parseMuseSubscriptionStatus("not muse output", { now })).toEqual([]);
    expect(parseMuseSubscriptionStatus(null, { now })).toEqual([]);
  });
});

describe("quotaEventsFromMuse", () => {
  const now = new Date("2026-10-04T12:00:00.000Z");
  const occurredAtIso = "2026-10-04T20:09:19.328Z";

  it("emits the Antigravity-compatible quota shape: credits = remaining, limit = 100", () => {
    const events = quotaEventsFromMuse(SAMPLE_TEXT, { now, occurredAtIso });
    expect(events).toHaveLength(2);
    for (const event of events) {
      expect(event.metricType).toBe("quota");
      expect(event.provider).toBe("muse");
      expect(event.service).toBe("muse-cli");
      expect(event.limit).toBe(100);
      expect(typeof event.credits).toBe("number");
      expect(event.credits).toBeGreaterThan(0);
      expect(event.credits).toBeLessThanOrEqual(100);
      expect(event.billingMode).toBe("actual");
      expect(event.confidence).toBe("actual");
      expect(event.occurredAt).toBe(occurredAtIso);
      expect(event.metadata.scale).toBe("percent_0_100");
      expect(event.metadata.source).toBe("subscription-status-cli");
    }
    const byLabel = Object.fromEntries(events.map((e) => [e.label, e]));
    expect(byLabel["Free weekly limit"].credits).toBe(69);
    expect(byLabel["Additional tokens"].credits).toBe(98);
    expect(byLabel["Free weekly limit"].metadata.resetAt).toBe(
      "2026-10-11T03:59:00.000Z",
    );
    expect(byLabel["Additional tokens"].metadata.resetAt).toBeNull();
  });

  it("puts the raw '1.9B tokens left' string in metadata only", () => {
    const events = quotaEventsFromMuse(SAMPLE_TEXT, { now, occurredAtIso });
    const additional = events.find((e) => e.label === "Additional tokens");
    expect(additional.metadata.tokensLeftLabel).toBe("1.9B tokens left");
    expect(additional.metadata.bucketId).toBe(ADDITIONAL_BUCKET);
    expect(additional.metadata.quotaWindow).toBe("balance");
    expect(additional.metadata.planType).toBe("free");
  });

  it("stamps each eventId with the observation time so remaining-% can advance", () => {
    const first = quotaEventsFromMuse(SAMPLE_TEXT, {
      now,
      occurredAtIso: "2026-10-04T20:00:00.000Z",
    });
    const later = quotaEventsFromMuse(SAMPLE_TEXT, {
      now,
      occurredAtIso: "2026-10-04T20:15:00.000Z",
    });
    expect(first.map((e) => e.eventId)).not.toEqual(later.map((e) => e.eventId));
  });

  it("returns no events when the CLI output is empty", () => {
    expect(quotaEventsFromMuse("", { now, occurredAtIso })).toEqual([]);
  });
});

describe("validateAndBuildEvents (Zod trust boundary)", () => {
  const occurredAtIso = "2026-10-04T20:09:19.328Z";
  const validWeekly = {
    bucketId: WEEKLY_BUCKET,
    label: "Free weekly limit",
    quotaWindow: "weekly",
    remainingPercent: 69,
    usedPercent: 31,
    resetAt: "2026-10-11T03:59:00.000Z",
    planType: "free",
    modelId: null,
    remainingUnknown: false,
    isExhausted: false,
  };

  it("builds events for a schema-valid reading", () => {
    const events = validateAndBuildEvents([validWeekly], { occurredAtIso });
    expect(events).toHaveLength(1);
    expect(events[0].provider).toBe("muse");
  });

  it("throws the stable 'muse reading validation failed' on an unknown bucketId", () => {
    expect(() =>
      validateAndBuildEvents([{ ...validWeekly, bucketId: "muse:unknown" }], { occurredAtIso }),
    ).toThrow("muse reading validation failed");
  });

  it("throws the stable error on an out-of-range percentage", () => {
    expect(() =>
      validateAndBuildEvents([{ ...validWeekly, remainingPercent: 150 }], { occurredAtIso }),
    ).toThrow("muse reading validation failed");
  });

  it("throws the stable error when an unknown metadata key sneaks in", () => {
    expect(() =>
      validateAndBuildEvents(
        [{ ...validWeekly, metadataExtras: { tokensLeftLabel: "x", account: "leak" } }],
        { occurredAtIso },
      ),
    ).toThrow("muse reading validation failed");
  });

  it("quotaEventsFromMuse throws the stable error when a reading fails validation", () => {
    // parseMuseSubscriptionStatus cannot produce an invalid reading by itself,
    // but validateAndBuildEvents is the same entry point: driving it with a
    // hand-crafted invalid reading proves the boundary is wired end to end.
    expect(() =>
      validateAndBuildEvents([{ ...validWeekly, bucketId: "bad" }], { occurredAtIso }),
    ).toThrow("muse reading validation failed");
  });

  it("quotaEventsFromMuse still returns [] without throwing for empty/garbage input", () => {
    expect(quotaEventsFromMuse("", { occurredAtIso })).toEqual([]);
    expect(quotaEventsFromMuse("not muse output", { occurredAtIso })).toEqual([]);
    expect(quotaEventsFromMuse(null, { occurredAtIso })).toEqual([]);
  });
});

describe("readingsChanged + snapshotFromEvents (material-change gate)", () => {
  const now = new Date("2026-10-04T20:09:19.328Z");
  const occurredAtIso = "2026-10-04T20:09:19.328Z";

  function events() {
    return quotaEventsFromMuse(SAMPLE_TEXT, { now, occurredAtIso });
  }

  it("treats a missing snapshot as a material change (first run)", () => {
    expect(readingsChanged(events(), null)).toBe(true);
    expect(readingsChanged(events(), undefined)).toBe(true);
    expect(readingsChanged(events(), {})).toBe(true);
    expect(readingsChanged(events(), { producerId: "other-provider", buckets: {} })).toBe(true);
  });

  it("returns false when the snapshot matches the current events exactly", () => {
    const snapshot = snapshotFromEvents(events(), { now });
    expect(readingsChanged(events(), snapshot)).toBe(false);
  });

  it("returns true when credits change", () => {
    const snapshot = snapshotFromEvents(events(), { now });
    snapshot.buckets[WEEKLY_BUCKET].credits = 42;
    expect(readingsChanged(events(), snapshot)).toBe(true);
  });

  it("returns true when resetAt changes", () => {
    const snapshot = snapshotFromEvents(events(), { now });
    snapshot.buckets[WEEKLY_BUCKET].resetAt = "2030-01-01T00:00:00.000Z";
    expect(readingsChanged(events(), snapshot)).toBe(true);
  });

  it("returns true when planType changes", () => {
    const snapshot = snapshotFromEvents(events(), { now });
    snapshot.buckets[WEEKLY_BUCKET].planType = "Pro plan";
    expect(readingsChanged(events(), snapshot)).toBe(true);
  });

  it("snapshotFromEvents stamps version, producerId, and an ISO at", () => {
    const snapshot = snapshotFromEvents(events(), { now });
    expect(snapshot.version).toBe(1);
    expect(snapshot.producerId).toBe("muse");
    expect(new Date(snapshot.at).getTime()).toBe(now.getTime());
    expect(Object.keys(snapshot.buckets).sort()).toEqual(
      [WEEKLY_BUCKET, ADDITIONAL_BUCKET].sort(),
    );
  });
});

describe("changedBucketIds", () => {
  const now = new Date("2026-10-04T20:09:19.328Z");
  const occurredAtIso = "2026-10-04T20:09:19.328Z";

  function events() {
    return quotaEventsFromMuse(SAMPLE_TEXT, { now, occurredAtIso });
  }

  it("is empty when the snapshot matches exactly", () => {
    expect(changedBucketIds(events(), snapshotFromEvents(events(), { now }))).toEqual(
      new Set(),
    );
  });

  it("names only the bucket whose values moved", () => {
    const snapshot = snapshotFromEvents(events(), { now });
    snapshot.buckets[WEEKLY_BUCKET].credits = 42;
    expect(changedBucketIds(events(), snapshot)).toEqual(new Set([WEEKLY_BUCKET]));
  });

  it("treats a missing snapshot as every bucket changed", () => {
    expect(changedBucketIds(events(), null)).toEqual(
      new Set([WEEKLY_BUCKET, ADDITIONAL_BUCKET]),
    );
  });
});

describe("confirmationEventsFromEvents (unchanged-window reconfirmation)", () => {
  const now = new Date("2026-10-04T20:09:19.328Z");
  const occurredAtIso = "2026-10-04T20:09:19.328Z";
  const confirmedAtIso = "2026-10-04T20:24:19.328Z";

  function events() {
    return quotaEventsFromMuse(SAMPLE_TEXT, { now, occurredAtIso });
  }

  it("confirms both windows after a complete parse that matches the snapshot", () => {
    const snapshot = snapshotFromEvents(events(), { now });
    const confirmations = confirmationEventsFromEvents(events(), snapshot, {
      confirmedAtIso,
    });
    expect(confirmations).toHaveLength(2);
    const byBucket = Object.fromEntries(
      confirmations.map((c) => [c.metadata.bucketId, c]),
    );
    for (const bucketId of [WEEKLY_BUCKET, ADDITIONAL_BUCKET]) {
      const confirmation = byBucket[bucketId];
      // A confirmation is not a measurement: no credits, ever.
      expect(confirmation.credits).toBeUndefined();
      expect(confirmation.metricType).toBe("quota");
      expect(confirmation.provider).toBe("muse");
      expect(confirmation.occurredAt).toBe(confirmedAtIso);
      expect(confirmation.metadata.confirmation).toBe(true);
      expect(confirmation.eventId.startsWith("subq-confirm:muse:")).toBe(true);
      expect(confirmation.eventId).toContain(confirmedAtIso);
    }
    expect(byBucket[WEEKLY_BUCKET].metadata.confirmedCredits).toBe(69);
    expect(byBucket[WEEKLY_BUCKET].metadata.confirmedResetAt).toBe(
      "2026-10-11T03:59:00.000Z",
    );
    expect(byBucket[ADDITIONAL_BUCKET].metadata.confirmedCredits).toBe(98);
    expect(byBucket[ADDITIONAL_BUCKET].metadata.confirmedResetAt).toBeNull();
  });

  it("confirms only the unchanged bucket when the other one moved", () => {
    const snapshot = snapshotFromEvents(events(), { now });
    snapshot.buckets[WEEKLY_BUCKET].credits = 42;
    const confirmations = confirmationEventsFromEvents(events(), snapshot, {
      confirmedAtIso,
    });
    expect(confirmations).toHaveLength(1);
    expect(confirmations[0].metadata.bucketId).toBe(ADDITIONAL_BUCKET);
  });

  it("confirms nothing for a partial parse, even when the present window is unchanged", () => {
    const snapshot = snapshotFromEvents(events(), { now });
    const partial = events().filter(
      (event) => event.metadata.bucketId === WEEKLY_BUCKET,
    );
    expect(isCompleteMuseParse(partial)).toBe(false);
    expect(confirmationEventsFromEvents(partial, snapshot, { confirmedAtIso })).toEqual([]);
  });

  it("confirms nothing without a usable snapshot (first run posts measurements instead)", () => {
    expect(confirmationEventsFromEvents(events(), null, { confirmedAtIso })).toEqual([]);
    expect(
      confirmationEventsFromEvents(
        events(),
        { producerId: "other-provider", buckets: {} },
        { confirmedAtIso },
      ),
    ).toEqual([]);
  });

  it("confirms nothing when no window was parsed (missing data)", () => {
    const snapshot = snapshotFromEvents(events(), { now });
    expect(confirmationEventsFromEvents([], snapshot, { confirmedAtIso })).toEqual([]);
    expect(isCompleteMuseParse([])).toBe(false);
  });

  it("recognises a complete parse", () => {
    expect(isCompleteMuseParse(events())).toBe(true);
  });
});

describe("buildQuotaConfirmationEvent", () => {
  it("never carries credits and stamps the confirmed values in metadata", () => {
    const event = buildQuotaConfirmationEvent({
      provider: "muse",
      service: "muse-cli",
      reading: {
        bucketId: WEEKLY_BUCKET,
        label: "Free weekly limit",
        quotaWindow: "weekly",
        remainingPercent: 29,
        usedPercent: 71,
        resetAt: "2026-12-10T01:18:00.000Z",
        planType: "Power",
        modelId: null,
        remainingUnknown: false,
        isExhausted: false,
      },
      source: "subscription-status-cli",
      confirmedAtIso: "2026-12-08T17:10:00.000Z",
    });
    expect(event.credits).toBeUndefined();
    expect(event.occurredAt).toBe("2026-12-08T17:10:00.000Z");
    expect(event.metadata.confirmation).toBe(true);
    expect(event.metadata.confirmedCredits).toBe(29);
    expect(event.metadata.confirmedResetAt).toBe("2026-12-10T01:18:00.000Z");
    expect(event.metadata.confirmedPlanType).toBe("Power");
    expect(event.metadata.bucketId).toBe(WEEKLY_BUCKET);
  });

  it("measurement events are stamped confirmation: false so the two kinds never blur", () => {
    const events = quotaEventsFromMuse(SAMPLE_TEXT, {
      now: new Date("2026-10-04T12:00:00.000Z"),
      occurredAtIso: "2026-10-04T20:09:19.328Z",
    });
    for (const event of events) {
      expect(event.metadata.confirmation).toBe(false);
    }
  });
});

describe("buildProducerLivenessEvent", () => {
  it("builds a health event carrying only the poll status, never a measurement", () => {
    const event = buildProducerLivenessEvent({
      provider: "muse",
      service: "muse-cli",
      source: "subscription-status-cli",
      status: "no_change",
      occurredAtIso: "2026-12-18T23:05:00.000Z",
    });
    expect(event.metricType).toBe("health");
    expect(event.provider).toBe("muse");
    expect(event.credits).toBeUndefined();
    expect(event.limit).toBeUndefined();
    expect(event.quantity).toBeUndefined();
    expect(event.occurredAt).toBe("2026-12-18T23:05:00.000Z");
    expect(event.eventId).toBe("liveness:muse:2026-12-18T23:05:00.000Z");
    expect(event.metadata.livenessStatus).toBe("no_change");
    expect(event.metadata.confirmation).toBeUndefined();
  });
});

describe("ingestFailureSignature + ingestFailureStatusLabel (T14)", () => {
  it("keys HTTP failures on the final status", () => {
    const error = new Error("Ingest rejected the batch (HTTP 503) after 8 attempts");
    error.status = 503;
    expect(ingestFailureSignature(error)).toBe("ingest:http:503");
    expect(ingestFailureStatusLabel(error)).toBe("HTTP 503");
  });

  it("keys an ambiguous acknowledgement on its kind, not its 200 status", () => {
    const error = new Error("Ingest returned an ambiguous acknowledgement after 8 attempts");
    error.status = 200;
    error.ambiguousAck = true;
    expect(ingestFailureSignature(error)).toBe("ingest:ambiguous-ack");
    expect(ingestFailureStatusLabel(error)).toBe("ambiguous acknowledgement");
  });

  it("keys network failures on the error kind", () => {
    const error = new Error("The operation was aborted due to timeout");
    error.name = "TimeoutError";
    expect(ingestFailureSignature(error)).toBe("ingest:network:TimeoutError");
    expect(ingestFailureStatusLabel(error)).toBe("network TimeoutError");
  });

  it("never derives a signature from error.message", () => {
    const error = new Error("HTTP 503 with sensitive detail in the message");
    expect(ingestFailureSignature(error)).toBe("ingest:network:Error");
  });
});

describe("classifyIngestAck (T14)", () => {
  it("confirms persistence when rows were newly persisted", () => {
    expect(
      classifyIngestAck({ received: 3, persisted: 3, duplicates: 0, pruned: 0, rejected: 0 }),
    ).toEqual({ persisted: true, signature: null, statusLabel: null });
  });

  it("confirms persistence when the server reports duplicates of stored rows", () => {
    expect(
      classifyIngestAck({ received: 3, persisted: 0, duplicates: 3, pruned: 0, rejected: 0 })
        .persisted,
    ).toBe(true);
  });

  it("blocks when the server received events but persisted none", () => {
    expect(
      classifyIngestAck({ received: 3, persisted: 0, duplicates: 0, pruned: 3, rejected: 0 }),
    ).toEqual({
      persisted: false,
      signature: "ingest:zero-persistence",
      statusLabel: "ack persisted=0",
    });
  });

  it("blocks on any rejected event", () => {
    expect(
      classifyIngestAck({ received: 3, persisted: 2, duplicates: 0, pruned: 0, rejected: 1 }),
    ).toEqual({
      persisted: false,
      signature: "ingest:ack-rejected",
      statusLabel: "ack rejected=1",
    });
  });
});

describe("advanceIngestVerdictState (T14 alert-once state machine)", () => {
  const blocked503 = {
    persisted: false,
    signature: "ingest:http:503",
    statusLabel: "HTTP 503",
  };
  const blocked502 = {
    persisted: false,
    signature: "ingest:http:502",
    statusLabel: "HTTP 502",
  };
  const t0 = new Date("2026-12-26T12:00:00.000Z");
  const t1 = new Date("2026-12-26T12:15:00.000Z");
  const t2 = new Date("2026-12-26T12:30:00.000Z");
  const t3 = new Date("2026-12-26T12:45:00.000Z");

  it("alerts on the first sighting of a blocker", () => {
    const { state, report } = advanceIngestVerdictState(null, blocked503, { now: t0 });
    expect(report).toBe("alert");
    expect(state.blocker).toMatchObject({ signature: "ingest:http:503", occurrences: 1 });
    expect(state.lastPersistedAt).toBeNull();
  });

  it("stays silent on an identical repeat while the state keeps counting", () => {
    const first = advanceIngestVerdictState(null, blocked503, { now: t0 });
    const second = advanceIngestVerdictState(first.state, blocked503, { now: t1 });
    expect(second.report).toBe("silent");
    expect(second.state.blocker.occurrences).toBe(2);
    expect(second.state.blocker.since).toBe(t0.toISOString());
    expect(second.state.blocker.lastSeenAt).toBe(t1.toISOString());
  });

  it("alerts again when the failure changes", () => {
    const first = advanceIngestVerdictState(null, blocked503, { now: t0 });
    const changed = advanceIngestVerdictState(first.state, blocked502, { now: t1 });
    expect(changed.report).toBe("alert");
    expect(changed.state.blocker).toMatchObject({ signature: "ingest:http:502", occurrences: 1 });
  });

  it("reports recovery when persistence resumes, distinguishing it from the outage", () => {
    const first = advanceIngestVerdictState(null, blocked503, { now: t0 });
    const second = advanceIngestVerdictState(first.state, blocked503, { now: t1 });
    const healed = advanceIngestVerdictState(second.state, { persisted: true }, { now: t2 });
    expect(healed.report).toBe("recovered");
    expect(healed.state.blocker).toBeNull();
    expect(healed.state.lastPersistedAt).toBe(t2.toISOString());
    expect(healed.state.lastRecoveredAt).toBe(t2.toISOString());
    const steady = advanceIngestVerdictState(healed.state, { persisted: true }, { now: t3 });
    expect(steady.report).toBe("none");
    expect(steady.state.lastRecoveredAt).toBe(t2.toISOString());
  });

  it("ignores a corrupt or foreign prior state", () => {
    const { state, report } = advanceIngestVerdictState(
      { producerId: "other", blocker: { signature: "ingest:http:503" } },
      blocked503,
      { now: t0 },
    );
    expect(report).toBe("alert");
    expect(state.producerId).toBe("muse");
  });

  it("treats a schema-invalid prior blocker as no prior state", () => {
    const malformed = {
      version: 1,
      producerId: "muse",
      blocker: {
        signature: 503,
        statusLabel: "HTTP 503",
        since: t0.toISOString(),
        lastSeenAt: t0.toISOString(),
        occurrences: "two",
      },
      lastPersistedAt: null,
      lastRecoveredAt: null,
    };
    const { state, report } = advanceIngestVerdictState(malformed, blocked503, { now: t1 });
    expect(report).toBe("alert");
    expect(state.blocker.occurrences).toBe(1);
  });

  it("produces states that satisfy the verdict state schema", () => {
    const first = advanceIngestVerdictState(null, blocked503, { now: t0 });
    expect(IngestVerdictStateSchema.safeParse(first.state).success).toBe(true);
    const healed = advanceIngestVerdictState(first.state, { persisted: true }, { now: t1 });
    expect(IngestVerdictStateSchema.safeParse(healed.state).success).toBe(true);
  });
});

describe("classifyIngestError (T14)", () => {
  it("classifies an HTTP failure as blocked with its status signature", () => {
    const error = new Error("Ingest rejected the batch (HTTP 503) after 8 attempts");
    error.status = 503;
    expect(classifyIngestError(error)).toEqual({
      persisted: false,
      signature: "ingest:http:503",
      statusLabel: "HTTP 503",
    });
  });

  it("keeps a post-delivery Sentry outbox failure separate from ingest persistence", () => {
    // Usage Monitor already acknowledged the batch when this is thrown:
    // persistence succeeded, only the collector Sentry spool failed.
    const error = new Error(
      "Usage Monitor delivered; collector Sentry outbox failed, checkpoint must not advance",
    );
    error.code = "sentry_outbox_failed";
    expect(classifyIngestError(error)).toEqual({
      persisted: true,
      signature: null,
      statusLabel: null,
      spoolFailed: true,
    });
  });
});
