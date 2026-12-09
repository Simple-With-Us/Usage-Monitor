// =============================================================================
// app-settings — Infisical sole-source-of-truth for app-level tunable knobs
// =============================================================================
//
// "Truth" per INFISICAL.md: secrets AND env config AND tunable settings knobs
// live in the Infisical `usage-monitor` project.  This module owns the
// *tunable knobs* an admin changes without a code deploy: adapter timeouts,
// ingest emergency switches, alert routing knobs, readiness thresholds, and
// the settings refresh interval itself.
//
// Secrets (tokens, keys, DSNs, DATABASE_URL, ENCRYPTION_KEY, DASHBOARD_PASSWORD)
// and other service config stay in process.env, populated from the SAME
// Infisical project by the existing Infisical→Coolify env sync (the deployment
// path).  See INFISICAL.md for the full inventory and the boundary.
//
// Runtime contract (fleet-wide canonical pattern):
//   - init()        loads every secret for the project+environment into an
//                   in-memory cache at startup.  When a scoped service token
//                   is present (INFISICAL_TOKEN, the Coolify bootstrap name,
//                   resolved by scripts/lib/infisical-app-auth-env.mjs) it
//                   runs in service-token mode instead: the token is the
//                   loader's only credential, the 5-minute refresh and the
//                   admin write-through run on it unchanged, and a 401
//                   surfaces instead of triggering a re-login.  When
//                   universal-auth credentials are absent (local dev, CI,
//                   build) it stays in
//                   env-fallback mode and reads process.env live — no network.
//                   When credentials ARE present but the Infisical load fails,
//                   it logs LOUDLY and stays in env-fallback mode: the
//                   deploy-time env sync already carries Infisical values, so
//                   staleness is safer than a failed boot.
//   - get()/getBool()/getInt()/getFloat()  read memory ONLY in Infisical
//                   mode.  They never touch the network, so they are safe in
//                   hot request/tick paths.
//   - refresh()     re-reads Infisical and swaps the cache on success.  On
//                   failure it logs loudly and keeps the last-known-good
//                   cache.  Runs automatically every INFISICAL_SETTINGS_REFRESH_MS
//                   (default 5 min) and on SIGHUP (wired in instrumentation.ts).
//   - set()         write-through: validates against the schema below, writes
//                   to Infisical FIRST, then updates the cache.  If the
//                   Infisical write fails the save fails — cache and Infisical
//                   never diverge silently.  In env-fallback mode (no creds)
//                   it writes process.env, matching the pre-SOT local-dev
//                   behavior of the settings PUT route.
//   - settingsEnv() a process.env overlay for legacy default-parameter seams
//                   (readAlertDeliveryConfig, resolveUsageReadToken, ...):
//                   knob keys resolve through this service, everything else
//                   passes through to process.env unchanged.
//
// NOT server-only (deliberately — see Kody finding evaluated below): this
// module's read methods (get/getBool/has/...) are value-imported by
// src/lib/provider-manifest.ts, which is reachable from the "use client"
// FleetQuotaMatrixCard (via quota-windows.ts -> AgentsDashboard.tsx). A
// top-level `import "server-only"` here — or anywhere in its import graph,
// including behind a *dynamic* `import()` — fails the production build with
// "'server-only' cannot be imported from a Client Component module", because
// Next's Turbopack RSC boundary check walks dynamic imports too (confirmed
// against this exact file via `npm run build`; a dynamic-import split, the
// pattern instrumentation.ts uses for the edge-runtime bundle, does NOT dodge
// this specific check the way it dodges the edge/nodejs runtime split).
// init() — the only call site that reads the actual Infisical client secret,
// via resolveCredentials() below — is invoked exclusively from
// instrumentation.ts (Node server startup), never from client-reachable code.
// That is the real security boundary; the sentinel package cannot be layered
// on top of it without breaking the build. See INFISICAL.md.

