import { describe, expect, it } from "vitest";

import {
  buildQuotaGroups,
  pickPrimarySource,
  quotaSourceFreshness,
  type QuotaSourceCandidate,
} from "../quota-groups";
import type { QuotaEventLike } from "../quota-windows";

const NOW = new Date("2026-10-12T12:00:00.000Z");

function candidate(
  partial: Partial<QuotaSourceCandidate> & Pick<QuotaSourceCandidate, "reportedAt">,
): QuotaSourceCandidate {
  return {
    source: partial.source ?? "unknown",
    sourceLabel: partial.sourceLabel ?? "Unknown",
    machine: partial.machine ?? null,
    collector: partial.collector ?? null,
    remainingPercent: partial.remainingPercent ?? 50,
    remainingUnknown: partial.remainingUnknown ?? false,
    isExhausted: partial.isExhausted ?? false,
    resetAt: partial.resetAt ?? null,
    reportedAt: partial.reportedAt,
    confirmedAt: partial.confirmedAt ?? null,
    freshness: partial.freshness ?? "fresh",
    kindRank: partial.kindRank ?? 1,
    reportedMs: Date.parse(partial.reportedAt),
    freshnessAt: partial.freshnessAt ?? partial.reportedAt,
  };
}

function claudeEvent(
  partial: Partial<QuotaEventLike> & { occurredAt: string; credits?: number | null },
): QuotaEventLike {
  return {
    provider: "anthropic",
    sourceApp: partial.sourceApp ?? "subscription-quota-collector",
    label: partial.label ?? "5-hour",
    credits: partial.credits ?? 70,
    limit: 100,
    occurredAt: partial.occurredAt,
    ...(partial.confirmedAt ? { confirmedAt: partial.confirmedAt } : {}),
    metadata: partial.metadata ?? {},
  };
}

describe("quotaSourceFreshness", () => {
  const nowMs = NOW.getTime();

  it("classifies fresh, stale, old, and expired tiers", () => {
    expect(quotaSourceFreshness("2026-10-12T11:40:00.000Z", nowMs)).toBe("fresh");
    expect(quotaSourceFreshness("2026-10-12T08:00:00.000Z", nowMs)).toBe("stale");
    expect(quotaSourceFreshness("2026-10-12T02:00:00.000Z", nowMs)).toBe("old");
    expect(quotaSourceFreshness("2026-10-09T12:00:00.000Z", nowMs)).toBe("expired");
  });
});

describe("pickPrimarySource", () => {
  const nowMs = NOW.getTime();

  it("prefers fresh CodeCaps over a fresh API collector", () => {
    const chosen = pickPrimarySource(
      [
        candidate({
          source: "api.anthropic.com",
          sourceLabel: "Anthropic API",
          reportedAt: "2026-10-12T11:58:00.000Z",
          remainingPercent: 90,
          kindRank: 2,
        }),
        candidate({
          source: "codecaps",
          sourceLabel: "CodeCaps",
          reportedAt: "2026-10-12T11:55:00.000Z",
          remainingPercent: 40,
          kindRank: 3,
        }),
      ],
      nowMs,
    );
    expect(chosen?.source).toBe("codecaps");
  });

  it("prefers a fresh collector over stale CodeCaps", () => {
    const chosen = pickPrimarySource(
      [
        candidate({
          source: "codecaps",
          sourceLabel: "CodeCaps",
          reportedAt: "2026-10-12T08:00:00.000Z",
          freshness: "stale",
          kindRank: 3,
        }),
        candidate({
          source: "api.anthropic.com",
          sourceLabel: "Anthropic API",
          reportedAt: "2026-10-12T11:59:00.000Z",
          kindRank: 2,
        }),
      ],
      nowMs,
    );
    expect(chosen?.source).toBe("api.anthropic.com");
  });

  it("breaks a five-minute tie by lower remaining percent", () => {
    const chosen = pickPrimarySource(
      [
        candidate({
          source: "api.anthropic.com",
          reportedAt: "2026-10-12T11:59:00.000Z",
          remainingPercent: 80,
          kindRank: 2,
        }),
        candidate({
          source: "claude-code",
          reportedAt: "2026-10-12T11:57:00.000Z",
          remainingPercent: 15,
          kindRank: 2,
        }),
      ],
      nowMs,
    );
    expect(chosen?.remainingPercent).toBe(15);
  });

  it("falls back to the newest stale report when nothing is fresh", () => {
    const chosen = pickPrimarySource(
      [
        candidate({
          source: "codecaps",
          reportedAt: "2026-10-12T08:00:00.000Z",
          freshness: "stale",
          kindRank: 3,
        }),
        candidate({
          source: "api.anthropic.com",
          reportedAt: "2026-10-12T09:30:00.000Z",
          freshness: "stale",
          kindRank: 2,
        }),
      ],
      nowMs,
    );
    expect(chosen?.source).toBe("api.anthropic.com");
  });

  it("returns null when every candidate is expired", () => {
    const chosen = pickPrimarySource(
      [
        candidate({
          source: "codecaps",
          reportedAt: "2026-10-09T12:00:00.000Z",
          freshness: "old",
        }),
      ],
      nowMs,
    );
    expect(chosen).toBeNull();
  });

  it("keeps an old candidate whose window has not reset yet", () => {
    const chosen = pickPrimarySource(
      [
        candidate({
          source: "api.meta.ai",
          reportedAt: "2026-10-09T12:00:00.000Z",
          freshness: "old",
          resetAt: "2026-10-19T00:00:00.000Z",
          remainingPercent: 64,
        }),
      ],
      nowMs,
    );
    expect(chosen?.remainingPercent).toBe(64);
  });

  it("returns null for an old candidate whose window already reset", () => {
    const chosen = pickPrimarySource(
      [
        candidate({
          source: "api.meta.ai",
          reportedAt: "2026-10-09T12:00:00.000Z",
          freshness: "old",
          resetAt: "2026-10-10T00:00:00.000Z",
        }),
      ],
      nowMs,
    );
    expect(chosen).toBeNull();
  });
});

