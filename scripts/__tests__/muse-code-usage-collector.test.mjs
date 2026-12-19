import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  MUSE_CODE_PRODUCER_ID,
  collectMuseCode,
  livenessStatusForMuseCodeResult,
  museCodePollDiagnostics,
  museCodePollDiagnosticsLine,
  fetchMuseCodeKey,
  noAllowanceReasonFromMuseUsage,
  quotaEventsFromMuseCode,
  quotaReadingsFromMuseCode,
  payloadFromMuseUsage,
  readMuseCodeAccessTokenFromKeychain,
  readMuseUsageStateViaCli,
  readMuseUsageViaCli,
} from "../muse-code-usage-collector.mjs";
import { buildProducerLivenessEvent } from "../lib/quota-event.mjs";

const OBSERVED = new Date("2026-09-15T12:00:00.000Z");
const OBSERVED_ISO = OBSERVED.toISOString();

function goodPayload(overrides = {}) {
  return {
    is_subs_active: true,
    subs_usage: {
      window: {
        used_percent: 25,
        // 1_758_990_000 -> 2025-09-27T16:20:00.000Z
        resets_at: 1_758_990_000,
        window_duration_mins: 300,
      },
      weekly: {
        used_percent: 60,
        // 1_759_248_000 -> 2025-10-01T08:00:00.000Z
        resets_at: 1_759_248_000,
      },
    },
    ...overrides,
  };
}

describe("quotaReadingsFromMuseCode", () => {
  it("returns both windows with remaining = 100 - used and ISO resetAt from epoch seconds", () => {
    const readings = quotaReadingsFromMuseCode(goodPayload(), { observedAt: OBSERVED });
    expect(readings).toHaveLength(2);

    const fiveHour = readings.find((r) => r.bucketId === "rolling-5h");
    expect(fiveHour).toBeDefined();
    expect(fiveHour.label).toBe("5h window");
    expect(fiveHour.quotaWindow).toBe("5h");
    expect(fiveHour.remainingPercent).toBe(75);
    expect(fiveHour.usedPercent).toBe(25);
    expect(fiveHour.resetAt).toBe("2025-09-27T16:20:00.000Z");
    expect(fiveHour.remainingUnknown).toBe(false);

    const weekly = readings.find((r) => r.bucketId === "weekly");
    expect(weekly).toBeDefined();
    expect(weekly.label).toBe("weekly");
    expect(weekly.quotaWindow).toBe("weekly");
    expect(weekly.remainingPercent).toBe(40);
    expect(weekly.usedPercent).toBe(60);
    expect(weekly.resetAt).toBe("2025-09-30T16:00:00.000Z");
  });

  it("emits zero events when is_subs_active is false (no fake 0%)", () => {
    const readings = quotaReadingsFromMuseCode(
      goodPayload({ is_subs_active: false }),
      { observedAt: OBSERVED },
    );
    expect(readings).toEqual([]);
  });

  it("passes the payload's own is_subs_active through instead of hardcoding true", () => {
    const payload = goodPayload();
    delete payload.is_subs_active;
    const readings = quotaReadingsFromMuseCode(payload, { observedAt: OBSERVED });
    expect(readings.length).toBeGreaterThan(0);
    for (const reading of readings) {
      expect("is_subs_active" in (reading.metadataExtras ?? {})).toBe(true);
      expect(reading.metadataExtras.is_subs_active).toBeUndefined();
    }
    const withTrue = quotaReadingsFromMuseCode(goodPayload({ is_subs_active: true }), {
      observedAt: OBSERVED,
    });
    for (const reading of withTrue) {
      expect(reading.metadataExtras.is_subs_active).toBe(true);
    }
  });

  it("skips cleanly when subs_usage is missing entirely (no throw, no events)", () => {
    const readings = quotaReadingsFromMuseCode({ is_subs_active: true }, { observedAt: OBSERVED });
    expect(readings).toEqual([]);
  });

  it("skips cleanly when subs_usage is null", () => {
    const readings = quotaReadingsFromMuseCode(
      { is_subs_active: true, subs_usage: null },
      { observedAt: OBSERVED },
    );
    expect(readings).toEqual([]);
  });

  it("skips cleanly when neither window block has a finite used_percent", () => {
    const readings = quotaReadingsFromMuseCode(
      {
        is_subs_active: true,
        subs_usage: {
          window: { used_percent: "nope", resets_at: 1 },
          weekly: { used_percent: null, resets_at: 1 },
        },
      },
      { observedAt: OBSERVED },
    );
    expect(readings).toEqual([]);
  });

  it("emits one window when only the rolling block is present", () => {
    const readings = quotaReadingsFromMuseCode(
      {
        is_subs_active: true,
        subs_usage: {
          window: { used_percent: 10, resets_at: 1_758_990_000 },
        },
      },
      { observedAt: OBSERVED },
    );
    expect(readings).toHaveLength(1);
    expect(readings[0].bucketId).toBe("rolling-5h");
    expect(readings[0].remainingPercent).toBe(90);
  });

  it("clamps remaining into 0-100 (e.g. used=147 invalidates)", () => {
    const readings = quotaReadingsFromMuseCode(
      goodPayload({
        subs_usage: {
          window: { used_percent: 147, resets_at: 1_758_990_000 },
          weekly: { used_percent: 60, resets_at: 1_759_248_000 },
        },
      }),
      { observedAt: OBSERVED },
    );
    const fiveHour = readings.find((r) => r.bucketId === "rolling-5h");
    expect(fiveHour.remainingPercent).toBe(0);
    expect(fiveHour.isExhausted).toBe(true);
  });
});

