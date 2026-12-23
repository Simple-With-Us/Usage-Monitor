import { afterEach, describe, expect, it, vi } from "vitest";

import {
  claudeCredentialKeyNames,
  parseClaudeCodeCredentialsJson,
} from "../lib/claude-code-oauth-credentials.mjs";
import { PROVIDERS, resolveCredentialField } from "../subscription-quota-collector.mjs";

describe("parseClaudeCodeCredentialsJson", () => {
  it("accepts a valid credentials envelope and strips unknown oauth keys", () => {
    const data = parseClaudeCodeCredentialsJson(
      JSON.stringify({
        claudeAiOauth: {
          accessToken: "secret-token",
          expiresAt: 9_999_999_999_999,
          subscriptionType: "max_20x",
          unexpectedVendorField: "drop-me",
        },
        otherTopLevel: "also-dropped",
      }),
    );
    expect(data).toEqual({
      claudeAiOauth: {
        accessToken: "secret-token",
        expiresAt: 9_999_999_999_999,
        subscriptionType: "max_20x",
      },
    });
    expect(resolveCredentialField(data.claudeAiOauth, ["accessToken"])).toEqual({
      key: "accessToken",
      value: "secret-token",
    });
  });

  it("preserves a flat top-level OAuth record instead of stripping it (UM-1705)", () => {
    const data = parseClaudeCodeCredentialsJson(
      JSON.stringify({
        accessToken: "flat-token",
        refreshToken: "flat-refresh",
        expiresAt: 9_999_999_999_999,
        subscriptionType: "max_20x",
        otherTopLevel: "also-dropped",
      }),
    );
    expect(data).toEqual({
      accessToken: "flat-token",
      refreshToken: "flat-refresh",
      expiresAt: 9_999_999_999_999,
      subscriptionType: "max_20x",
    });
  });

  it("rejects malformed JSON with a generic log line only", () => {
    const log = vi.fn();
    expect(parseClaudeCodeCredentialsJson("{not json", { logImpl: log })).toBeNull();
    expect(log).toHaveBeenCalledWith("claude: OAuth credential JSON is not valid JSON");
    expect(log.mock.calls.flat().join(" ")).not.toMatch(/secret|token/i);
  });

  it("rejects schema violations without logging the payload", () => {
    const log = vi.fn();
    expect(parseClaudeCodeCredentialsJson(JSON.stringify({ claudeAiOauth: 42 }), { logImpl: log })).toBeNull();
    expect(log).toHaveBeenCalledWith("claude: OAuth credential JSON failed schema validation");
    expect(log.mock.calls.flat().join(" ")).not.toContain("42");
  });
});

describe("claudeCredentialKeyNames", () => {
  it("returns sorted key names, including keys the stripping parser drops", () => {
    const names = claudeCredentialKeyNames(
      JSON.stringify({
        claudeAiOauth: { expiresAt: 9_999_999_999_999, someFutureField: "secret-value" },
        anotherFutureField: "secret-value",
      }),
    );
    expect(names).toEqual({
      root: ["anotherFutureField", "claudeAiOauth"],
      oauth: ["expiresAt", "someFutureField"],
    });
    expect(JSON.stringify(names)).not.toContain("secret-value");
  });

  it("returns empty oauth keys for a flat record", () => {
    expect(claudeCredentialKeyNames(JSON.stringify({ accessToken: "secret-token" }))).toEqual({
      root: ["accessToken"],
      oauth: [],
    });
  });

  it("returns null for malformed JSON and for a non-object claudeAiOauth", () => {
    expect(claudeCredentialKeyNames("{not json")).toBeNull();
    expect(claudeCredentialKeyNames(JSON.stringify({ claudeAiOauth: 42 }))).toBeNull();
    expect(claudeCredentialKeyNames("")).toBeNull();
  });
});

