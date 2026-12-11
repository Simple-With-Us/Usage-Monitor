import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const disabledSources = vi.hoisted(() => new Set<string>());

// The probe reaches upstream through the scoped service-token client, which
// uses the global fetch.  Mocking that here keeps the suite entirely offline.
vi.mock("@/lib/infisical-connections", async (original) => ({
  ...await original<typeof import("@/lib/infisical-connections")>(),
  loadInfisicalConnection: vi.fn(async () => null),
  isInfisicalConnectionDisabled: (source: string) => disabledSources.has(source),
  resolveInfisicalConnection: vi.fn(async (source: import("../infisical-connections").InfisicalSource) => {
    if (disabledSources.has(source)) return null;
    const connections = await original<typeof import("@/lib/infisical-connections")>();
    return connections.infisicalConnectionFromEnv(source);
  }),
}));

import { SECRETS_PROBES } from "../platform-status/probes/secrets";

const SCOPES = ["st", "ct", "shared", "um"] as const;
type Scope = (typeof SCOPES)[number];

/** Synthetic scoped service tokens, assembled so a secret scanner stays quiet. */
const TOKENS: Record<Scope, string> = {
  st: ["st", "mock", "st", "token"].join("."),
  ct: ["st", "mock", "ct", "token"].join("."),
  shared: ["st", "mock", "shared", "token"].join("."),
  um: ["st", "mock", "um", "token"].join("."),
};

const INFISICAL_ENV_VARS = [
  "INFISICAL_BASE_URL",
  "INFISICAL_ENV",
  "INFISICAL_ST_PROJECT_ID",
  "INFISICAL_ST_SECRET_PATH",
  "INFISICAL_CT_PROJECT_ID",
  "INFISICAL_CT_SECRET_PATH",
  "INFISICAL_SHARED_PROJECT_ID",
  "INFISICAL_SHARED_SECRET_PATH",
  "INFISICAL_UM_PROJECT_ID",
  "INFISICAL_UM_SECRET_PATH",
  "INFISICAL_UM_READ_TOKEN",
  "INFISICAL_TOKEN",
] as const;

function jsonResponse(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** The service-token metadata endpoint: permissions and folders, never values. */
function metadataFor(scope: Scope) {
  const secretPath = process.env[`INFISICAL_${scope.toUpperCase()}_SECRET_PATH`]?.trim() || "/";
  return {
    workspace: `mock-${scope}-project-id`,
    permissions: ["read"],
    scopes: [{ environment: "prod", secretPath }],
    expiresAt: null,
  };
}

interface MockOptions {
  /** Scopes whose token is rejected with HTTP 401. */
  rejected?: Scope[];
  /** Every request answers with this status instead of the metadata payload. */
  status?: number;
}

function installMock(options: MockOptions = {}) {
  const requestedUrls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
      requestedUrls.push(url.pathname);
      if (options.status) return jsonResponse(options.status, { error: "upstream failure" });
      const bearer = new Headers(init?.headers).get("authorization")?.split(" ")[1] ?? "";
      const scope = SCOPES.find((entry) => TOKENS[entry] === bearer);
      if (!scope) return jsonResponse(401, { error: "unauthorized" });
      if (options.rejected?.includes(scope)) return jsonResponse(401, { statusCode: 401, message: "Unauthorized" });
      return jsonResponse(200, metadataFor(scope));
    })
  );
  return { requestedUrls };
}

const infisical = SECRETS_PROBES.find((entry) => entry.id === "infisical")!;