describe("quotaEventsFromMuseCode (canonical event shape)", () => {
  it("emits Antigravity-compatible events with credits=remaining, limit=100", () => {
    const events = quotaEventsFromMuseCode(goodPayload(), OBSERVED);
    expect(events).toHaveLength(2);
    for (const event of events) {
      expect(event.metricType).toBe("quota");
      expect(event.provider).toBe("muse-code");
      expect(event.service).toBe("muse-code");
      expect(event.limit).toBe(100);
      expect(event.billingMode).toBe("actual");
      expect(event.confidence).toBe("actual");
      expect(event.occurredAt).toBe(OBSERVED_ISO);
      expect(event.metadata.source).toBe("api.meta.ai");
      expect(event.metadata.scale).toBe("percent_0_100");
      // Owner scope note (2026-10-05): is_subs_active is the only tier
      // signal the reversed /muse-code/key payload exposes, and it MUST
      // survive into the emitted event's metadata on both windows.
      expect(event.metadata.is_subs_active).toBe(true);
    }
    const fiveHour = events.find((e) => e.label === "5h window");
    expect(fiveHour.credits).toBe(75);
    expect(fiveHour.metadata.usedPercent).toBe(25);
    expect(fiveHour.metadata.quotaWindow).toBe("5h");
    expect(fiveHour.metadata.resetAt).toBe("2025-09-27T16:20:00.000Z");
    const weekly = events.find((e) => e.label === "weekly");
    expect(weekly.credits).toBe(40);
    expect(weekly.metadata.usedPercent).toBe(60);
    expect(weekly.metadata.quotaWindow).toBe("weekly");
    expect(weekly.metadata.resetAt).toBe("2025-09-30T16:00:00.000Z");
  });

  it("returns an empty event list for an inactive subscription", () => {
    expect(
      quotaEventsFromMuseCode(goodPayload({ is_subs_active: false }), OBSERVED),
    ).toEqual([]);
  });
});