import {
  createInfisicalSettings,
  InfisicalWriteError,
  type InfisicalSettings,
} from "@jaywedgeworth22/congress-trading-shared";
import { resolveUmInfisicalEnv } from "../../scripts/lib/infisical-app-auth-env.mjs";
import { resolveProdInfisicalEnvironment } from "./infisical-environment";

const DEFAULT_REFRESH_MS = 300_000; // 5 minutes, per the canonical pattern.

/** Infisical `usage-monitor` project id — from env only (see INFISICAL.md). */
export function resolveInfisicalProjectId(
  env: NodeJS.ProcessEnv = process.env
): string | undefined {
  const id =
    env.INFISICAL_UM_PROJECT_ID?.trim() ||
    env.INFISICAL_PROJECT_ID?.trim() ||
    env.INFISICAL_APP_PROJECT_ID?.trim();
  return id || undefined;
}

export type AppSettingType = "string" | "int" | "float" | "bool";

export interface AppSettingDef {
  /** The Infisical secret key (and env var name in env-fallback mode). */
  key: string;
  type: AppSettingType;
  /** Compiled default, used when the key is absent everywhere. */
  defaultValue: string;
  /** Inclusive numeric bounds (int/float). */
  min?: number;
  /** Inclusive numeric bounds (int/float). */
  max?: number;
  /** When true, `min` is exclusive (value must be > min). */
  minExclusive?: boolean;
  /** Allowed values for string settings (compared case-insensitively). */
  allowed?: string[];
  description: string;
}

/**
 * The full inventory of app-level tunable knobs owned by this module.
 * Every key here is writable through the admin PUT /api/settings/runtime
 * route (dashboard session only) with write-through to Infisical.
 * Non-sensitive defaults may exist in the Infisical project; secret keys
 * NEVER appear here — they ride the env-sync deployment path.
 */
