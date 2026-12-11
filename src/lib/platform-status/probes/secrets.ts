/**
 * Secrets platform probes.
 *
 * Infisical is the fleet's credential source of truth: every project scope is
 * read with a scoped service token, and `infisical-provider-sync` pulls
 * provider credentials from four project scopes.  When a service token stops
 * authenticating nothing crashes — provider keys simply stop rotating, which
 * is a silent production outage.  This probe makes that failure loud by
 * proving, on every sweep, that each configured connection still
 * authenticates and still holds the folder scope it declares.
 *
 * The probe reads names only.  The service-token metadata endpoint reports
 * the token's own permissions and folders, never a secret value, and
 * nothing derived from a token is ever placed on the card.
 */

import { resolveProdInfisicalEnvironment } from "../../infisical-environment";
import { resolveInfisicalConnection, hasStoredInfisicalConnections, isInfisicalConnectionDisabled, type InfisicalConnection, type InfisicalSource } from "../../infisical-connections";
import { authorizeInfisical, InfisicalAuthError } from "../../infisical-auth";
import {
  envValue,
  failureResult,
  formatCount,
  metric,
  upstreamFailure,
} from "../probe-helpers";
import type { PlatformMetric, PlatformProbe, PlatformProbeResult } from "../types";
import { unconfiguredResult } from "../types";

/** Same default host `infisical-provider-sync` uses. */
const DEFAULT_BASE_URL = "https://app.infisical.com";
/** Same allowlist `infisical-provider-sync.infisicalBaseUrl()` enforces. */
const ALLOWED_HOSTS = new Set(["app.infisical.com", "us.infisical.com", "eu.infisical.com"]);


interface ScopeDefinition {
  source: InfisicalSource;
  /** Project display name, used verbatim as the metric label. */
  label: string;
  /** Scoped service token env var for this project. */
  readTokenEnv: string;
  projectIdEnv: string;
  pathEnv: string;
  defaultProjectId: string;
}

/**
 * Mirrors `SOURCE_DEFINITIONS` in `src/lib/infisical-provider-sync.ts` — same
 * project env var names, same verified default project ids (project ids
 * identify a project and are not credentials).  Keep the two lists in step.
 */
const SCOPES: readonly ScopeDefinition[] = [
  {
    source: "st",
    label: "SocraticTrade.com",
    readTokenEnv: "INFISICAL_ST_READ_TOKEN",
    projectIdEnv: "INFISICAL_ST_PROJECT_ID",
    pathEnv: "INFISICAL_ST_SECRET_PATH",
    defaultProjectId: process.env.INFISICAL_ST_PROJECT_ID || "",
  },
  {
    source: "ct",
    label: "Congress.Trade",
    readTokenEnv: "INFISICAL_CT_READ_TOKEN",
    projectIdEnv: "INFISICAL_CT_PROJECT_ID",
    pathEnv: "INFISICAL_CT_SECRET_PATH",
    defaultProjectId: process.env.INFISICAL_CT_PROJECT_ID || "",
  },
  {
    source: "shared",
    label: "Shared",
    readTokenEnv: "INFISICAL_SHARED_READ_TOKEN",
    projectIdEnv: "INFISICAL_SHARED_PROJECT_ID",
    pathEnv: "INFISICAL_SHARED_SECRET_PATH",
    defaultProjectId: process.env.INFISICAL_SHARED_PROJECT_ID || "",
  },
  {
    source: "um",
    label: "Usage-Monitor",
    readTokenEnv: "INFISICAL_UM_READ_TOKEN",
    projectIdEnv: "INFISICAL_UM_PROJECT_ID",
    pathEnv: "INFISICAL_UM_SECRET_PATH",
    defaultProjectId: process.env.INFISICAL_UM_PROJECT_ID || "",
  },
] as const;

interface ResolvedScope {
  connection: InfisicalConnection;
  label: string;
}

interface ResolvedScopes {
  ready: ResolvedScope[];
  /** Scopes whose configured credential could not be resolved. */
  incomplete: number;
  /** Scopes whose stored connection still uses the retired mode. */
  retired: number;
}

