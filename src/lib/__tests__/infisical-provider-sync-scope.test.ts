import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { setupPrismaSqliteTestDb } from "./setup-test-db";

/**
 * Scope-level behaviour of the provider credential sync: a scope listing that
 * is larger than the general Infisical body ceiling must still be readable,
 * and a mapping that failed must name itself (UM-1695).
 */

const ENCRYPTION_KEY = "57".repeat(32);

interface ScopeFixture {
  source: "st" | "ct" | "shared" | "um";
  clientIdEnv: string;
  clientSecretEnv: string;
  projectIdEnv: string;
  pathEnv: string;
  clientId: string;
  clientSecret: string;
  projectId: string;
  secretPath: string;
}

const SCOPES: readonly ScopeFixture[] = [
  {
    source: "st",
    clientIdEnv: "INFISICAL_ST_CLIENT_ID",
    clientSecretEnv: "INFISICAL_ST_CLIENT_SECRET",
    projectIdEnv: "INFISICAL_ST_PROJECT_ID",
    pathEnv: "INFISICAL_ST_SECRET_PATH",
    clientId: "client-st",
    clientSecret: "bootstrap-st",
    projectId: "project-st",
    secretPath: "/",
  },
  {
    source: "ct",
    clientIdEnv: "INFISICAL_CT_CLIENT_ID",
    clientSecretEnv: "INFISICAL_CT_CLIENT_SECRET",
    projectIdEnv: "INFISICAL_CT_PROJECT_ID",
    pathEnv: "INFISICAL_CT_SECRET_PATH",
    clientId: "client-ct",
    clientSecret: "bootstrap-ct",
    projectId: "project-ct",
    secretPath: "/",
  },
  {
    source: "shared",
    clientIdEnv: "INFISICAL_SHARED_CLIENT_ID",
    clientSecretEnv: "INFISICAL_SHARED_CLIENT_SECRET",
    projectIdEnv: "INFISICAL_SHARED_PROJECT_ID",
    pathEnv: "INFISICAL_SHARED_SECRET_PATH",
    clientId: "client-shared",
    clientSecret: "bootstrap-shared",
    projectId: "project-shared",
    secretPath: "/",
  },
  {
    source: "um",
    clientIdEnv: "INFISICAL_UM_CLIENT_ID",
    clientSecretEnv: "INFISICAL_UM_CLIENT_SECRET",
    projectIdEnv: "INFISICAL_UM_PROJECT_ID",
    pathEnv: "INFISICAL_UM_SECRET_PATH",
    clientId: "client-um",
    clientSecret: "bootstrap-um",
    projectId: "project-um",
    secretPath: "/",
  },
];

/** Every secret name the credential mappings can ask a scope for. */
const MAPPED_NAMES = [
  "ANTHROPIC_ADMIN_KEY",
  "BACKBLAZE_APPLICATION_KEY",
  "BACKBLAZE_APPLICATION_KEY_ID",
  "COOLIFY_API_TOKEN",
  "DEEPSEEK_API_KEY",
  "GEMINI_API_KEY",
  "HETZNER_API_TOKEN",
  "LANGFUSE_PUBLIC_KEY",
  "LANGFUSE_SECRET_KEY",
  "LLAMAPARSE_API_KEY",
  "MISTRAL_API_KEY",
  "NAMECHEAP_API_KEY",
  "NAMECHEAP_API_USER",
  "NAMECHEAP_CLIENT_IP",
  "OPENAI_API_KEY",
  "OPENROUTER_API_KEY",
  "PINECONE_API_KEY",
  "RESEND_API_KEY",
  "SENTRY_AUTH_TOKEN",
  "SENTRY_ORG",
  "STRIPE_SECRET_KEY",
  "TWELVEDATA_API_KEY",
  "TWILIO_ACCOUNT_SID",
  "TWILIO_AUTH_TOKEN",
  "UNUSUAL_WHALES_API_KEY",
  "XAI_API_KEY",
] as const;

function scopeValues(scope: string): Record<string, string> {
  const values: Record<string, string> = {};
  for (const name of MAPPED_NAMES) values[name] = `${scope}-${name.toLowerCase()}`;
  return values;
}