export const APP_SETTING_DEFS: AppSettingDef[] = [
  {
    key: "ADAPTER_HTTP_TIMEOUT_MS",
    type: "int",
    defaultValue: "30000",
    min: 1,
    max: 600_000,
    description:
      "Per-request timeout (ms) for provider poll fetches in src/lib/adapters/helpers.ts.",
  },
  {
    key: "ADAPTER_PROVIDER_TIMEOUT_MS",
    type: "int",
    defaultValue: "90000",
    min: 1,
    max: 1_800_000,
    description:
      "Outer per-provider time budget (ms) in fetchAllDueProviders (src/lib/usage-recorder.ts).",
  },
  {
    key: "READY_DISK_WARN_FREE_BYTES",
    type: "int",
    defaultValue: String(5 * 1024 * 1024 * 1024),
    min: 0,
    description:
      "Free-bytes warn threshold reported by /api/ready checks.disk (observability only).",
  },
  {
    key: "OTLP_METRICS_INGEST_ENABLED",
    type: "bool",
    defaultValue: "true",
    description:
      "Emergency switch for the database-writing POST /api/otlp/v1/metrics route (explicit false → 503).",
  },
  {
    key: "OTLP_SYSTEM_METRICS_INGEST_ENABLED",
    type: "bool",
    defaultValue: "false",
    description:
      "Opt-in persistence of host system.* OTLP metrics (default-off: they flood ExternalUsageEvent).",
  },
  {
    key: "OTLP_GEN_AI_ENABLED",
    type: "bool",
    defaultValue: "true",
    description:
      "Master switch for generic OTel gen_ai metric mapping on POST /api/otlp/v1/metrics.",
  },
  {
    key: "OTLP_GEN_AI_ALLOW_OVERLAP",
    type: "bool",
    defaultValue: "false",
    description:
      "When true, persist gen_ai rows even for platforms that already have a local JSONL collector.",
  },
  {
    key: "INGEST_COST_DERIVATION_ENABLED",
    type: "bool",
    defaultValue: "false",
    description:
      "Derive cost estimates for unpriced usage/token ingest events (metadata only; never cash).",
  },
  {
    key: "USAGE_INGEST_REQUIRE_SCOPED_TOKENS",
    type: "bool",
    defaultValue: "false",
    description:
      "When true, unscoped USAGE_INGEST_TOKEN ingest is denied; only per-producer scoped tokens work.",
  },
  {
    key: "USAGE_READ_TOKEN_ALLOW_INGEST_FALLBACK",
    type: "bool",
    defaultValue: "false",
    description:
      "Break-glass: allow USAGE_INGEST_TOKEN on read routes in production. Keep false.",
  },
  {
    key: "USAGE_SCHEDULER_ENABLED",
    type: "bool",
    defaultValue: "true",
    description:
      "Emergency switch for the in-process 15-minute poll scheduler (explicit false disables).",
  },
  {
    key: "ALERT_MIN_SEVERITY",
    type: "string",
    defaultValue: "warning",
    allowed: ["info", "warning", "critical"],
    description: "Minimum alert severity that gets delivered (alert-delivery).",
  },
  {
    key: "ALERT_EMAIL_ENABLED",
    type: "bool",
    defaultValue: "true",
    description: "Master enable for the email alert channel (Resend).",
  },
  {
    key: "ALERT_DISABLE_EMAIL",
    type: "bool",
    defaultValue: "false",
    description: "Hard-disable email alert delivery.",
  },
  {
    key: "ALERT_REMINDER_HOURS",
    type: "float",
    defaultValue: "24",
    min: 0,
    minExclusive: true,
    max: 24 * 30,
    description: "Cadence (hours) for re-reminding on still-open alert incidents.",
  },
  {
    key: "ALERT_DELIVERY_TIMEOUT_MS",
    type: "float",
    defaultValue: "10000",
    min: 1,
    max: 60_000,
    description: "Per-channel delivery timeout (ms) for alert webhooks/email.",
  },
  {
    key: "ALERT_DELIVERY_MAX_ATTEMPTS",
    type: "int",
    defaultValue: "3",
    min: 1,
    max: 5,
    description: "Max delivery attempts per alert channel.",
  },
  {
    key: "ALERT_UNASSIGNED_SPEND_FLOOR_USD",
    type: "float",
    defaultValue: "25",
    min: 0,
    max: 1_000_000,
    description:
      "Unassigned-spend floor (USD) below which project-budget alerts are suppressed.",
  },
  {
    key: "INFISICAL_SETTINGS_REFRESH_MS",
    type: "int",
    defaultValue: String(DEFAULT_REFRESH_MS),
    min: 60_000,
    max: 3_600_000,
    description:
      "Background cache refresh interval (ms). Restart-applied: it seeds the refresh timer at boot.",
  },
  {
    key: "PROVIDER_MANIFEST_JSON",
    type: "string",
    // "No overrides" — an unset knob serves the compiled-in seed manifest
    // (see DEFAULT_PROVIDER_MANIFEST in src/lib/provider-manifest.ts).
    defaultValue: '{"version":"1","providers":[]}',
    description:
      "Backend-driven provider display registry served via /api/quota-windows' providerGroups[]. Display/config only — no secrets. JSON shape: { version: '1', providers: [{ key, label?, sortOrder?, iconHint?, aliases?, expected?, terms?: { defaultWindowLabel?, via? } }] }. Manifest wins per-field over compiled defaults; malformed JSON falls back to defaults.",
  },
];

const SETTING_DEF_BY_KEY = new Map(APP_SETTING_DEFS.map((d) => [d.key, d]));
export const APP_SETTING_KEYS = new Set(SETTING_DEF_BY_KEY.keys());

export function getAppSettingDef(key: string): AppSettingDef | undefined {
  return SETTING_DEF_BY_KEY.get(key);
}

/**
 * Infisical environment slug.  Always `prod` (owner directive 2026-10-10: dev
 * and staging are being retired), whatever NODE_ENV says.  A `UM_INFISICAL_ENV`
 * override with any other value is refused: it logs one warning and is ignored.
 */