describe("fetchMuseCodeKey (HTTP shape)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("POSTs to the exact URL with the required headers, redirect:'manual', and body '{}'", async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(JSON.stringify(goodPayload()), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    const result = await fetchMuseCodeKey("dummy-token", { fetchImpl });

    expect(result.is_subs_active).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [calledUrl, init] = fetchImpl.mock.calls[0];
    expect(calledUrl).toBe("https://api.meta.ai/muse-code/key");
    expect(init.method).toBe("POST");
    expect(init.redirect).toBe("manual");
    expect(init.body).toBe("{}");

    const headers = init.headers;
    expect(headers["x-api-version"]).toBe("1.0.0");
    expect(headers.accept).toBe("application/json");
    expect(headers["content-type"]).toBe("application/json");
    // Presence-only assertion: we never want to log/assert the bearer value
    expect(headers.authorization).toBe("Bearer dummy-token");
    // The string "dummy-token" must NOT appear anywhere outside the bearer header,
    // because that's exactly how accidental logging starts.
    expect(init.body).not.toContain("dummy-token");
  });

  it("throws (does NOT follow) on a 3xx redirect", async () => {
    const fetchImpl = vi.fn(async () => ({
      status: 302,
      type: "opaqueredirect",
      ok: false,
      json: async () => {
        throw new Error("should not be read on redirect");
      },
    }));

    await expect(fetchMuseCodeKey("dummy-token", { fetchImpl })).rejects.toThrow(
      /unexpected redirect/i,
    );
  });

  it("maps 401 to a typed auth-required error and never touches the body", async () => {
    let bodyRead = false;
    const fetchImpl = vi.fn(async () => ({
      status: 401,
      ok: false,
      // `body` carries the API key id and account email; we must never read
      // it into an error message that could end up in logs.
      json: async () => {
        bodyRead = true;
        return { api_key: "ak_live_REDACTED", email: "test@example.com" };
      },
    }));

    let caught;
    try {
      await fetchMuseCodeKey("dummy-token", { fetchImpl });
    } catch (error) {
      caught = error;
    } finally {
      expect(bodyRead).toBe(false);
    }
    expect(caught).toBeInstanceOf(Error);
    expect(caught.message).toMatch(/authorization required from api\.meta\.ai \(HTTP 401\)/);
    expect(caught.code).toBe("MUSE_CODE_AUTH_REQUIRED");
  });

  it("throws a generic HTTP error on other non-2xx statuses", async () => {
    const fetchImpl = vi.fn(async () => ({
      status: 500,
      ok: false,
      json: async () => ({}),
    }));

    await expect(fetchMuseCodeKey("dummy-token", { fetchImpl })).rejects.toThrow(
      /HTTP 500 from api\.meta\.ai/,
    );
  });
});