describe("buildQuotaGroups", () => {
  it("merges the same window across sources and treats null credits as unknown", () => {
    const groups = buildQuotaGroups(
      [
        claudeEvent({
          occurredAt: "2026-10-12T11:55:00.000Z",
          credits: 60,
          metadata: {
            bucketId: "anthropic:five_hour",
            quotaWindow: "5h",
            source: "codecaps",
            machine: "Mac.Jays.Services",
          },
        }),
        claudeEvent({
          occurredAt: "2026-10-12T11:58:00.000Z",
          credits: 40,
          metadata: {
            bucketId: "anthropic:five_hour",
            quotaWindow: "5h",
            source: "api.anthropic.com",
          },
        }),
        claudeEvent({
          occurredAt: "2026-10-12T11:50:00.000Z",
          credits: null,
          metadata: {
            bucketId: "anthropic:five_hour",
            quotaWindow: "5h",
            source: "api.anthropic.com",
            remainingUnknown: true,
          },
        }),
      ],
      NOW,
    );

    const claude = groups.find((group) => group.provider === "anthropic");
    expect(claude?.windows).toHaveLength(1);
    const window = claude?.windows[0];
    expect(window?.displayName).toBe("5-hour");
    expect(window?.primary.source).toBe("codecaps");
    expect(window?.sources.length).toBeGreaterThanOrEqual(2);
    // The primary must appear exactly once; a duplicated entry would show up
    // twice in the QuotaSourceSelect dropdown.
    expect(
      window?.sources.filter(
        (row) => row.source === window?.primary.source && row.reportedAt === window?.primary.reportedAt,
      ),
    ).toHaveLength(1);
    const unknownRow = window?.sources.find((row) => row.remainingUnknown);
    expect(unknownRow?.remainingPercent).toBeNull();
    expect(unknownRow?.isExhausted).toBe(false);
  });

  it("omits sources older than forty-eight hours", () => {
    const groups = buildQuotaGroups(
      [
        claudeEvent({
          occurredAt: "2026-10-09T12:00:00.000Z",
          metadata: { bucketId: "anthropic:five_hour", source: "codecaps" },
        }),
      ],
      NOW,
    );
    expect(groups.find((group) => group.provider === "anthropic")?.windows ?? []).toHaveLength(0);
  });

  it("keeps a weekly window whose reset is still ahead when its last report is older than forty-eight hours", () => {
    const groups = buildQuotaGroups(
      [
        claudeEvent({
          occurredAt: "2026-10-09T12:00:00.000Z",
          credits: 64,
          label: "weekly",
          metadata: {
            bucketId: "weekly",
            quotaWindow: "weekly",
            source: "api.meta.ai",
            resetAt: "2026-10-19T00:00:00.000Z",
          },
        }),
      ],
      NOW,
    );
    const windows = groups.find((group) => group.provider === "anthropic")?.windows ?? [];
    expect(windows).toHaveLength(1);
    expect(windows[0]?.primary.remainingPercent).toBe(64);
    expect(windows[0]?.primary.freshness).toBe("old");
    expect(windows[0]?.primary.resetAt).toBe("2026-10-19T00:00:00.000Z");
  });

  it("omits an old window whose reset has already passed", () => {
    const groups = buildQuotaGroups(
      [
        claudeEvent({
          occurredAt: "2026-10-09T12:00:00.000Z",
          credits: 64,
          label: "weekly",
          metadata: {
            bucketId: "weekly",
            quotaWindow: "weekly",
            source: "api.meta.ai",
            resetAt: "2026-10-10T00:00:00.000Z",
          },
        }),
      ],
      NOW,
    );
    expect(groups.find((group) => group.provider === "anthropic")?.windows ?? []).toHaveLength(0);
  });

  it("judges freshness by a confirmation without moving the measurement time", () => {
    // Measured three hours ago (stale on its own), re-observed unchanged
    // ten minutes ago: the reading is fresh, but reportedAt still shows
    // when the measurement was taken and confirmedAt shows the distinction.
    const groups = buildQuotaGroups(
      [
        claudeEvent({
          occurredAt: "2026-10-12T09:00:00.000Z",
          confirmedAt: "2026-10-12T11:50:00.000Z",
          credits: 29,
          metadata: {
            bucketId: "anthropic:seven_day",
            quotaWindow: "weekly",
            source: "subscription-status-cli",
            resetAt: "2026-10-15T00:00:00.000Z",
          },
        }),
      ],
      NOW,
    );
    const windows = groups.find((group) => group.provider === "anthropic")?.windows ?? [];
    expect(windows).toHaveLength(1);
    expect(windows[0]?.primary.freshness).toBe("fresh");
    expect(windows[0]?.primary.reportedAt).toBe("2026-10-12T09:00:00.000Z");
    expect(windows[0]?.primary.confirmedAt).toBe("2026-10-12T11:50:00.000Z");
    expect(windows[0]?.primary.remainingPercent).toBe(29);
  });

  it("ignores a confirmation older than the measurement itself", () => {
    const groups = buildQuotaGroups(
      [
        claudeEvent({
          occurredAt: "2026-10-12T09:00:00.000Z",
          confirmedAt: "2026-10-12T08:00:00.000Z",
          credits: 29,
          metadata: {
            bucketId: "anthropic:seven_day",
            quotaWindow: "weekly",
            source: "subscription-status-cli",
            resetAt: "2026-10-15T00:00:00.000Z",
          },
        }),
      ],
      NOW,
    );
    const windows = groups.find((group) => group.provider === "anthropic")?.windows ?? [];
    expect(windows).toHaveLength(1);
    expect(windows[0]?.primary.freshness).toBe("stale");
    expect(windows[0]?.primary.confirmedAt).toBeNull();
  });

  it("keeps a confirmed window visible past the age expiry its measurement alone would hit", () => {
    // Three days old with a passed reset would expire unconfirmed; a
    // confirmation ten minutes ago (the producer re-observed the same
    // values, reset included) keeps it current instead.
    const groups = buildQuotaGroups(
      [
        claudeEvent({
          occurredAt: "2026-10-09T12:00:00.000Z",
          confirmedAt: "2026-10-12T11:50:00.000Z",
          credits: 64,
          label: "weekly",
          metadata: {
            bucketId: "weekly",
            quotaWindow: "weekly",
            source: "api.meta.ai",
            resetAt: "2026-10-10T00:00:00.000Z",
          },
        }),
      ],
      NOW,
    );
    const windows = groups.find((group) => group.provider === "anthropic")?.windows ?? [];
    expect(windows).toHaveLength(1);
    expect(windows[0]?.primary.freshness).toBe("fresh");
  });
});

describe("pickPrimarySource with confirmations", () => {
  const nowMs = NOW.getTime();

  it("treats a confirmed-old candidate as fresh without changing its measurement order", () => {
    const chosen = pickPrimarySource(
      [
        candidate({
          source: "codecaps",
          reportedAt: "2026-10-12T09:00:00.000Z",
          confirmedAt: "2026-10-12T11:50:00.000Z",
          freshnessAt: "2026-10-12T11:50:00.000Z",
          freshness: "stale",
          kindRank: 3,
        }),
      ],
      nowMs,
    );
    expect(chosen?.source).toBe("codecaps");
    expect(chosen?.reportedAt).toBe("2026-10-12T09:00:00.000Z");
  });
});