export function resolveInfisicalEnvironment(
  env: NodeJS.ProcessEnv = process.env
): string {
  return resolveProdInfisicalEnvironment(env.UM_INFISICAL_ENV, "UM_INFISICAL_ENV");
}

export interface AppSettingsCredentials {
  clientId?: string;
  clientSecret?: string;
  /**
   * Scoped Infisical service token (read + write on the usage-monitor
   * project, prod, path /).  The adapter resolves it from INFISICAL_TOKEN
   * (the Coolify bootstrap name for this app) or INFISICAL_UM_READ_TOKEN,
   * and only for values in service-token form (`st.` prefix).  When it is
   * present the loader runs in service-token mode and the universal-auth
   * pair is not used, even if it is also present.
   */
  serviceToken?: string;
}

export function resolveCredentials(
  env: NodeJS.ProcessEnv = process.env
): AppSettingsCredentials {
  const auth = resolveUmInfisicalEnv(env);
  return {
    clientId: auth.clientId,
    clientSecret: auth.clientSecret,
    serviceToken: auth.serviceToken,
  };
}

const TRUE_VALUES = new Set(["true", "1", "yes", "on"]);
const FALSE_VALUES = new Set(["false", "0", "no", "off"]);

function parseBool(raw: string | undefined): boolean | undefined {
  if (raw == null) return undefined;
  const normalized = raw.trim().toLowerCase();
  if (TRUE_VALUES.has(normalized)) return true;
  if (FALSE_VALUES.has(normalized)) return false;
  return undefined;
}

function normalizeForWrite(def: AppSettingDef, value: string): string {
  const trimmed = value.trim();
  switch (def.type) {
    case "bool": {
      const parsed = parseBool(trimmed);
      if (parsed === undefined) {
        throw new Error(
          `Invalid boolean for "${def.key}": expected one of true/false/1/0/yes/no/on/off`
        );
      }
      return parsed ? "true" : "false";
    }
    case "int": {
      const parsed = Number(trimmed);
      if (!Number.isFinite(parsed) || !Number.isInteger(parsed)) {
        throw new Error(`Invalid integer for "${def.key}"`);
      }
      assertBounds(def, parsed);
      return String(parsed);
    }
    case "float": {
      const parsed = Number(trimmed);
      if (!Number.isFinite(parsed)) {
        throw new Error(`Invalid number for "${def.key}"`);
      }
      assertBounds(def, parsed);
      return String(parsed);
    }
    case "string": {
      if (def.allowed) {
        const lowered = trimmed.toLowerCase();
        const match = def.allowed.find((a) => a.toLowerCase() === lowered);
        if (!match) {
          throw new Error(
            `Invalid value for "${def.key}": expected one of ${def.allowed.join(", ")}`
          );
        }
        return match;
      }
      if (!trimmed) throw new Error(`Empty value for "${def.key}"`);
      return trimmed;
    }
  }
}

function assertBounds(def: AppSettingDef, value: number): void {
  if (def.min !== undefined) {
    const violates = def.minExclusive ? value <= def.min : value < def.min;
    if (violates) {
      throw new Error(
        `Value for "${def.key}" must be ${def.minExclusive ? ">" : ">="} ${def.min}`
      );
    }
  }
  if (def.max !== undefined && value > def.max) {
    throw new Error(`Value for "${def.key}" must be <= ${def.max}`);
  }
}

/** Read a raw string: Infisical cache when in Infisical mode, else process.env live. */
export type SettingsSource = "infisical" | "env" | "default";

export interface AppSettingMeta {
  key: string;
  type: AppSettingType;
  description: string;
  defaultValue: string;
  /** The effective value an admin would see (non-secret knobs only). */
  value: string;
  source: SettingsSource;
}

export class AppSettingsService {
  private client: InfisicalSettings | null = null;
  private infisicalMode = false;
  private infisicalWritesBlocked = false;
  private initPromise: Promise<void> | null = null;
  private proxy: NodeJS.ProcessEnv | null = null;

