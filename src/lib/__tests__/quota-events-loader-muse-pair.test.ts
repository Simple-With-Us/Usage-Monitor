import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({
  prisma: { externalUsageEvent: { findMany: vi.fn() }, $queryRaw: vi.fn() },
}));
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));

import { attachQuotaConfirmations } from "@/lib/quota-events-loader";
import { projectQuotaWindows, type QuotaEventLike } from "@/lib/quota-windows";

// CC-237 regression: the Muse Assist pair as the VM collector emits it
// (producer htch-runtime).  Weekly measurement is fresh; the no-reset
// Extra ("balance") measurement is ~2.3 days old with fresh matching
// confirmations every 15 minutes.  The Extra's survival in quotaGroups
// depends ENTIRELY on the confirmation join: unconfirmed, its age passes
// the group builder's 48h expiry and, carrying no reset, it is dropped
// from quotaGroups while staying in windows[].  These cases pin both
// halves of that mechanism so a future change cannot silently re-break
// the confirmed path.

const NOW = new Date("2026-12-10T23:56:00.000Z");
const PLAN = "The user is on the Power subscription";

function measurement(input: {
  bucketId: string;
  label: string;
  quotaWindow: string;
  credits: number;
  resetAt: string | null;
  occurredAt: string;
  asString: boolean;
}): QuotaEventLike {
  const metadata = {
    bucketId: input.bucketId,
    quotaWindow: input.quotaWindow,
    resetAt: input.resetAt,
    planType: PLAN,
    source: "subscription-status-cli",
    _producerInstanceId: "htch-runtime",
  };
  return {
    provider: "muse",
    service: "muse",
    sourceApp: "muse-usage-collector",
    label: input.label,
    credits: input.credits,
    limit: 100,
    occurredAt: input.occurredAt,
    metadata: input.asString ? JSON.stringify(metadata) : metadata,
  };
}

function confirmation(input: {
  bucketId: string;
  label: string;
  quotaWindow: string;
  confirmedCredits: number;
  confirmedResetAt: string | null;
  occurredAt: string;
  asString: boolean;
}): QuotaEventLike {
  const metadata = {
    bucketId: input.bucketId,
    quotaWindow: input.quotaWindow,
    resetAt: input.confirmedResetAt,
    planType: PLAN,
    source: "subscription-status-cli",
    _producerInstanceId: "htch-runtime",
    confirmation: true,
    confirmedCredits: input.confirmedCredits,
    confirmedResetAt: input.confirmedResetAt,
    confirmedPlanType: PLAN,
  };
  return {
    provider: "muse",
    service: "muse",
    sourceApp: "muse-usage-collector",
    label: input.label,
    credits: null,
    limit: 100,
    occurredAt: input.occurredAt,
    metadata: input.asString ? JSON.stringify(metadata) : metadata,
  };
}

function pair(asString: boolean) {
  const weekly = measurement({
    bucketId: "muse:free-weekly",
    label: "Weekly",
    quotaWindow: "weekly",
    credits: 93,
    resetAt: "2026-12-17T01:18:00.000Z",
    occurredAt: "2026-12-10T22:40:50.437Z",
    asString,
  });
  const extra = measurement({
    bucketId: "muse:additional-tokens",
    label: "Additional tokens",
    quotaWindow: "balance",
    credits: 81,
    resetAt: null,
    occurredAt: "2026-12-08T11:40:00.000Z",
    asString,
  });
  const weeklyConf = confirmation({
    bucketId: "muse:free-weekly",
    label: "Weekly",
    quotaWindow: "weekly",
    confirmedCredits: 93,
    confirmedResetAt: "2026-12-17T01:18:00.000Z",
    occurredAt: "2026-12-10T23:55:00.000Z",
    asString,
  });
  const extraConf = confirmation({
    bucketId: "muse:additional-tokens",
    label: "Additional tokens",
    quotaWindow: "balance",
    confirmedCredits: 81,
    confirmedResetAt: null,
    occurredAt: "2026-12-10T23:55:00.000Z",
    asString,
  });
  return { weekly, extra, weeklyConf, extraConf };
}

describe.each([
  { form: "object metadata", asString: false },
  { form: "JSON-string metadata (SQLite TEXT column)", asString: true },
])("CC-237 Muse pair — $form", ({ asString }) => {
  it("attaches the fresh confirmation to the 2.3-day-old no-reset Extra", () => {
    const { weekly, extra, weeklyConf, extraConf } = pair(asString);
    const out = attachQuotaConfirmations([weekly, extra], [weeklyConf, extraConf]);
    const extraOut = out.find((e) => e.label === "Additional tokens");
    const weeklyOut = out.find((e) => e.label === "Weekly");
    expect(weeklyOut?.confirmedAt).toBe("2026-12-10T23:55:00.000Z");
    expect(extraOut?.confirmedAt).toBe("2026-12-10T23:55:00.000Z");
  });

  it("projects BOTH series into windows[] and quotaGroups[]", () => {
    const { weekly, extra, weeklyConf, extraConf } = pair(asString);
    const events = attachQuotaConfirmations([weekly, extra], [weeklyConf, extraConf]);
    const res = projectQuotaWindows(events, NOW);
    const groupWindows =
      res.quotaGroups?.flatMap((g) => g.windows.map((w) => g.provider + ":" + w.windowKey)) ?? [];
    expect(res.windows.length).toBe(2);
    expect(groupWindows.length).toBe(2);
  });

  it("WITHOUT the confirmation attach, the Extra is dropped from quotaGroups (48h expiry, no reset) but stays in windows[]", () => {
    const { weekly, extra } = pair(asString);
    const res = projectQuotaWindows([weekly, extra], NOW);
    expect(res.windows.length).toBe(2);
    const groupWindows =
      res.quotaGroups?.flatMap((g) => g.windows.map((w) => g.provider + ":" + w.windowKey)) ?? [];
    expect(groupWindows.length).toBe(1);
  });
});
