import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { COLLECTOR_HUB_TOKEN_ENV_NAMES, collectorHubBearer } from "../codex-usage-collector.mjs";
import { collectorSentryConfig } from "../lib/collector-sentry-bridge.mjs";

const HUB_ENDPOINT = "https://telemetry.example";
const SHARED = "test-only-shared-bearer-000000000000000";
const SCOPED = "test-only-codex-hub-bearer-000000000000000";
const COLLECTOR_SOURCE = new URL("../codex-usage-collector.mjs", import.meta.url);

function injectedEnv(extra = {}) {
  return {
    COLLECTOR_SENTRY_ENABLED: "1",
    COLLECTOR_TELEMETRY_HUB_ENDPOINT: HUB_ENDPOINT,
    COLLECTOR_STRICT_INJECTED_SECRETS: "1",
    CODEX_TELEMETRY_HUB_TOKEN: SCOPED,
    ...extra,
  };
}

describe("codex collector scoped hub credential", () => {
  it("names the hub credential the injector delivers for this producer", () => {
    expect(COLLECTOR_HUB_TOKEN_ENV_NAMES).toEqual(["CODEX_TELEMETRY_HUB_TOKEN"]);
  });

  it("accepts only the injected value and never reaches for the store", () => {
    const env = injectedEnv();
    expect(collectorHubBearer(env)).toBe(SCOPED);
    const empty = injectedEnv();
    delete empty.CODEX_TELEMETRY_HUB_TOKEN;
    expect(collectorHubBearer(empty)).toBeNull();
  });

  it("wins over the shared per-host token map", () => {
    const env = injectedEnv({
      COLLECTOR_TELEMETRY_HUB_TOKENS_JSON: JSON.stringify({ "openai-codex": SHARED }),
    });
    const bearer = collectorHubBearer(env);
    expect(bearer).toBe(SCOPED);
    const config = collectorSentryConfig(env, "openai-codex", { hubToken: bearer });
    expect(config.destination).toBe("hub");
    expect(config.token).toBe(SCOPED);
  });

  it("falls back to the shared map when no scoped credential is delivered", () => {
    const env = injectedEnv({
      COLLECTOR_TELEMETRY_HUB_TOKENS_JSON: JSON.stringify({ "openai-codex": SHARED }),
    });
    delete env.CODEX_TELEMETRY_HUB_TOKEN;
    const bearer = collectorHubBearer(env);
    expect(bearer).toBeNull();
    const config = collectorSentryConfig(env, "openai-codex", { hubToken: bearer });
    expect(config.token).toBe(SHARED);
  });

  it("leaves another producer's shared map entry untouched", () => {
    const env = injectedEnv({
      COLLECTOR_TELEMETRY_HUB_TOKENS_JSON: JSON.stringify({ "claude-code": SHARED }),
    });
    const config = collectorSentryConfig(env, "claude-code");
    expect(config.token).toBe(SHARED);
  });

  it("does not configure a hub credential while Sentry forwarding is disabled", () => {
    const env = injectedEnv({ COLLECTOR_SENTRY_ENABLED: "0" });
    expect(collectorSentryConfig(env, "openai-codex", { hubToken: collectorHubBearer(env) })).toBeNull();
  });

  it("hands its own credential to the Sentry bridge", () => {
    const source = readFileSync(COLLECTOR_SOURCE, "utf8");
    expect(source).toContain("flushCollectorSentry({ producerId: PRODUCER_ID, hubToken: hubBearer");
  });
});