/** Resolve saved connections or explicit project service tokens; never a fleet fallback. */
async function resolveScopes(): Promise<ResolvedScopes> {
  const ready: ResolvedScope[] = [];
  let incomplete = 0;
  let retired = 0;

  for (const scope of SCOPES) {
    if (isInfisicalConnectionDisabled(scope.source)) continue;
    let connection: InfisicalConnection | null;
    try { connection = await resolveInfisicalConnection(scope.source); }
    catch (error) {
      if (error instanceof InfisicalAuthError && error.code === "machine_identity_retired") retired += 1;
      else incomplete += 1;
      continue;
    }
    if (connection) ready.push({ connection, label: scope.label });
  }

  return { ready, incomplete, retired };
}

/** The configured base URL, or null when it is not an allowed Infisical host. */
function allowedBaseUrl(): string | null {
  let url: URL;
  try {
    url = new URL(envValue("INFISICAL_BASE_URL") ?? DEFAULT_BASE_URL);
  } catch {
    return null;
  }
  if (
    url.protocol !== "https:" ||
    !ALLOWED_HOSTS.has(url.hostname) ||
    (url.pathname !== "/" && url.pathname !== "") ||
    url.search ||
    url.hash
  ) {
    return null;
  }
  return url.origin;
}

type ScopeOutcome =
  | { kind: "ok"; label: string }
  | { kind: "http"; label: string; status: number }
  | { kind: "error"; label: string; error: unknown };

/**
 * Prove that one scoped service token still authenticates and still holds
 * every folder it declares.  No secret value is ever requested.
 */
async function readScope(
  baseUrl: string,
  scope: ResolvedScope
): Promise<ScopeOutcome> {
  try {
    for (const path of scope.connection.readPaths) {
      await authorizeInfisical(scope.connection, path, "read", { baseUrl });
    }
    return { kind: "ok", label: scope.label };
  } catch (error) {
    if (error instanceof InfisicalAuthError && /^http_\d+$/.test(error.code)) return { kind: "http", label: scope.label, status: Number(error.code.slice(5)) };
    return { kind: "error", label: scope.label, error };
  }
}

function isConfigured(): boolean {
  return hasStoredInfisicalConnections() || SCOPES.some((scope) => !isInfisicalConnectionDisabled(scope.source) && Boolean(envValue(scope.readTokenEnv)));
}