  /**
   * Load settings at startup.  Safe to call multiple times (one flight).
   * Never throws for missing credentials or a failed Infisical load —
   * those degrade LOUDLY to env-fallback mode, because the deploy-time
   * env sync already carries Infisical values.
   */
  init(options?: {
    clientId?: string;
    clientSecret?: string;
    serviceToken?: string;
    environment?: string;
    refreshIntervalMs?: number;
    infisicalUrl?: string;
    fetchImpl?: typeof fetch;
  }): Promise<void> {
    if (!this.initPromise) {
      this.initPromise = this.doInit(options ?? {});
    }
    return this.initPromise;
  }

  private async doInit(options: {
    clientId?: string;
    clientSecret?: string;
    serviceToken?: string;
    environment?: string;
    refreshIntervalMs?: number;
    infisicalUrl?: string;
    fetchImpl?: typeof fetch;
  }): Promise<void> {
    const envCreds = resolveCredentials();
    const serviceToken = options.serviceToken ?? envCreds.serviceToken;
    const clientId = options.clientId ?? envCreds.clientId;
    const clientSecret = options.clientSecret ?? envCreds.clientSecret;
    const projectId = resolveInfisicalProjectId();
    if (!serviceToken && (!clientId || !clientSecret)) {
      console.warn(
        "[app-settings] No Infisical credentials " +
          "(INFISICAL_TOKEN service token, or the universal-auth pair " +
          "INFISICAL_CLIENT_ID/INFISICAL_CLIENT_SECRET or " +
          "INFISICAL_UM_CLIENT_ID/INFISICAL_UM_CLIENT_SECRET); " +
          "running in env-fallback mode. Tunable knobs read process.env. See INFISICAL.md."
      );
      return;
    }
    if (!projectId) {
      console.warn(
        "[app-settings] No Infisical project id " +
          "(INFISICAL_UM_PROJECT_ID, INFISICAL_PROJECT_ID, or INFISICAL_APP_PROJECT_ID); " +
          "running in env-fallback mode. See INFISICAL.md and the private operations inventory."
      );
      return;
    }
    const environment = options.environment ?? resolveInfisicalEnvironment();
    const refreshIntervalMs =
      options.refreshIntervalMs ??
      this.readRefreshIntervalMsFromEnv() ??
      DEFAULT_REFRESH_MS;
    // The shared library requires exactly one credential form.  In
    // service-token mode the token is passed on its own; the pinned
    // library type predates the `serviceToken` option, so the option is
    // carried on a widened config object (passing a variable, not an
    // object literal, keeps this compiling against the current pin, and
    // the pin bump in the swap runbook activates the mode at runtime).
    const clientConfig: Parameters<typeof createInfisicalSettings>[0] & {
      serviceToken?: string;
    } = {
      projectId,
      environment,
      refreshIntervalMs,
      infisicalUrl: options.infisicalUrl,
      fetchImpl: options.fetchImpl,
      onRefreshError: (error) => {
        // The client already logs loudly; this hook is the seam for
        // alerting without ever receiving secret values.
        console.error(`[app-settings] background refresh hook: ${error.message}`);
      },
      ...(serviceToken
        ? { serviceToken }
        : { clientId, clientSecret }),
    };
    let client: InfisicalSettings | null = null;
    try {
      client = createInfisicalSettings(clientConfig);
      await client.init();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(
        `[app-settings] Infisical load failed for usage-monitor project ` +
          `(environment "${environment}"): ${message}. Continuing in env-fallback mode; ` +
          `the deploy-time env sync already carries Infisical values. See INFISICAL.md.`
      );
      try {
        client?.stop();
      } catch {
        // best effort
      }
      return;
    }
    this.client = client;
    this.infisicalMode = true;
    console.info(
      `[app-settings] Loaded settings from Infisical (usage-monitor project, ` +
        `environment "${environment}", refresh every ${refreshIntervalMs} ms, ` +
        `auth ${serviceToken ? "service-token" : "universal-auth"}).`
    );
  }

