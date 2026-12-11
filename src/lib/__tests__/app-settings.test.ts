import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  APP_SETTING_DEFS,
  APP_SETTING_KEYS,
  AppSettingsService,
  appSettings,
  resolveInfisicalEnvironment,
} from "@/lib/app-settings";
import { configureInfisicalRuntimeSettings } from "@/lib/infisical-runtime-settings";
import { _resetInfisicalEnvironmentWarningsForTests } from "@/lib/infisical-environment";

interface RecordedCall {
  url: string;
  method: string;
  body?: unknown;
}

const ROUTED_PROJECT_ID = "synthetic-test-infisical-project-id";
const READ_TOKEN = ["st", "synthetic", "read", "token"].join(".");
const WRITE_TOKEN = ["st", "synthetic", "write", "token"].join(".");

function jsonResponse(obj: unknown, status = 200): Response {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** The scoped service-token connection the runtime settings client reads with. */
function routedConnection() {
  return {
    source: "um" as const,
    projectId: ROUTED_PROJECT_ID,
    mode: "service-tokens" as const,
    secretPath: "/",
    readPaths: ["/"],
    writePaths: ["/"],
    tokens: [
      { id: "read", paths: ["/"], permissions: ["read" as const], token: READ_TOKEN },
      { id: "write", paths: ["/"], permissions: ["write" as const], token: WRITE_TOKEN },
    ],
  };
}

/** Build a mock fetch with canned service-token metadata + raw-secrets responses. */
function makeMockFetch(overrides?: {
  metadataStatus?: number;
  rawSecrets?: Array<{ secretKey: string; secretValue: string }>;
  rawStatus?: number;
  patchStatus?: number;
  onCall?: (call: RecordedCall) => void;
}) {
  const calls: RecordedCall[] = [];
  const fetchImpl = vi.fn(async (url: unknown, init?: RequestInit) => {
    const urlStr = String(url);
    const method = (init?.method ?? "GET").toUpperCase();
    let body: unknown;
    try {
      body = init?.body ? JSON.parse(String(init.body)) : undefined;
    } catch {
      body = undefined;
    }
    const call = { url: urlStr, method, body };
    calls.push(call);
    overrides?.onCall?.(call);
    if (urlStr.includes("/api/v2/service-token")) {
      if ((overrides?.metadataStatus ?? 200) !== 200) {
        return jsonResponse({ error: "bad token" }, overrides?.metadataStatus);
      }
      const bearer = new Headers(init?.headers).get("authorization")?.split(" ")[1] ?? "";
      const write = bearer === WRITE_TOKEN;
      return jsonResponse({
        workspace: ROUTED_PROJECT_ID,
        permissions: [write ? "write" : "read"],
        scopes: [{ environment: "prod", secretPath: "/" }],
        expiresAt: null,
      });
    }
    if (urlStr.includes("/api/v3/secrets/raw/")) {
      // Single-secret write path (PATCH, then POST-on-404).
      return jsonResponse({}, overrides?.patchStatus ?? 200);
    }
    if (urlStr.includes("/api/v3/secrets/raw")) {
      if ((overrides?.rawStatus ?? 200) !== 200) {
        return jsonResponse({ error: "boom" }, overrides?.rawStatus);
      }
      return jsonResponse({
        secrets: overrides?.rawSecrets ?? [
          { secretKey: "ADAPTER_HTTP_TIMEOUT_MS", secretValue: "10000" },
          { secretKey: "ALERT_MIN_SEVERITY", secretValue: "critical" },
          { secretKey: "USAGE_SCHEDULER_ENABLED", secretValue: "true" },
        ],
      });
    }
    throw new Error(`unexpected fetch: ${method} ${urlStr}`);
  });
  return { fetchImpl, calls };
}

/**
 * Install the routed service-token settings client.  This is the production
 * path: a scoped service token is the only credential.
 */
async function installRouted(
  service: AppSettingsService,
  fetchImpl: typeof fetch
) {
  await configureInfisicalRuntimeSettings(service, routedConnection(), async () => {}, {
    refreshIntervalMs: 0,
    fetchImpl,
  });
}

function clearInfisicalCredEnv() {
  for (const name of [
    "INFISICAL_CLIENT_ID",
    "INFISICAL_CLIENT_SECRET",
    "INFISICAL_UM_CLIENT_ID",
    "INFISICAL_UM_CLIENT_SECRET",
    "INFISICAL_UM_READ_TOKEN",
    "INFISICAL_TOKEN",
    "INFISICAL_AUTOMATION_CLIENT_ID",
    "INFISICAL_AUTOMATION_CLIENT_SECRET",
  ]) {
    delete process.env[name];
  }
}

beforeEach(() => {
  appSettings._resetForTests();
  clearInfisicalCredEnv();
  _resetInfisicalEnvironmentWarningsForTests();
});

describe("resolveInfisicalEnvironment (prod only)", () => {
  it("reads prod whatever NODE_ENV says", () => {
    expect(resolveInfisicalEnvironment({ NODE_ENV: "production" })).toBe("prod");
    expect(resolveInfisicalEnvironment({ NODE_ENV: "development" })).toBe("prod");
    expect(resolveInfisicalEnvironment({ NODE_ENV: "test" })).toBe("prod");
    expect(resolveInfisicalEnvironment({ NODE_ENV: "production" })).toBe("prod");
    expect(resolveInfisicalEnvironment({ NODE_ENV: "development", UM_INFISICAL_ENV: "prod" })).toBe("prod");
  });

  it("refuses a non-prod UM_INFISICAL_ENV: warns once, never throws", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(resolveInfisicalEnvironment({ NODE_ENV: "development", UM_INFISICAL_ENV: "dev" })).toBe("prod");
      expect(resolveInfisicalEnvironment({ NODE_ENV: "production", UM_INFISICAL_ENV: "staging" })).toBe("prod");
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]?.[0])).toContain("UM_INFISICAL_ENV");
      expect(String(warn.mock.calls[0]?.[0])).toContain("prod only");
    } finally {
      warn.mockRestore();
    }
  });

  it("asks Infisical for the prod environment when none is passed", async () => {
    const { fetchImpl, calls } = makeMockFetch();
    await installRouted(appSettings, fetchImpl as typeof fetch);
    const loads = calls.filter((c) => /\/api\/v3\/secrets\/raw/.test(c.url));
    expect(loads.length).toBeGreaterThan(0);
    for (const call of loads) {
      expect(new URL(call.url).searchParams.get("environment")).toBe("prod");
    }
  });
});