describe("platform-status secrets probes", () => {
  beforeEach(() => {
    vi.unstubAllEnvs();
    disabledSources.clear();
    for (const name of INFISICAL_ENV_VARS) vi.stubEnv(name, "");
    for (const scope of SCOPES) {
      vi.stubEnv(`INFISICAL_${scope.toUpperCase()}_PROJECT_ID`, `mock-${scope}-project-id`);
      vi.stubEnv(`INFISICAL_${scope.toUpperCase()}_READ_TOKEN`, TOKENS[scope]);
    }
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("exposes exactly the Infisical probe in the secrets category", () => {
    expect(SECRETS_PROBES).toHaveLength(1);
    expect(infisical.name).toBe("Infisical");
    expect(infisical.category).toBe("secrets");
    expect(infisical.requiredEnv).toEqual([]);
  });

  it("reports unconfigured, without any request, when no service token is set", async () => {
    for (const scope of SCOPES) vi.stubEnv(`INFISICAL_${scope.toUpperCase()}_READ_TOKEN`, "");
    vi.stubEnv("INFISICAL_UM_READ_TOKEN", "");
    vi.stubEnv("INFISICAL_TOKEN", "");
    const calls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => { calls.push(String(input)); throw new Error("unexpected upstream call"); }));
    expect(infisical.isConfigured()).toBe(false);
    expect(await infisical.probe()).toEqual({ state: "unconfigured", headline: null, metrics: [] });
    expect(calls).toEqual([]);
  });

  it("reports healthy once every configured scope verifies", async () => {
    const { requestedUrls } = installMock();

    const result = await infisical.probe();

    expect(result.state).toBe("healthy");
    expect(result.error).toBeUndefined();
    expect(result.headline).toBe("4 connections verified for prod.");
    expect(result.metrics).toEqual([
      { label: "SocraticTrade.com", value: "Scope verified" },
      { label: "Congress.Trade", value: "Scope verified" },
      { label: "Shared", value: "Scope verified" },
      { label: "Usage-Monitor", value: "Scope verified" },
      { label: "Environment", value: "prod" },
    ]);
    // Only the token metadata endpoint is ever touched; no universal auth.
    expect(requestedUrls.every((path) => path === "/api/v2/service-token")).toBe(true);
    expect(requestedUrls.some((path) => path.includes("universal-auth"))).toBe(false);
    const rendered = JSON.stringify(result);
    for (const token of Object.values(TOKENS)) expect(rendered).not.toContain(token);
  });

  it("degrades and names the scope when one token is rejected among working ones", async () => {
    installMock({ rejected: ["st"] });

    const result = await infisical.probe();

    expect(result.state).toBe("degraded");
    expect(result.error).toBe("token_rejected");
    expect(result.headline).toBe(
      "3 of 4 connections verified.  The SocraticTrade.com connection could not be verified, so that scope's credential sync is stalled."
    );
    expect(result.metrics).toContainEqual({ label: "SocraticTrade.com", value: "Rejected", hint: "HTTP 401" });
  });

  it("renders unavailable when the only scope's token is rejected", async () => {
    for (const scope of SCOPES) if (scope !== "um") vi.stubEnv(`INFISICAL_${scope.toUpperCase()}_READ_TOKEN`, "");
    installMock({ rejected: ["um"] });

    const result = await infisical.probe();

    expect(result.state).toBe("unavailable");
    expect(result.error).toBe("unauthorized");
    expect(result.headline).toBe(
      "Infisical rejected the service token.  Provider credential sync cannot refresh secrets."
    );
    expect(result.metrics).toEqual([]);
  });

  it("renders degraded on a server-side upstream failure", async () => {
    for (const scope of SCOPES) if (scope !== "um") vi.stubEnv(`INFISICAL_${scope.toUpperCase()}_READ_TOKEN`, "");
    installMock({ status: 503 });

    const result = await infisical.probe();

    expect(result.state).toBe("degraded");
    expect(result.error).toBe("upstream_error");
    expect(result.headline).toBe(
      "Infisical returned HTTP 503.  Secret visibility could not be confirmed."
    );
  });

  it("renders unreachable when the request never completes", async () => {
    for (const scope of SCOPES) if (scope !== "um") vi.stubEnv(`INFISICAL_${scope.toUpperCase()}_READ_TOKEN`, "");
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("Request to https://app.infisical.com failed"); }));

    const result = await infisical.probe();

    expect(result.state).toBe("unreachable");
    expect(result.error).toBe("unreachable");
    expect(result.headline).toBe(
      "Infisical did not respond.  Provider credential sync could not be verified."
    );
  });

  it("refuses a base URL that is not an allowed Infisical host", async () => {
    vi.stubEnv("INFISICAL_BASE_URL", "https://infisical.attacker.example");
    const calls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => { calls.push(String(input)); throw new Error("unexpected upstream call"); }));

    const result = await infisical.probe();

    expect(result.state).toBe("degraded");
    expect(result.error).toBe("invalid_base_url");
    expect(calls).toEqual([]);
  });

  it("reports a stored connection that still uses the retired mode", async () => {
    const { InfisicalAuthError } = await import("../infisical-auth");
    const connections = await import("../infisical-connections");
    const mocked = vi.mocked(connections.resolveInfisicalConnection);
    const original = mocked.getMockImplementation();
    mocked.mockRejectedValue(new InfisicalAuthError("machine_identity_retired"));

    try {
      const result = await infisical.probe();

      expect(result.state).toBe("degraded");
      expect(result.error).toBe("machine_identity_retired");
      expect(result.headline).toContain("retired machine identity");
    } finally {
      mocked.mockImplementation(original!);
    }
  });

  it("does not count a disabled scope", async () => {
    disabledSources.add("ct");
    installMock();

    const result = await infisical.probe();

    expect(result.state).toBe("healthy");
    expect(result.metrics.some((entry) => entry.label === "Congress.Trade")).toBe(false);
    expect(result.metrics.filter((entry) => entry.value === "Scope verified")).toHaveLength(3);
  });
});
