import "server-only";
import { z } from "zod";
import { decryptJson, encryptJson } from "./crypto";
import { prisma } from "./prisma";
import { createHash } from "node:crypto";
import { resolveUmInfisicalEnv } from "../../scripts/lib/infisical-app-auth-env.mjs";
import { InfisicalAuthError, INFISICAL_RETIRED_MODE, isRetiredInfisicalConnection } from "./infisical-auth";

export const InfisicalSourceSchema = z.enum(["st", "ct", "shared", "um", "st-primary"]);
export type InfisicalSource = z.infer<typeof InfisicalSourceSchema>;
const pathSchema = z.string().max(256).regex(/^\/(?:[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*)?$/)
  .refine((path) => !path.split("/").some((part) => part === "." || part === ".."));
const pathsSchema = z.array(pathSchema).max(20).refine((paths) => new Set(paths).size === paths.length);
const secret = z.string().max(8192).optional();
const projectIdSchema = z.string().trim().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/);
const tokenSchema = z.object({
  id: z.string().regex(/^[a-z0-9-]{1,40}$/),
  paths: pathsSchema.min(1),
  permissions: z.array(z.enum(["read", "write"])).min(1).max(2)
    .refine((values) => new Set(values).size === values.length),
  token: secret,
}).strict();
/** The only supported mode.  A scoped service token is the sole credential. */
export const InfisicalConnectionSchema = z.object({
  source: InfisicalSourceSchema,
  projectId: projectIdSchema,
  mode: z.literal("service-tokens"),
  secretPath: pathSchema,
  readPaths: pathsSchema.min(1),
  writePaths: pathsSchema,
  tokens: z.array(tokenSchema).min(1).max(2),
}).strict().superRefine((value, ctx) => {
  if (!value.readPaths.includes(value.secretPath)) ctx.addIssue({ code: "custom", message: "Primary folder must be readable" });
  if (new Set(value.tokens.map((token) => token.id)).size !== value.tokens.length) ctx.addIssue({ code: "custom", message: "Duplicate token id" });
  for (const permission of ["read", "write"] as const) {
    const routes = value.tokens.filter((token) => token.permissions.includes(permission)).flatMap((token) => token.paths);
    const expected = permission === "read" ? value.readPaths : value.writePaths;
    if (new Set(routes).size !== routes.length || JSON.stringify([...routes].sort()) !== JSON.stringify([...expected].sort())) {
      ctx.addIssue({ code: "custom", message: "Token routes must match declared folders without overlap" });
    }
  }
});
export type InfisicalConnection = z.infer<typeof InfisicalConnectionSchema>;
/**
 * What a stored row may still look like.  Owner settings written before the
 * machine-identity retirement can carry the retired mode or a credential
 * pair; the reader accepts that shape so it can fail closed with a clear
 * error instead of crashing on read.
 */
const StoredInfisicalConnectionSchema = z.object({
  source: InfisicalSourceSchema,
  projectId: projectIdSchema,
  mode: z.enum(["service-tokens", INFISICAL_RETIRED_MODE]),
  secretPath: pathSchema,
  readPaths: pathsSchema.min(1),
  writePaths: pathsSchema,
  clientId: secret,
  clientSecret: secret,
  tokens: z.array(tokenSchema).max(2),
}).passthrough();
const key = (source: InfisicalSource) => `infisical.connection.v1.${source}`;
const knownStoredSources = new Set<InfisicalSource>();
const disabledSources = new Set<InfisicalSource>();
const retiredSources = new Set<InfisicalSource>();
export const hasStoredInfisicalConnections = () => knownStoredSources.size > 0;
export const isInfisicalConnectionDisabled = (source: InfisicalSource) => disabledSources.has(source);
/** True when the stored connection still uses the retired mode. */
export const isInfisicalConnectionRetired = (source: InfisicalSource) => retiredSources.has(source);