async function probe(): Promise<PlatformProbeResult> {
  const { ready, incomplete, retired } = await resolveScopes();
  if (ready.length === 0 && incomplete === 0 && retired === 0) return unconfiguredResult();
  const baseUrl = allowedBaseUrl();
  if (!baseUrl) {
    return {
      state: "degraded",
      headline:
        "The configured Infisical base URL is not an allowed host.  Fix INFISICAL_BASE_URL to probe secrets.",
      metrics: [],
      error: "invalid_base_url",
    };
  }

  if (ready.length === 0) {
    if (retired > 0) {
      return {
        state: "degraded",
        headline:
          "A stored Infisical connection still uses the retired machine identity.  Replace it with a scoped service token in Settings.",
        metrics: [],
        error: "machine_identity_retired",
      };
    }
    return {
      state: "degraded",
      headline:
        "No Infisical connection is fully configured.  Configure a scoped service token in Settings.",
      metrics: [],
      error: "incomplete_credentials",
    };
  }

  const environment = resolveProdInfisicalEnvironment(
    envValue("INFISICAL_ENV"),
    "INFISICAL_ENV"
  );
  const outcomes = await Promise.all(
    ready.map((scope) => readScope(baseUrl, scope))
  );

  // Aggregate PER SCOPE.  The four scopes are independent — the whole
  // reason they exist separately — so one rejected token must not erase the
  // three that still work.  Failure only outranks success when NOTHING
  // succeeded.
  const authenticated = outcomes.filter(
    (outcome): outcome is Extract<ScopeOutcome, { kind: "ok" }> => outcome.kind === "ok"
  );
  const rejectedScopes = outcomes.filter(
    (outcome): outcome is Extract<ScopeOutcome, { kind: "http" }> =>
      outcome.kind === "http" && (outcome.status === 401 || outcome.status === 403)
  );

  if (authenticated.length === 0) {
    // Total failure — the old wholesale verdicts, worst first.
    if (rejectedScopes.length > 0) {
      return upstreamFailure(
        rejectedScopes[0].status,
        "Infisical rejected the service token.  Provider credential sync cannot refresh secrets."
      );
    }
    const failed = outcomes.find(
      (outcome): outcome is Extract<ScopeOutcome, { kind: "http" }> => outcome.kind === "http"
    );
    if (failed) {
      return upstreamFailure(
        failed.status,
        `Infisical returned HTTP ${failed.status}.  Secret visibility could not be confirmed.`
      );
    }
    const unreachable = outcomes.find(
      (outcome): outcome is Extract<ScopeOutcome, { kind: "error" }> => outcome.kind === "error"
    );
    if (unreachable) {
      return failureResult(
        unreachable.error,
        "Infisical did not respond.  Provider credential sync could not be verified."
      );
    }
    return {
      state: "degraded",
      headline:
        "Infisical returned an unexpected response.  Secret visibility could not be confirmed.",
      metrics: [],
      error: "invalid_response",
    };
  }

  // Partial failure — degraded, naming exactly which scope needs attention
  // so the operator rotates one token instead of suspecting all four.
  const troubled = outcomes.filter((outcome) => outcome.kind !== "ok");
  if (troubled.length > 0) {
    const names = troubled.map((outcome) => outcome.label).join(", ");
    const metrics: PlatformMetric[] = [
      ...authenticated.map((outcome) => metric(outcome.label, "Scope verified")),
      ...troubled.map((outcome) =>
        metric(
          outcome.label,
          outcome.kind === "http" && (outcome.status === 401 || outcome.status === 403)
            ? "Rejected"
            : "Unreachable",
          outcome.kind === "http" ? `HTTP ${outcome.status}` : undefined
        )
      ),
    ];
    return {
      state: "degraded",
      headline: `${authenticated.length} of ${outcomes.length} connections verified.  The ${names} ${troubled.length === 1 ? "connection" : "connections"} could not be verified, so that scope's credential sync is stalled.`,
      metrics,
      error: rejectedScopes.length > 0 ? "token_rejected" : "scope_unreachable",
    };
  }
  const metrics: PlatformMetric[] = authenticated.map((outcome) =>
    metric(outcome.label, "Scope verified")
  );
  if (incomplete > 0) {
    metrics.push(
      metric(
        "Incomplete Connections",
        formatCount(incomplete, "connection", "connections"),
        "a scoped service token must be set"
      )
    );
  }
  if (retired > 0) {
    metrics.push(
      metric(
        "Retired Connections",
        formatCount(retired, "connection", "connections"),
        "replace it with a scoped service token"
      )
    );
  }
  metrics.push(metric("Environment", environment));

  if (incomplete > 0 || retired > 0) {
    return {
      state: "degraded",
      headline: `${formatCount(authenticated.length, "connection", "connections")} verified for ${environment}.  ${retired > 0 ? `${formatCount(retired, "connection", "connections")} still use the retired machine identity.` : `${formatCount(incomplete, "connection", "connections")} could not be resolved.`}`,
      metrics,
      error: retired > 0 ? "machine_identity_retired" : "incomplete_credentials",
    };
  }

  return {
    state: "healthy",
    headline: `${formatCount(authenticated.length, "connection", "connections")} verified for ${environment}.`,
    metrics,
  };
}

export const SECRETS_PROBES: readonly PlatformProbe[] = [
  {
    id: "infisical",
    name: "Infisical",
    category: "secrets",
    // Saved or explicit project service tokens enable each independent scope.
    requiredEnv: [],
    consoleUrl: "https://app.infisical.com",
    isConfigured,
    probe,
  },
];