  /** True once init() has completed (in either mode). */
  get initialized(): boolean {
    return this.initPromise !== null;
  }

  /** True when reads come from the live Infisical cache. */
  get isInfisicalMode(): boolean {
    return this.infisicalMode;
  }

  /**
   * Raw string read.  Infisical cache first when in Infisical mode, then
   * process.env (a knob that exists only in the deploy-time env — the
   * env-sync path INFISICAL.md documents, or a key never created in the
   * Infisical project — must not read as undefined while getWithSource and
   * the settingsEnv() proxy both see it).  Never hits the network.
   */
  get(key: string): string | undefined {
    if (this.infisicalMode && this.client) {
      const cached = this.client.get(key);
      if (cached != null && cached !== "") return cached;
    }
    const raw = process.env[key];
    return raw == null || raw === "" ? undefined : raw;
  }

  /** True when the key has a value (Infisical cache or env). Never hits the network. */
  has(key: string): boolean {
    return this.get(key) !== undefined;
  }

  /**
   * Snapshot of the declared non-secret knob values.  The Infisical load
   * caches EVERY secret for the project, so this must iterate APP_SETTING_KEYS
   * and read only those — returning the raw client cache here would expose
   * credentials to any caller of this method.
   */
  getAll(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const key of APP_SETTING_KEYS) {
      const value = this.get(key);
      if (value !== undefined) out[key] = value;
    }
    return out;
  }

  /**
   * Read a value, throwing a clear error (naming the key, pointing at
   * INFISICAL.md) if absent.  Never hits the network.
   */
  getRequired(key: string): string {
    const value = this.get(key);
    if (value === undefined) {
      const def = getAppSettingDef(key);
      throw new Error(
        `Missing required setting "${key}". Add it to the Infisical ` +
          `usage-monitor project (see INFISICAL.md)` +
          (def ? ` — compiled default is "${def.defaultValue}"` : "") +
          "."
      );
    }
    return value;
  }

  /** Raw read plus where it came from (for the admin surface). */
  getWithSource(key: string): { value: string | undefined; source: SettingsSource } {
    if (this.infisicalMode && this.client) {
      const value = this.client.get(key);
      // Same empty-string rule as get(): an empty Infisical value is treated
      // as absent so the env fallback applies, and the admin surface must
      // report the value that is actually in effect.
      if (value != null && value !== "") return { value, source: "infisical" };
    }
    const raw = process.env[key];
    if (raw != null && raw !== "") return { value: raw, source: "env" };
    return { value: undefined, source: "default" };
  }

  getBool(key: string, fallback: boolean): boolean {
    const parsed = parseBool(this.get(key));
    return parsed ?? fallback;
  }

  getInt(
    key: string,
    fallback: number,
    bounds?: { min?: number; max?: number; minExclusive?: boolean }
  ): number {
    const raw = this.get(key);
    if (raw == null) return fallback;
    const parsed = Number(raw.trim());
    if (!Number.isFinite(parsed) || !Number.isInteger(parsed)) return fallback;
    if (bounds?.min !== undefined) {
      const violates = bounds.minExclusive ? parsed <= bounds.min : parsed < bounds.min;
      if (violates) return fallback;
    }
    if (bounds?.max !== undefined && parsed > bounds.max) return fallback;
    return parsed;
  }

  getFloat(
    key: string,
    fallback: number,
    bounds?: { min?: number; max?: number; minExclusive?: boolean }
  ): number {
    const raw = this.get(key);
    if (raw == null) return fallback;
    const parsed = Number(raw.trim());
    if (!Number.isFinite(parsed)) return fallback;
    if (bounds?.min !== undefined) {
      const violates = bounds.minExclusive ? parsed <= bounds.min : parsed < bounds.min;
      if (violates) return fallback;
    }
    if (bounds?.max !== undefined && parsed > bounds.max) return fallback;
    return parsed;
  }

  /**
   * Write-through save for admin changes.  Validates against the schema,
   * writes to Infisical FIRST (when in Infisical mode), then updates the
   * cache.  A failed Infisical write rejects and the cache is untouched.
   * In env-fallback mode it writes process.env (local-dev parity with the
   * pre-SOT settings PUT behavior).
   */
  async set(key: string, value: string): Promise<string> {
    const def = getAppSettingDef(key);
    if (!def) {
      throw new Error(`"${key}" is not a writable app setting (see INFISICAL.md)`);
    }
    const normalized = normalizeForWrite(def, value);
    if (this.infisicalWritesBlocked) throw new InfisicalWriteError(key, "connection unavailable or disabled; save rejected");
    // Write under the canonical def key (from the allowlisted def object),
    // never the raw caller-supplied string, so the property name written is
    // always one of the known setting keys.
    if (this.infisicalMode && this.client) {
      await this.client.set(def.key, normalized); // throws InfisicalWriteError on failure; cache untouched
    } else {
      process.env[def.key] = normalized;
    }
    return normalized;
  }

  /** On-demand refresh ("Reload settings" admin action, SIGHUP). */
  installInfisicalClient(candidate: InfisicalSettings): void {
    this.client?.stop();
    this.client = candidate;
    this.infisicalMode = true;
    this.infisicalWritesBlocked = false;
    this.initPromise = Promise.resolve();
  }

  disableInfisicalConnection(): void {
    this.client?.stop();
    this.client = null;
    this.infisicalMode = false;
    this.infisicalWritesBlocked = true;
    this.initPromise = Promise.resolve();
  }

  get areInfisicalWritesBlocked(): boolean { return this.infisicalWritesBlocked; }

  async refresh(): Promise<void> {
    if (this.infisicalMode && this.client) {
      await this.client.refresh();
    }
  }

  /** Admin-observable snapshot of every knob (values are non-secret). */
  getAllMeta(): AppSettingMeta[] {
    return APP_SETTING_DEFS.map((def) => {
      const { value, source } = this.getWithSource(def.key);
      return {
        key: def.key,
        type: def.type,
        description: def.description,
        defaultValue: def.defaultValue,
        value: value ?? def.defaultValue,
        source: value === undefined ? "default" : source,
      };
    });
  }

  /**
   * process.env overlay for legacy default-parameter seams: knob keys resolve
   * through this service; every other key passes through to process.env.
   * Only named property reads are intercepted (no enumeration traps), which
   * matches how the call sites use it.
   */
  settingsEnv(): NodeJS.ProcessEnv {
    if (!this.proxy) {
      const self = this;
      this.proxy = new Proxy(process.env, {
        get(target, prop, receiver) {
          if (typeof prop === "string" && APP_SETTING_KEYS.has(prop)) {
            return self.get(prop) ?? Reflect.get(target, prop, receiver);
          }
          return Reflect.get(target, prop, receiver);
        },
      });
    }
    return this.proxy;
  }

  /** Stop the background refresh timer (shutdown / tests). */
  stop(): void {
    this.client?.stop();
  }

  /** Test-only: reset to a pristine uninitialized service. */
  _resetForTests(): void {
    this.stop();
    this.client = null;
    this.infisicalMode = false;
    this.infisicalWritesBlocked = false;
    this.initPromise = null;
    this.proxy = null;
  }

  private readRefreshIntervalMsFromEnv(): number | undefined {
    const raw = process.env.INFISICAL_SETTINGS_REFRESH_MS;
    if (raw == null || raw.trim() === "") return undefined;
    const parsed = Number(raw.trim());
    if (!Number.isFinite(parsed) || !Number.isInteger(parsed)) return undefined;
    if (parsed < 60_000 || parsed > 3_600_000) return undefined;
    return parsed;
  }
}

/** Process-wide singleton.  Call `await appSettings.init()` once at startup. */
export const appSettings = new AppSettingsService();