describe("app-settings (Infisical SOT tunable knobs)", () => {
  it("authenticates with the scoped service token and never with a machine identity", async () => {
    const { fetchImpl, calls } = makeMockFetch();
    await installRouted(appSettings, fetchImpl as typeof fetch);

    expect(calls.some((call) => call.url.includes("universal-auth"))).toBe(false);
    const metadata = calls.filter((call) => call.url.includes("/api/v2/service-token"));
    expect(metadata.length).toBeGreaterThan(0);
  });

  it("stays in env-fallback mode when no service token is configured", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error("network must not be touched without a service token");
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const savedProjectId = process.env.INFISICAL_UM_PROJECT_ID;
    process.env.INFISICAL_UM_PROJECT_ID = "mock-um-project-id";

    try {
      await appSettings.init({ fetchImpl: fetchImpl as typeof fetch, refreshIntervalMs: 0 });
      expect(appSettings.isInfisicalMode).toBe(false);
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("running in env-fallback mode"));
    } finally {
      warn.mockRestore();
      if (savedProjectId === undefined) delete process.env.INFISICAL_UM_PROJECT_ID;
      else process.env.INFISICAL_UM_PROJECT_ID = savedProjectId;
    }
  });

  it("loads the full secret set into the in-memory cache", async () => {
    const { fetchImpl, calls } = makeMockFetch();
    await installRouted(appSettings, fetchImpl as typeof fetch);

    expect(appSettings.isInfisicalMode).toBe(true);
    expect(appSettings.get("ADAPTER_HTTP_TIMEOUT_MS")).toBe("10000");
    expect(appSettings.get("ALERT_MIN_SEVERITY")).toBe("critical");
    expect(appSettings.has("USAGE_SCHEDULER_ENABLED")).toBe(true);
    expect(appSettings.getAll()["ADAPTER_HTTP_TIMEOUT_MS"]).toBe("10000");
    // Token metadata + one raw-secrets GET; never a universal-auth login.
    expect(calls.filter((c) => c.url.includes("universal-auth"))).toHaveLength(0);
    expect(calls.filter((c) => c.url.includes("/secrets/raw"))).toHaveLength(1);
  });

  it("runtime reads make zero network calls after init", async () => {
    const { fetchImpl, calls } = makeMockFetch();
    await installRouted(appSettings, fetchImpl as typeof fetch);
    const baseline = calls.length;
    expect(baseline).toBeGreaterThan(0);

    appSettings.get("ADAPTER_HTTP_TIMEOUT_MS");
    appSettings.get("MISSING_KEY");
    appSettings.has("ALERT_MIN_SEVERITY");
    appSettings.getAll();
    appSettings.getBool("USAGE_SCHEDULER_ENABLED", false);
    appSettings.getInt("ADAPTER_HTTP_TIMEOUT_MS", 30000, { min: 1 });
    appSettings.getFloat("ALERT_UNASSIGNED_SPEND_FLOOR_USD", 25, { min: 0 });
    appSettings.getWithSource("ALERT_MIN_SEVERITY");
    appSettings.getAllMeta();
    expect(() => appSettings.getRequired("ADAPTER_HTTP_TIMEOUT_MS")).not.toThrow();
    expect(() => appSettings.getRequired("MISSING_KEY")).toThrow(/INFISICAL\.md/);

    expect(calls.length).toBe(baseline);
  });

  it("set() writes to Infisical BEFORE updating the cache (ordering)", async () => {
    const seenDuringPatch: Array<string | undefined> = [];
    const { fetchImpl } = makeMockFetch({
      onCall: (call) => {
        if (call.method === "PATCH") {
          // If the cache were updated first, this would already read "20000".
          seenDuringPatch.push(appSettings.get("ADAPTER_HTTP_TIMEOUT_MS"));
        }
      },
    });
    await installRouted(appSettings, fetchImpl as typeof fetch);

    const normalized = await appSettings.set("ADAPTER_HTTP_TIMEOUT_MS", "20000");
    expect(normalized).toBe("20000");
    expect(seenDuringPatch).toEqual(["10000"]); // old value still in cache during PATCH
    expect(appSettings.get("ADAPTER_HTTP_TIMEOUT_MS")).toBe("20000"); // cache updated after
  });

  it("failed write-through rejects and leaves the cache untouched", async () => {
    const { fetchImpl, calls } = makeMockFetch({ patchStatus: 500 });
    await installRouted(appSettings, fetchImpl as typeof fetch);

    await expect(
      appSettings.set("ADAPTER_HTTP_TIMEOUT_MS", "20000")
    ).rejects.toThrow(/save rejected/);
    expect(appSettings.get("ADAPTER_HTTP_TIMEOUT_MS")).toBe("10000");
    expect(calls.some((c) => c.method === "PATCH")).toBe(true);
  });

  it("failed refresh keeps serving the last-known-good cache", async () => {
    let failRaw = false;
    const { fetchImpl } = makeMockFetch();
    const flakyFetch = (async (url: unknown, init?: RequestInit) => {
      if (failRaw && String(url).includes("/api/v3/secrets/raw")) {
        return jsonResponse({ error: "boom" }, 500);
      }
      return fetchImpl(url, init);
    }) as typeof fetch;

    await installRouted(appSettings, flakyFetch);
    expect(appSettings.get("ADAPTER_HTTP_TIMEOUT_MS")).toBe("10000");

    failRaw = true;
    await expect(appSettings.refresh()).rejects.toThrow();
    // Last-known-good cache is untouched.
    expect(appSettings.get("ADAPTER_HTTP_TIMEOUT_MS")).toBe("10000");
    expect(appSettings.isInfisicalMode).toBe(true);
  });

  it("stays in env-fallback mode with zero network calls when no project id is set", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error("network must not be touched without a project id");
    });
    const savedProjectId = process.env.INFISICAL_UM_PROJECT_ID;
    delete process.env.INFISICAL_UM_PROJECT_ID;
    delete process.env.INFISICAL_PROJECT_ID;
    delete process.env.INFISICAL_APP_PROJECT_ID;
    process.env.INFISICAL_TOKEN = READ_TOKEN;

    await appSettings.init({ fetchImpl: fetchImpl as typeof fetch });
    expect(appSettings.isInfisicalMode).toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();

    delete process.env.INFISICAL_TOKEN;
    if (savedProjectId !== undefined) {
      process.env.INFISICAL_UM_PROJECT_ID = savedProjectId;
    }
  });

  it("init without credentials stays in env-fallback mode with zero network calls", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error("network must not be touched in env-fallback mode");
    });
    process.env.ADAPTER_HTTP_TIMEOUT_MS = "12345";

    await appSettings.init({ fetchImpl: fetchImpl as typeof fetch });
    expect(appSettings.isInfisicalMode).toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(appSettings.get("ADAPTER_HTTP_TIMEOUT_MS")).toBe("12345");
    expect(appSettings.get("UNSET_KNOB_XYZ")).toBeUndefined();

    delete process.env.ADAPTER_HTTP_TIMEOUT_MS;
  });

  it("degrades to env-fallback mode (loudly) when the Infisical load fails", async () => {
    const { fetchImpl } = makeMockFetch({ metadataStatus: 401 });
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    process.env.ALERT_MIN_SEVERITY = "info";

    await expect(installRouted(appSettings, fetchImpl as typeof fetch)).rejects.toThrow();
    expect(appSettings.isInfisicalMode).toBe(false);
    expect(appSettings.get("ALERT_MIN_SEVERITY")).toBe("info");
    consoleError.mockRestore();
    delete process.env.ALERT_MIN_SEVERITY;
  });

  it("typed getters parse, bound, and fall back", () => {
    process.env.USAGE_SCHEDULER_ENABLED = "yes";
    process.env.ADAPTER_HTTP_TIMEOUT_MS = "not-a-number";
    process.env.ALERT_UNASSIGNED_SPEND_FLOOR_USD = "12.5";

    expect(appSettings.getBool("USAGE_SCHEDULER_ENABLED", false)).toBe(true);
    expect(appSettings.getBool("MISSING", true)).toBe(true);
    expect(appSettings.getInt("ADAPTER_HTTP_TIMEOUT_MS", 30000, { min: 1 })).toBe(30000);
    expect(appSettings.getFloat("ALERT_UNASSIGNED_SPEND_FLOOR_USD", 25, { min: 0 })).toBe(12.5);

    process.env.ADAPTER_HTTP_TIMEOUT_MS = "-5";
    expect(appSettings.getInt("ADAPTER_HTTP_TIMEOUT_MS", 30000, { min: 1 })).toBe(30000);

    delete process.env.USAGE_SCHEDULER_ENABLED;
    delete process.env.ADAPTER_HTTP_TIMEOUT_MS;
    delete process.env.ALERT_UNASSIGNED_SPEND_FLOOR_USD;
  });

  it("set() validates keys and values against the schema", async () => {
    await appSettings.init(); // env-fallback mode
    await expect(appSettings.set("NOT_A_KNOB", "x")).rejects.toThrow(/not a writable app setting/);
    await expect(appSettings.set("USAGE_SCHEDULER_ENABLED", "maybe")).rejects.toThrow(/Invalid boolean/);
    await expect(appSettings.set("ADAPTER_HTTP_TIMEOUT_MS", "-1")).rejects.toThrow(/must be >= 1/);
    await expect(appSettings.set("ALERT_MIN_SEVERITY", "panic")).rejects.toThrow(/expected one of/);

    // Valid write in env mode lands in process.env (local-dev parity).
    const normalized = await appSettings.set("ALERT_MIN_SEVERITY", "INFO");
    expect(normalized).toBe("info");
    expect(process.env.ALERT_MIN_SEVERITY).toBe("info");
    delete process.env.ALERT_MIN_SEVERITY;
  });

  it("settingsEnv() overlays knob keys and passes everything else through", () => {
    process.env.ALERT_MIN_SEVERITY = "critical";
    process.env.SOME_UNRELATED_SECRET = "shh";

    const overlay = appSettings.settingsEnv();
    expect(overlay.ALERT_MIN_SEVERITY).toBe("critical");
    expect(overlay.SOME_UNRELATED_SECRET).toBe("shh");
    expect(APP_SETTING_KEYS.has("ALERT_MIN_SEVERITY")).toBe(true);

    delete process.env.ALERT_MIN_SEVERITY;
    delete process.env.SOME_UNRELATED_SECRET;
  });

  it("every schema entry is a documented writable knob with a default", () => {
    expect(APP_SETTING_DEFS.length).toBeGreaterThan(10);
    for (const def of APP_SETTING_DEFS) {
      expect(def.description.length).toBeGreaterThan(0);
      expect(def.defaultValue).not.toBe("");
      expect(APP_SETTING_KEYS.has(def.key)).toBe(true);
    }
    // A fresh service with no creds and no env reads nothing.
    const fresh = new AppSettingsService();
    for (const key of APP_SETTING_KEYS) {
      expect(fresh.get(key)).toBeUndefined();
    }
  });

  it("getAll() returns only declared knob keys, never cached secrets", async () => {
    const { fetchImpl } = makeMockFetch({
      rawSecrets: [
        { secretKey: "ADAPTER_HTTP_TIMEOUT_MS", secretValue: "10000" },
        { secretKey: "USAGE_INGEST_TOKEN", secretValue: "not-a-real-token" },
        { secretKey: "DATABASE_URL", secretValue: "file:not-real.db" },
      ],
    });
    await installRouted(appSettings, fetchImpl as typeof fetch);

    expect(appSettings.isInfisicalMode).toBe(true);
    const all = appSettings.getAll();
    expect(all["ADAPTER_HTTP_TIMEOUT_MS"]).toBe("10000");
    expect(all["USAGE_INGEST_TOKEN"]).toBeUndefined();
    expect(all["DATABASE_URL"]).toBeUndefined();
    for (const key of Object.keys(all)) {
      expect(APP_SETTING_KEYS.has(key)).toBe(true);
    }
  });

  it("get() falls back to process.env for keys absent from the Infisical cache", async () => {
    const { fetchImpl } = makeMockFetch({
      rawSecrets: [
        { secretKey: "ADAPTER_HTTP_TIMEOUT_MS", secretValue: "10000" },
      ],
    });
    await installRouted(appSettings, fetchImpl as typeof fetch);

    expect(appSettings.isInfisicalMode).toBe(true);
    process.env.ADAPTER_PROVIDER_TIMEOUT_MS = "45000";
    process.env.USAGE_SCHEDULER_ENABLED = "yes";
    try {
      // In the cache: wins.  Absent from the cache: env fallback, not undefined.
      expect(appSettings.get("ADAPTER_HTTP_TIMEOUT_MS")).toBe("10000");
      expect(appSettings.get("ADAPTER_PROVIDER_TIMEOUT_MS")).toBe("45000");
      // Exercises the env-fallback branch of getBool with a non-default
      // fallback: "yes" is a true spelling, so this is true even though the
      // declared fallback is false.
      expect(appSettings.getBool("USAGE_SCHEDULER_ENABLED", false)).toBe(true);
    } finally {
      delete process.env.ADAPTER_PROVIDER_TIMEOUT_MS;
      delete process.env.USAGE_SCHEDULER_ENABLED;
    }
  });

  it("getWithSource() treats an empty Infisical value as absent (env fallback wins)", async () => {
    const { fetchImpl } = makeMockFetch({
      rawSecrets: [
        { secretKey: "ADAPTER_HTTP_TIMEOUT_MS", secretValue: "" },
      ],
    });
    await installRouted(appSettings, fetchImpl as typeof fetch);

    expect(appSettings.isInfisicalMode).toBe(true);
    process.env.ADAPTER_HTTP_TIMEOUT_MS = "45000";
    try {
      // get() and getWithSource() must agree: the empty cached value is
      // skipped and the deploy-time env value is what is actually in effect.
      expect(appSettings.get("ADAPTER_HTTP_TIMEOUT_MS")).toBe("45000");
      expect(appSettings.getWithSource("ADAPTER_HTTP_TIMEOUT_MS")).toEqual({
        value: "45000",
        source: "env",
      });
    } finally {
      delete process.env.ADAPTER_HTTP_TIMEOUT_MS;
    }
  });
});