describe("readMuseCodeAccessTokenFromKeychain", () => {
  let logSpy;
  beforeEach(() => {
    logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(() => {
    logSpy.mockRestore();
  });

  it("returns the access_token when the keychain JSON parses on darwin", async () => {
    const stdout = JSON.stringify({ access_token: "tk_live_FIXTURE" });
    const execFileImpl = vi.fn(async () => ({ stdout }));
    const token = await readMuseCodeAccessTokenFromKeychain({ execFileImpl, platform: "darwin" });
    expect(token).toBe("tk_live_FIXTURE");
    const [bin, args] = execFileImpl.mock.calls[0];
    expect(bin).toBe("security");
    expect(args).toEqual(["find-generic-password", "-s", "ai.meta.dev.credentials", "-a", "meta", "-w"]);
  });

  it("logs the Always-Allow message and returns null when execFile rejects with SIGTERM (keychain ACL timeout)", async () => {
    const error = new Error("killed");
    error.killed = true;
    error.signal = "SIGTERM";
    const execFileImpl = vi.fn(async () => {
      throw error;
    });
    const token = await readMuseCodeAccessTokenFromKeychain({
      execFileImpl,
      platform: "darwin",
      timeoutMs: 9_000,
    });
    expect(token).toBeNull();
    // Verify the explicit message that Jay will see in launchd logs.
    const lines = logSpy.mock.calls.map((args) => String(args[0])).join("\n");
    expect(lines).toMatch(/Always Allow/);
    expect(lines).toMatch(/ai\.meta\.dev\.credentials/);
    expect(lines).toMatch(/Skipping this run \(exit 0, zero events\)/);
    expect(lines).not.toContain("tk_live_FIXTURE");
  });

  it("logs the Always-Allow message and returns null when execFile rejects with a non-zero exit (e.g. ACL denied rc=36)", async () => {
    const error = new Error("security: SecKeychainSearchCopyNext");
    error.code = 36;
    const execFileImpl = vi.fn(async () => {
      throw error;
    });
    const token = await readMuseCodeAccessTokenFromKeychain({
      execFileImpl,
      platform: "darwin",
    });
    expect(token).toBeNull();
    const lines = logSpy.mock.calls.map((args) => String(args[0])).join("\n");
    expect(lines).toMatch(/Always Allow/);
    expect(lines).toMatch(/ai\.meta\.dev\.credentials/);
  });

  it("returns null and logs the non-darwin hint on a non-darwin platform", async () => {
    const execFileImpl = vi.fn();
    const token = await readMuseCodeAccessTokenFromKeychain({
      execFileImpl,
      platform: "linux",
    });
    expect(token).toBeNull();
    expect(execFileImpl).not.toHaveBeenCalled();
    const lines = logSpy.mock.calls.map((args) => String(args[0])).join("\n");
    expect(lines).toMatch(/not on macOS/i);
    expect(lines).toMatch(/ai\.meta\.dev\.credentials/);
  });

  it("returns null when stdout is empty", async () => {
    const execFileImpl = vi.fn(async () => ({ stdout: "  " }));
    expect(await readMuseCodeAccessTokenFromKeychain({ execFileImpl, platform: "darwin" })).toBeNull();
  });

  it("returns null and logs a hint when stdout is non-JSON", async () => {
    const execFileImpl = vi.fn(async () => ({ stdout: "not json at all" }));
    const token = await readMuseCodeAccessTokenFromKeychain({
      execFileImpl,
      platform: "darwin",
    });
    expect(token).toBeNull();
    const lines = logSpy.mock.calls.map((args) => String(args[0])).join("\n");
    expect(lines).toMatch(/non-JSON content/);
  });

  it("returns null when JSON has no access_token string", async () => {
    const execFileImpl = vi.fn(async () => ({ stdout: JSON.stringify({ other: "field" }) }));
    expect(
      await readMuseCodeAccessTokenFromKeychain({ execFileImpl, platform: "darwin" }),
    ).toBeNull();
  });
});

describe("collectMuseCode wiring", () => {
  let logSpy;
  beforeEach(() => {
    logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(() => {
    logSpy.mockRestore();
  });

  it("returns status=skipped when the keychain is unavailable (no fetch, no events)", async () => {
    const execFileImpl = vi.fn();
    const fetchImpl = vi.fn();
    const result = await collectMuseCode({
      execFileImpl,
      fetchImpl,
      platform: "linux",
      source: "keychain",
      now: OBSERVED,
    });
    expect(result.status).toBe("skipped");
    expect(result.reason).toBe("access-token-missing");
    expect(result.events).toEqual([]);
    expect(execFileImpl).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("fetches /muse-code/key once and emits both windows when the keychain works", async () => {
    const execFileImpl = vi.fn(async () => ({
      stdout: JSON.stringify({ access_token: "tk_live_FIXTURE" }),
    }));
    const fetchImpl = vi.fn(async () =>
      new Response(JSON.stringify(goodPayload()), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    const result = await collectMuseCode({
      execFileImpl,
      fetchImpl,
      platform: "darwin",
      source: "keychain",
    });
    expect(result.status).toBe("ok");
    expect(result.events).toHaveLength(2);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [calledUrl, init] = fetchImpl.mock.calls[0];
    expect(calledUrl).toBe("https://api.meta.ai/muse-code/key");
    // Bearer value never appears in the body — that is how accidental
    // logging of the access token starts.
    expect(init.body).toBe("{}");
    expect(init.body).not.toContain("tk_live_FIXTURE");
  });

  it("skips cleanly when Meta rejects the keychain token (401)", async () => {
    const execFileImpl = vi.fn(async () => ({
      stdout: JSON.stringify({ access_token: "tk_live_FIXTURE" }),
    }));
    const fetchImpl = vi.fn(async () => ({
      status: 401,
      ok: false,
      json: async () => ({}),
    }));
    const result = await collectMuseCode({
      execFileImpl,
      fetchImpl,
      platform: "darwin",
      source: "keychain",
    });
    expect(result.status).toBe("skipped");
    expect(result.reason).toBe("access-token-rejected");
    expect(result.events).toEqual([]);
  });

  it("emits zero events when the payload reports is_subs_active=false", async () => {
    const execFileImpl = vi.fn(async () => ({
      stdout: JSON.stringify({ access_token: "tk_live_FIXTURE" }),
    }));
    const fetchImpl = vi.fn(async () =>
      new Response(JSON.stringify(goodPayload({ is_subs_active: false })), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    const result = await collectMuseCode({
      execFileImpl,
      fetchImpl,
      platform: "darwin",
      source: "keychain",
    });
    expect(result.status).toBe("skipped");
    expect(result.reason).toBe("no-quota-windows");
    expect(result.events).toEqual([]);
  });
});

describe("muse CLI source (default, no keychain call)", () => {
  const usageJson = JSON.stringify({
    schemaVersion: 1,
    allowance: {
      tier: "x",
      window: { usedPercent: 1, resetsAtMs: 1795485725000 },
      weekly: { usedPercent: 18, resetsAtMs: 1795996800000 },
    },
  });
  let logSpy;
  beforeEach(() => {
    logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(() => {
    logSpy.mockRestore();
  });

  it("emits both windows from `muse usage --json` and never calls security or fetch", async () => {
    const execFileImpl = vi.fn(async () => ({ stdout: usageJson }));
    const fetchImpl = vi.fn();
    const result = await collectMuseCode({ execFileImpl, fetchImpl, now: OBSERVED });
    expect(result.status).toBe("ok");
    expect(result.events).toHaveLength(2);
    expect(execFileImpl).toHaveBeenCalledTimes(1);
    expect(execFileImpl.mock.calls[0][0]).not.toBe("security");
    expect(execFileImpl.mock.calls[0][1]).toEqual(["usage", "--json"]);
    expect(fetchImpl).not.toHaveBeenCalled();
    const used = result.events.map((e) => e.credits).sort((a, b) => a - b);
    expect(used).toEqual([82, 99]);
  });

  it("skips with muse-cli-unavailable when the CLI fails or prints non-JSON", async () => {
    const failing = vi.fn(async () => {
      throw new Error("not logged in");
    });
    expect((await collectMuseCode({ execFileImpl: failing, now: OBSERVED })).reason).toBe(
      "muse-cli-unavailable",
    );
    const junk = vi.fn(async () => ({ stdout: "nope" }));
    expect((await collectMuseCode({ execFileImpl: junk, now: OBSERVED })).reason).toBe(
      "muse-cli-unavailable",
    );
  });

  it("payloadFromMuseUsage rejects a missing allowance and copies only numbers", async () => {
    expect(payloadFromMuseUsage({})).toBeNull();
    expect(payloadFromMuseUsage(null)).toBeNull();
    const p = payloadFromMuseUsage(JSON.parse(usageJson));
    expect(p.subs_usage.window).toEqual({ used_percent: 1, resets_at: 1795485725000 });
    expect(await readMuseUsageViaCli({ execFileImpl: async () => ({ stdout: usageJson }) })).toEqual(p);
  });

  // The exact document the CLI printed live on 2026-12-07 after the 5h
  // window rolled over: the subscription is live, the new window has not
  // started, and the server sent no usage object at all.
  const noUsageJson = JSON.stringify({
    schemaVersion: 1,
    allowance: null,
    reason: "server_sent_no_usage",
    hint: "the server sent no usage data for this subscription; this can happen before your first use in a new window",
  });

  it("publishes nothing when the CLI reports server_sent_no_usage (diagnostic kept)", async () => {
    const execFileImpl = vi.fn(async () => ({ stdout: noUsageJson }));
    const result = await collectMuseCode({ execFileImpl, now: OBSERVED });
    expect(result.status).toBe("skipped");
    expect(result.reason).toBe("muse-cli-no-usage");
    expect(result.events).toEqual([]);
    // The allowlisted poll diagnostic still records the class, so the log
    // alone distinguishes a no-usage poll from a dead CLI — but no numeric
    // quota and no reset leave the collector for this poll.
    expect(result.diagnostics).toEqual({
      responseClass: "server_sent_no_usage",
      rawWeeklyPresent: false,
      normalizedWeeklyPresent: false,
    });
    expect(museCodePollDiagnosticsLine(result.diagnostics)).toBe(
      "poll diagnostics: response-class=server_sent_no_usage raw-weekly-present=false normalized-weekly-present=false",
    );
  });

  it("skips with muse-cli-no-allowance when the CLI states another reason", async () => {
    const execFileImpl = vi.fn(async () => ({
      stdout: JSON.stringify({ schemaVersion: 1, allowance: null, reason: "no_active_subscription" }),
    }));
    const result = await collectMuseCode({ execFileImpl, now: OBSERVED });
    expect(result.status).toBe("skipped");
    expect(result.reason).toBe("muse-cli-no-allowance");
    expect(result.events).toEqual([]);
  });

  it("readMuseUsageStateViaCli classifies payload, no-usage, no-allowance and unavailable", async () => {
    const payloadState = await readMuseUsageStateViaCli({
      execFileImpl: async () => ({ stdout: usageJson }),
    });
    expect(payloadState.kind).toBe("payload");
    expect(payloadState.payload.subs_usage.weekly.used_percent).toBe(18);
    expect(
      await readMuseUsageStateViaCli({ execFileImpl: async () => ({ stdout: noUsageJson }) }),
    ).toEqual({ kind: "no-usage", reason: "server_sent_no_usage" });
    expect(
      await readMuseUsageStateViaCli({
        execFileImpl: async () => ({
          stdout: JSON.stringify({ allowance: null, reason: "no_active_subscription" }),
        }),
      }),
    ).toEqual({ kind: "no-allowance", reason: "no_active_subscription" });
    expect(
      await readMuseUsageStateViaCli({
        execFileImpl: async () => {
          throw new Error("not logged in");
        },
      }),
    ).toEqual({ kind: "unavailable" });
    expect(
      await readMuseUsageStateViaCli({ execFileImpl: async () => ({ stdout: "nope" }) }),
    ).toEqual({ kind: "unavailable" });
    // The payload-or-null wrapper still collapses every non-payload state.
    expect(await readMuseUsageViaCli({ execFileImpl: async () => ({ stdout: noUsageJson }) })).toBeNull();
  });

  it("readMuseUsageStateViaCli retries a transient CLI failure once", async () => {
    let calls = 0;
    const state = await readMuseUsageStateViaCli({
      retryDelayMs: 0,
      execFileImpl: async () => {
        calls += 1;
        if (calls === 1) throw new Error("timed out");
        return { stdout: usageJson };
      },
    });
    expect(state.kind).toBe("payload");
    expect(calls).toBe(2);

    let failingCalls = 0;
    const unavailable = await readMuseUsageStateViaCli({
      retryDelayMs: 0,
      execFileImpl: async () => {
        failingCalls += 1;
        throw new Error("not logged in");
      },
    });
    expect(unavailable).toEqual({ kind: "unavailable" });
    expect(failingCalls).toBe(2);
  });

  it("noAllowanceReasonFromMuseUsage only fires on a null allowance carrying a reason", () => {
    expect(noAllowanceReasonFromMuseUsage(JSON.parse(noUsageJson))).toBe("server_sent_no_usage");
    expect(noAllowanceReasonFromMuseUsage(JSON.parse(usageJson))).toBeNull();
    expect(noAllowanceReasonFromMuseUsage({ allowance: null })).toBeNull();
    expect(noAllowanceReasonFromMuseUsage({ allowance: null, reason: 42 })).toBeNull();
    expect(noAllowanceReasonFromMuseUsage(null)).toBeNull();
    expect(noAllowanceReasonFromMuseUsage("server_sent_no_usage")).toBeNull();
  });
});

describe("shared-contract compliance", () => {
  it("every event validates against the v2 ingest event schema", async () => {
    const { UsageTelemetryV2EventSchema } = await import("@jaywedgeworth22/congress-trading-shared");
    for (const event of quotaEventsFromMuseCode(goodPayload(), OBSERVED)) {
      const parsed = UsageTelemetryV2EventSchema.safeParse(event);
      expect(
        parsed.success,
        `${event.label}: ${JSON.stringify(parsed.error?.issues ?? [])}`,
      ).toBe(true);
    }
  });

  it("uses the muse-code producer id consistently with the rest of the collector", () => {
    expect(MUSE_CODE_PRODUCER_ID).toBe("muse-code");
    for (const event of quotaEventsFromMuseCode(goodPayload(), OBSERVED)) {
      expect(event.provider).toBe("muse-code");
      expect(event.service).toBe("muse-code");
    }
  });
});
describe("producer liveness", () => {
  it("maps every collect result onto the shared liveness vocabulary", () => {
    expect(livenessStatusForMuseCodeResult({ status: "ok", events: [{}] })).toBe("ok");
    expect(
      livenessStatusForMuseCodeResult({ status: "skipped", reason: "muse-cli-no-usage", events: [] }),
    ).toBe("no_usage");
    expect(
      livenessStatusForMuseCodeResult({ status: "skipped", reason: "muse-cli-no-allowance", events: [] }),
    ).toBe("no_allowance");
    expect(
      livenessStatusForMuseCodeResult({ status: "skipped", reason: "muse-cli-unavailable", events: [] }),
    ).toBe("unavailable");
    expect(
      livenessStatusForMuseCodeResult({ status: "skipped", reason: "no-quota-windows", events: [] }),
    ).toBe("no_quota_windows");
    expect(
      livenessStatusForMuseCodeResult({ status: "skipped", reason: "access-token-missing", events: [] }),
    ).toBe("access_token_missing");
    expect(
      livenessStatusForMuseCodeResult({ status: "skipped", reason: "access-token-rejected", events: [] }),
    ).toBe("access_token_rejected");
  });

  it("builds a liveness event with no measurement fields that validates against the v2 schema", async () => {
    const { UsageTelemetryV2EventSchema } = await import("@jaywedgeworth22/congress-trading-shared");
    const event = buildProducerLivenessEvent({
      provider: "muse-code",
      service: "muse-code",
      source: "api.meta.ai",
      status: "no_usage",
      occurredAtIso: OBSERVED_ISO,
    });
    expect(event.metricType).toBe("health");
    expect(event.credits).toBeUndefined();
    expect(event.limit).toBeUndefined();
    expect(event.quantity).toBeUndefined();
    expect(event.metadata.livenessStatus).toBe("no_usage");
    expect(event.eventId).toBe(`liveness:muse-code:${OBSERVED_ISO}`);
    const parsed = UsageTelemetryV2EventSchema.safeParse(event);
    expect(parsed.success, JSON.stringify(parsed.error?.issues ?? [])).toBe(true);
  });
});

describe("museCodePollDiagnostics (CC-237 allowlisted poll diagnostics)", () => {
  it("classifies a both-windows payload with the weekly normalized", () => {
    const payload = goodPayload();
    const events = quotaEventsFromMuseCode(payload, OBSERVED);
    expect(museCodePollDiagnostics(payload, events)).toEqual({
      responseClass: "windows_both",
      rawWeeklyPresent: true,
      normalizedWeeklyPresent: true,
    });
  });

  it("classifies window_only when the raw payload carries no weekly object", () => {
    const payload = goodPayload();
    delete payload.subs_usage.weekly;
    const events = quotaEventsFromMuseCode(payload, OBSERVED);
    expect(museCodePollDiagnostics(payload, events)).toEqual({
      responseClass: "window_only",
      rawWeeklyPresent: false,
      normalizedWeeklyPresent: false,
    });
  });

  it("classifies weekly_only when the raw payload carries no 5h window object", () => {
    const payload = goodPayload();
    delete payload.subs_usage.window;
    const events = quotaEventsFromMuseCode(payload, OBSERVED);
    expect(museCodePollDiagnostics(payload, events)).toEqual({
      responseClass: "weekly_only",
      rawWeeklyPresent: true,
      normalizedWeeklyPresent: true,
    });
  });

  it("keeps raw and normalized weekly presence apart when the weekly does not parse", () => {
    const payload = goodPayload({
      subs_usage: {
        window: { used_percent: 25, resets_at: 1_758_990_000 },
        weekly: { used_percent: "nope", resets_at: 1_759_248_000 },
      },
    });
    const events = quotaEventsFromMuseCode(payload, OBSERVED);
    expect(museCodePollDiagnostics(payload, events)).toEqual({
      responseClass: "windows_both",
      rawWeeklyPresent: true,
      normalizedWeeklyPresent: false,
    });
  });

  it("classifies absent and inactive payloads without inventing a weekly", () => {
    expect(museCodePollDiagnostics(null, []).responseClass).toBe("no_payload");
    expect(museCodePollDiagnostics({}, []).responseClass).toBe("subs_usage_absent");
    expect(
      museCodePollDiagnostics(goodPayload({ is_subs_active: false }), []).responseClass,
    ).toBe("subs_inactive");
    expect(
      museCodePollDiagnostics({ subs_usage: {} }, []).responseClass,
    ).toBe("windows_none");
  });

  it("renders exactly the three allowlisted fields and nothing else", () => {
    expect(
      museCodePollDiagnosticsLine({
        responseClass: "window_only",
        rawWeeklyPresent: false,
        normalizedWeeklyPresent: false,
      }),
    ).toBe(
      "poll diagnostics: response-class=window_only raw-weekly-present=false normalized-weekly-present=false",
    );
  });
});

describe("no-usage poll sequence (regression fixture: synthetic 100% event)", () => {
  let logSpy;
  beforeEach(() => {
    logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(() => {
    logSpy.mockRestore();
  });

  const RESET_1_MS = 1795485725000;
  const WEEKLY_RESET_MS = 1795996800000;
  const RESET_3_MS = 1795572125000;

  const realPollJson = (windowUsedPercent, windowResetsAtMs, weeklyUsedPercent, weeklyResetsAtMs) =>
    JSON.stringify({
      schemaVersion: 1,
      allowance: {
        tier: "x",
        window: { usedPercent: windowUsedPercent, resetsAtMs: windowResetsAtMs },
        weekly: { usedPercent: weeklyUsedPercent, resetsAtMs: weeklyResetsAtMs },
      },
    });

  // The exact document shape the CLI prints for the allowance-null /
  // server_sent_no_usage class (see the muse CLI source suite above).
  const noUsagePollJson = JSON.stringify({
    schemaVersion: 1,
    allowance: null,
    reason: "server_sent_no_usage",
    hint: "the server sent no usage data for this subscription; this can happen before your first use in a new window",
  });

  // The read model keeps the latest event per bucket (projectQuotaWindows),
  // so model the stored readings the same way: applying a poll's events to
  // the store is exactly what ingest + projection do to the last readings.
  const applyToStore = (store, events) => {
    for (const event of events) store.set(event.metadata.bucketId, event);
    return store;
  };

  it("real poll → no-usage poll → real 100% poll: the middle poll publishes nothing and overwrites nothing", async () => {
    const documents = [
      // (1) Real values: 5h 99% remaining with a reset, weekly present.
      realPollJson(1, RESET_1_MS, 40, WEEKLY_RESET_MS),
      // (2) Null allowance: the server sent no usage for this window.
      noUsagePollJson,
      // (3) A real 100% 5h (0% used) WITH an actual reset.
      realPollJson(0, RESET_3_MS, 40, WEEKLY_RESET_MS),
    ];
    let call = 0;
    const execFileImpl = vi.fn(async () => ({ stdout: documents[call++] }));
    const store = new Map();

    const first = await collectMuseCode({ execFileImpl, now: OBSERVED });
    expect(first.status).toBe("ok");
    expect(first.events).toHaveLength(2);
    applyToStore(store, first.events);
    expect(store.get("rolling-5h").credits).toBe(99);
    expect(store.get("rolling-5h").metadata.resetAt).toBe(new Date(RESET_1_MS).toISOString());
    expect(store.get("weekly").credits).toBe(60);
    const afterFirst = new Map(store);

    const second = await collectMuseCode({ execFileImpl, now: OBSERVED });
    // Zero quota events from the no-usage poll, diagnostic still produced.
    expect(second.events).toEqual([]);
    expect(second.diagnostics).toEqual({
      responseClass: "server_sent_no_usage",
      rawWeeklyPresent: false,
      normalizedWeeklyPresent: false,
    });
    applyToStore(store, second.events);
    // Both last real readings survive untouched: same events, same values,
    // same resets — nothing the poll published can replace them or make
    // them look freshly measured.
    expect(store).toEqual(afterFirst);
    expect(store.get("rolling-5h").credits).toBe(99);
    expect(store.get("rolling-5h").metadata.resetAt).toBe(new Date(RESET_1_MS).toISOString());
    expect(store.get("weekly").credits).toBe(60);

    const third = await collectMuseCode({ execFileImpl, now: OBSERVED });
    expect(third.status).toBe("ok");
    const fiveHour = third.events.find((e) => e.metadata.bucketId === "rolling-5h");
    expect(fiveHour).toBeDefined();
    expect(fiveHour.credits).toBe(100);
    // A real 100% carries its reset; the synthetic event's null reset and
    // not-started marker are exactly what must NOT appear on this class.
    expect(fiveHour.metadata.resetAt).toBe(new Date(RESET_3_MS).toISOString());
    expect(fiveHour.metadata.window_state).toBeUndefined();
    applyToStore(store, third.events);
    expect(store.get("rolling-5h").credits).toBe(100);
    expect(store.get("rolling-5h").metadata.resetAt).toBe(new Date(RESET_3_MS).toISOString());
    expect(store.get("weekly").credits).toBe(60);
  });
});
