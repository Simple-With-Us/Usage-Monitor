import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { COLLECTOR_HUB_TOKEN_ENV_NAMES } from "../codex-usage-collector.mjs";
import { collectorSentryConfig } from "../lib/collector-sentry-bridge.mjs";
import { configureCollectorSentryToken } from "../lib/run-session-token-collector.mjs";

const HUB_ENDPOINT = "https://telemetry.example";
const COLLECTOR_SOURCE = new URL("../codex-usage-collector.mjs", import.meta.url);

function injectedEnv(extra = {}) {
  return {
    COLLECTOR_SENTRY_ENABLED: "1",
    COLLECTOR_TELEMETRY_HUB_ENDPOINT: HUB_ENDPOINT,
    COLLECTOR_STRICT_INJECTED_SECRETS: "1",
    CODEX_TELEMETRY_HUB_TOKEN: "test-only-codex-hub-bearer-000000000000000",
    ...extra,
  };
}

describe("codex collector scoped hub credential", () => {
  it("names the hub bearer the injector delivers for this producer", () => {
    expect(COLLECTOR_HUB_TOKEN_ENV_NAMES).toEqual(["CODEX_TELEMETRY_HUB_TOKEN"]);
  });

  it("loads the injected bearer without reading the secret store", () => {
    const env = injectedEnv();
    let called = false;
    expect(
      configureCollectorSentryToken(COLLECTOR_HUB_TOKEN_ENV_NAMES, {
        env,
        fleetSecretsGet: () => {
          called = true;
          return "unused";
        },
      }),
    ).toBe(true);
    expect(called).toBe(false);
    expect(env.COLLECTOR_TELEMETRY_HUB_TOKEN).toBe("test-only-codex-hub-bearer-000000000000000");
  });

  it("produces a hub configuration that carries the injected bearer", () => {
    const env = injectedEnv();
    configureCollectorSentryToken(COLLECTOR_HUB_TOKEN_ENV_NAMES, { env });
    const config = collectorSentryConfig(env, "openai-codex");
    expect(config.destination).toBe("hub");
    expect(config.token).toBe("test-only-codex-hub-bearer-000000000000000");
  });

  it("does not read the secret store while Sentry forwarding is disabled", () => {
    let called = false;
    expect(
      configureCollectorSentryToken(COLLECTOR_HUB_TOKEN_ENV_NAMES, {
        env: { COLLECTOR_SENTRY_ENABLED: "0" },
        fleetSecretsGet: () => {
          called = true;
          return "unused";
        },
      }),
    ).toBe(false);
    expect(called).toBe(false);
  });

  it("keeps the shared hub token map from shadowing the injected bearer", () => {
    // The shared map short-circuits the lookup and the receiver prefers it, so
    // a per-consumer grant only takes effect once this collector's LaunchAgent
    // stops carrying COLLECTOR_TELEMETRY_HUB_TOKENS_JSON.
    const env = injectedEnv({
      COLLECTOR_TELEMETRY_HUB_TOKENS_JSON: JSON.stringify({ "openai-codex": "test-only-shared-bearer-000000000000000" }),
    });
    let called = false;
    configureCollectorSentryToken(COLLECTOR_HUB_TOKEN_ENV_NAMES, {
      env,
      fleetSecretsGet: () => {
        called = true;
        return "unused";
      },
    });
    expect(called).toBe(false);
    expect(env.COLLECTOR_TELEMETRY_HUB_TOKEN).toBeUndefined();
  });

  it("configures the hub credential before any collector event is sent", () => {
    const source = readFileSync(COLLECTOR_SOURCE, "utf8");
    expect(source).toContain("configureCollectorSentryToken(COLLECTOR_HUB_TOKEN_ENV_NAMES)");
  });
});