export interface InfisicalConnectionSnapshot {
  connection: InfisicalConnection | null;
  revision: string | null;
  unreadable: boolean;
  /** The stored row still uses the retired mode; it is refused, not used. */
  retired: boolean;
}
const revision = (row: { key: string; value: string | null } | null) => row ? createHash("sha256").update(JSON.stringify([row.key, row.value])).digest("hex") : null;
export async function loadInfisicalConnectionSnapshot(source: InfisicalSource): Promise<InfisicalConnectionSnapshot> {
  const row = await prisma.appSetting.findUnique({ where: { key: key(source) } });
  const rowRevision = revision(row);
  if (!row) { knownStoredSources.delete(source); disabledSources.delete(source); retiredSources.delete(source); return { connection: null, revision: rowRevision, unreadable: false, retired: false }; }
  knownStoredSources.add(source);
  try {
    if (!row.value) throw new Error();
    const stored = decryptJson(row.value);
    if (stored.disabled === true && stored.source === source) { disabledSources.add(source); knownStoredSources.delete(source); retiredSources.delete(source); return { connection: null, revision: rowRevision, unreadable: false, retired: false }; }
    disabledSources.delete(source);
    const parsed = StoredInfisicalConnectionSchema.safeParse(stored);
    if (!parsed.success) throw new Error();
    if (parsed.data.source !== source) throw new Error();
    if (isRetiredInfisicalConnection(parsed.data)) {
      // Fail closed.  The row stays exactly as the owner left it; it is
      // never used as a credential and never silently replaced.
      retiredSources.add(source);
      return { connection: null, revision: rowRevision, unreadable: false, retired: true };
    }
    retiredSources.delete(source);
    const connection = InfisicalConnectionSchema.parse(parsed.data);
    return { connection, revision: rowRevision, unreadable: false, retired: false };
  } catch {
    disabledSources.delete(source);
    retiredSources.delete(source);
    return { connection: null, revision: rowRevision, unreadable: true, retired: false };
  }
}
export async function loadInfisicalConnection(source: InfisicalSource): Promise<InfisicalConnection | null> {
  const snapshot = await loadInfisicalConnectionSnapshot(source);
  if (snapshot.unreadable) throw new Error("infisical_connection_unreadable");
  if (snapshot.retired) throw new InfisicalAuthError("machine_identity_retired");
  return snapshot.connection;
}

export function connectionMetadata(connection: InfisicalConnection) {
  return {
    source: connection.source, projectId: connection.projectId, mode: connection.mode,
    secretPath: connection.secretPath, readPaths: connection.readPaths, writePaths: connection.writePaths,
    writePermissionsVerified: true,
    tokens: connection.tokens.map(({ id, paths, permissions, token }) => ({ id, paths, permissions, configured: Boolean(token) })),
  };
}

export function mergeConnectionCredentials(input: InfisicalConnection, previous: InfisicalConnection | null): InfisicalConnection {
  const same = previous?.source === input.source && previous.projectId === input.projectId && previous.mode === input.mode;
  const merged = { ...input, tokens: input.tokens.map((token) => ({ ...token })) };
  merged.tokens = input.tokens.map((entry) => {
    const old = same ? previous?.tokens.find((item) => item.id === entry.id && JSON.stringify([item.paths, item.permissions]) === JSON.stringify([entry.paths, entry.permissions])) : undefined;
    const token = entry.token?.trim() || old?.token;
    if (!token) throw new Error("infisical_credentials_required");
    return { ...entry, token };
  });
  return InfisicalConnectionSchema.parse(merged);
}