describe("Claude provider credential source", () => {
  const previous = process.env.CLAUDE_CODE_OAUTH_CREDENTIALS_JSON;

  afterEach(() => {
    if (previous === undefined) {
      delete process.env.CLAUDE_CODE_OAUTH_CREDENTIALS_JSON;
    } else {
      process.env.CLAUDE_CODE_OAUTH_CREDENTIALS_JSON = previous;
    }
    vi.unstubAllGlobals();
  });

  it("reads OAuth from CLAUDE_CODE_OAUTH_CREDENTIALS_JSON and never logs the token", async () => {
    process.env.CLAUDE_CODE_OAUTH_CREDENTIALS_JSON = JSON.stringify({
      claudeAiOauth: {
        accessToken: "env-only-token",
        expiresAt: Date.now() + 3_600_000,
        subscriptionType: "max_20x",
      },
    });
    const fetchSpy = vi.fn(async () => ({
      ok: true,
      text: async () =>
        JSON.stringify({
          five_hour: { utilization: 10, resets_at: "2099-01-01T00:00:00Z" },
        }),
    }));
    vi.stubGlobal("fetch", fetchSpy);
    const result = await PROVIDERS.claude.fetch({ debug: false });
    expect(result.skipped).toBeUndefined();
    expect(fetchSpy).toHaveBeenCalledOnce();
    const headers = fetchSpy.mock.calls[0][1].headers;
    expect(headers.authorization).toBe("Bearer env-only-token");
  });

  it("skips as present-but-unreadable when env JSON is present but has no access token field", async () => {
    process.env.CLAUDE_CODE_OAUTH_CREDENTIALS_JSON = JSON.stringify({
      claudeAiOauth: { expiresAt: Date.now() + 3_600_000 },
    });
    await expect(PROVIDERS.claude.fetch({ debug: false })).resolves.toEqual({
      skipped:
        "Claude Code OAuth credential present but unreadable (no accessToken/access_token in claudeAiOauth or top-level fields; top-level keys: claudeAiOauth; claudeAiOauth keys: expiresAt)",
    });
  });

  it("reads a flat top-level OAuth record (UM-1705) and never logs the token", async () => {
    process.env.CLAUDE_CODE_OAUTH_CREDENTIALS_JSON = JSON.stringify({
      accessToken: "flat-only-token",
      refreshToken: "flat-refresh-token",
      expiresAt: Date.now() + 3_600_000,
      subscriptionType: "max_20x",
    });
    const fetchSpy = vi.fn(async () => ({
      ok: true,
      text: async () =>
        JSON.stringify({
          five_hour: { utilization: 10, resets_at: "2099-01-01T00:00:00Z" },
        }),
    }));
    vi.stubGlobal("fetch", fetchSpy);
    const result = await PROVIDERS.claude.fetch({ debug: false });
    expect(result.skipped).toBeUndefined();
    expect(fetchSpy).toHaveBeenCalledOnce();
    const headers = fetchSpy.mock.calls[0][1].headers;
    expect(headers.authorization).toBe("Bearer flat-only-token");
  });

  it("passes a flat snake_case subscription_type through as the plan type", async () => {
    process.env.CLAUDE_CODE_OAUTH_CREDENTIALS_JSON = JSON.stringify({
      access_token: "flat-snake-token",
      expires_at: Date.now() + 3_600_000,
      subscription_type: "max_20x",
    });
    const fetchSpy = vi.fn(async () => ({
      ok: true,
      text: async () =>
        JSON.stringify({
          five_hour: { utilization: 10, resets_at: "2099-01-01T00:00:00Z" },
        }),
    }));
    vi.stubGlobal("fetch", fetchSpy);
    const result = await PROVIDERS.claude.fetch({ debug: false });
    expect(result.skipped).toBeUndefined();
    expect(result.context.planType).toBe("max_20x");
    const headers = fetchSpy.mock.calls[0][1].headers;
    // scan:allow(synthetic test fixture token, not a credential)
    expect(headers.authorization).toBe("Bearer flat-snake-token");
  });

  it("skips a flat record whose token is expired, distinct from a missing credential", async () => {
    process.env.CLAUDE_CODE_OAUTH_CREDENTIALS_JSON = JSON.stringify({
      accessToken: "flat-expired-token",
      expiresAt: Date.now() - 60_000,
    });
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    await expect(PROVIDERS.claude.fetch({ debug: false })).resolves.toEqual({
      skipped: "Claude Code access token is expired; skipping this tick",
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("fails in a defined way on conflicting nested and flat token fields", async () => {
    process.env.CLAUDE_CODE_OAUTH_CREDENTIALS_JSON = JSON.stringify({
      accessToken: "flat-token",
      claudeAiOauth: {
        accessToken: "nested-token",
        expiresAt: Date.now() + 3_600_000,
      },
    });
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    await expect(PROVIDERS.claude.fetch({ debug: false })).resolves.toEqual({
      skipped:
        "Claude Code OAuth credential present but unreadable (conflicting nested and flat access token fields)",
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