/** A listing large enough to exceed the general 128 KB body ceiling. */
function listingSizedValues(scope: string): Record<string, string> {
  const values = scopeValues(scope);
  for (let index = 0; index < 6000; index += 1) {
    values[`FILLER_${index}`] = "filler";
  }
  return values;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

interface MockOptions {
  /** Scope whose listing answers with HTTP 500. */
  failingScope?: ScopeFixture["source"];
}

function installMock(
  values: Record<string, Record<string, string>>,
  options: MockOptions = {}
): void {
  const byProject = new Map<string, Record<string, string>>();
  for (const scope of SCOPES) byProject.set(scope.projectId, values[scope.source] ?? {});

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(
        typeof input === "string" || input instanceof URL ? input : input.url
      );
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.pathname === "/api/v1/auth/universal-auth/login") {
        return jsonResponse({ accessToken: "scope-token" });
      }
      if (url.pathname === "/api/v4/secrets") {
        const projectId = url.searchParams.get("projectId") ?? "";
        const scope = SCOPES.find((item) => item.projectId === projectId);
        if (scope && scope.source === options.failingScope) {
          return jsonResponse({ error: "scope inaccessible" }, 500);
        }
        const rows = byProject.get(projectId) ?? {};
        return jsonResponse({
          secrets: Object.keys(rows).map((secretKey) => ({ secretKey })),
        });
      }
      if (url.pathname.startsWith("/api/v4/secrets/")) {
        const name = decodeURIComponent(url.pathname.slice("/api/v4/secrets/".length));
        const projectId = url.searchParams.get("projectId") ?? "";
        const rows = byProject.get(projectId) ?? {};
        const value = rows[name];
        if (value === undefined) {
          return jsonResponse({ error: "not found" }, 404);
        }
        return jsonResponse({
          secret: {
            secretKey: name,
            secretValue: value,
            type: "shared",
            workspace: projectId,
            environment: "prod",
            secretPath: "/",
          },
        });
      }
      void method;
      return jsonResponse({ error: "unexpected request" }, 404);
    })
  );
}

let testDir: string;
let prisma: typeof import("@/lib/prisma").prisma;
let syncProviderCredentialsFromInfisical: typeof import("@/lib/infisical-provider-sync").syncProviderCredentialsFromInfisical;

beforeAll(async () => {
  testDir = fs.mkdtempSync(path.join(os.tmpdir(), "infisical-scope-sync-"));
  const dbPath = path.join(testDir, "test.db");
  process.env.DATABASE_URL = `file:${dbPath}`;
  process.env.ENCRYPTION_KEY = ENCRYPTION_KEY;
  setupPrismaSqliteTestDb(dbPath);
  ({ prisma } = await import("@/lib/prisma"));
  ({ syncProviderCredentialsFromInfisical } = await import(
    "@/lib/infisical-provider-sync"
  ));
}, 60_000);

afterAll(async () => {
  await prisma?.$disconnect();
  fs.rmSync(testDir, { recursive: true, force: true });
});

beforeEach(async () => {
  process.env.INFISICAL_PROVIDER_SYNC_ENABLED = "true";
  process.env.INFISICAL_ENV = "prod";
  for (const scope of SCOPES) {
    process.env[scope.clientIdEnv] = scope.clientId;
    process.env[scope.clientSecretEnv] = scope.clientSecret;
    process.env[scope.projectIdEnv] = scope.projectId;
    process.env[scope.pathEnv] = scope.secretPath;
  }
  vi.spyOn(console, "info").mockImplementation(() => undefined);
  await prisma.provider.deleteMany();
  await prisma.project.deleteMany();
});

describe("provider credential sync scope reads", () => {
  it("reads a scope listing larger than the general body ceiling (UM-1695)", async () => {
    const values: Record<string, Record<string, string>> = {};
    for (const scope of SCOPES) {
      values[scope.source] =
        scope.source === "st"
          ? listingSizedValues(scope.source)
          : scopeValues(scope.source);
    }
    installMock(values);

    const result = await syncProviderCredentialsFromInfisical();

    expect(
      result.sources.find((source) => source.source === "st")
    ).toMatchObject({ configured: true, status: "synced" });
    expect(result.failed).toBe(0);
    expect(result.failures ?? []).toEqual([]);
    const rows = await prisma.provider.findMany({
      where: { label: "SocraticTrade.com" },
      select: { name: true },
    });
    const names = rows.map((row) => row.name);
    expect(names).toContain("hetzner");
    expect(names).toContain("pinecone");
    expect(names).toContain("sentry");
  });

  it("names every mapping that failed instead of reporting a bare count (UM-1695)", async () => {
    const values: Record<string, Record<string, string>> = {};
    for (const scope of SCOPES) values[scope.source] = scopeValues(scope.source);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    installMock(values, { failingScope: "st" });

    const result = await syncProviderCredentialsFromInfisical();

    expect(result.failed).toBeGreaterThan(0);
    expect(result.failures).toBeDefined();
    expect(result.failures!.length).toBe(result.failed);
    expect(
      result.failures!.find((entry) => entry.provider === "hetzner")
    ).toMatchObject({
      provider: "hetzner",
      scope: "st",
      source: "st",
      reason: "scope_unreadable",
      errorCode: "scope_http_500",
    });
    for (const entry of result.failures!) {
      expect(entry.provider).toBeTruthy();
      expect(entry.scope).toBeTruthy();
      expect(entry.reason).toBeTruthy();
    }
    expect(
      warn.mock.calls.some((call) =>
        String(call[0]).includes("[infisical-provider-sync]")
      )
    ).toBe(true);
    warn.mockRestore();
  });
});