export async function saveInfisicalConnection(connection: InfisicalConnection, expectedRevision?: string | null) {
  const value = encryptJson(connection);
  await prisma.$transaction(async (transaction) => {
    if (expectedRevision !== undefined) {
      const row = await transaction.appSetting.findUnique({ where: { key: key(connection.source) } });
      if (revision(row) !== expectedRevision) throw new Error("concurrent_infisical_connection_edit");
    }
    const otherRows = await transaction.appSetting.findMany({ where: { key: { startsWith: "infisical.connection.v1." } } });
    const tokens = new Set(connection.tokens.map((token) => token.token).filter(Boolean));
    for (const source of InfisicalSourceSchema.options) {
      if (source === connection.source) continue;
      const row = otherRows.find((item) => item.key === key(source));
      // Validate credential inventory independently of routing, without losing the cap.
      if (connection.tokens.length === 0) continue;
      let payload: Record<string, unknown> | null;
      try {
        if (row && !row.value) throw new Error();
        payload = row ? decryptJson(row.value!) : infisicalConnectionEnvInput(source);
      }
      catch { throw new Error("infisical_project_token_inventory_unreadable"); }
      if (!payload || (payload.disabled === true && payload.source === source)) continue;
      const project = projectIdSchema.safeParse(payload.projectId);
      if (!project.success) throw new Error("infisical_project_token_inventory_unreadable");
      if (project.data !== connection.projectId) continue;
      const inventory = z.array(z.object({ token: secret })).max(2).safeParse(payload.tokens);
      if (!inventory.success) throw new Error("infisical_project_token_inventory_unreadable");
      for (const token of inventory.data) if (token.token) tokens.add(token.token);
    }
    if (tokens.size > 2) throw new Error("infisical_project_token_limit");
    await transaction.appSetting.upsert({ where: { key: key(connection.source) }, create: { key: key(connection.source), value }, update: { value } });
  });
  knownStoredSources.add(connection.source);
  disabledSources.delete(connection.source);
  retiredSources.delete(connection.source);
}
export async function deleteInfisicalConnection(source: InfisicalSource) {
  const value = encryptJson({ source, disabled: true });
  await prisma.appSetting.upsert({ where: { key: key(source) }, create: { key: key(source), value }, update: { value } });
  knownStoredSources.delete(source);
  disabledSources.add(source);
  retiredSources.delete(source);
}

/** Explicit project credentials only; the fleet Automation identity is never borrowed. */
function infisicalConnectionEnvInput(source: InfisicalSource, env: NodeJS.ProcessEnv = process.env): Record<string, unknown> | null {
  const um = resolveUmInfisicalEnv(env);
  const prefix = `INFISICAL_${source.toUpperCase().replaceAll("-", "_")}`;
  const projectId = source === "um" ? um.projectId : env[`${prefix}_PROJECT_ID`]?.trim() || (source === "st-primary" ? env.INFISICAL_ST_PROJECT_ID?.trim() : undefined);
  const secretPath = source === "st-primary" ? "/usage-monitor/st-primary/v1" : source === "um" ? um.secretPath : env[`${prefix}_SECRET_PATH`]?.trim() || "/";
  const readToken = source === "um" ? um.serviceToken : env[`${prefix}_READ_TOKEN`]?.trim();
  const writeToken = env[`${prefix}_WRITE_TOKEN`]?.trim();
  const splitPaths = (value: string | undefined) => value?.trim() ? value.split(",").map((path) => path.trim()).filter(Boolean) : [secretPath];
  const readPaths = splitPaths(env[`${prefix}_READ_PATHS`]);
  const writePaths = writeToken ? splitPaths(env[`${prefix}_WRITE_PATHS`]) : [];
  if (!readToken && !writeToken) return null;
  return { source, projectId, secretPath, readPaths,
    writePaths: readToken || writeToken ? writePaths : readPaths,
    mode: "service-tokens",
    tokens: [
      ...(readToken ? [{ id: "read", paths: readPaths, permissions: ["read"], token: readToken }] : []),
      ...(writeToken ? [{ id: "write", paths: writePaths, permissions: ["write"], token: writeToken }] : []),
    ],
  };
}

export function infisicalConnectionFromEnv(source: InfisicalSource, env: NodeJS.ProcessEnv = process.env): InfisicalConnection | null {
  const input = infisicalConnectionEnvInput(source, env);
  if (!input) return null;
  if (!input.projectId) throw new Error("infisical_project_required");
  return InfisicalConnectionSchema.parse(input);
}

export async function resolveInfisicalConnection(source: InfisicalSource) {
  const stored = await loadInfisicalConnection(source);
  return stored ?? (disabledSources.has(source) ? null : infisicalConnectionFromEnv(source));
}
