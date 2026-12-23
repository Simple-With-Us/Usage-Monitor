// Trust-boundary parser for Claude Code OAuth credential JSON injected via env
// or read from the legacy ~/.claude/.credentials.json file.  Never log raw JSON
// or token values.

import { z } from "zod";

const ClaudeAiOauthSchema = z
  .object({
    accessToken: z.string().optional(),
    access_token: z.string().optional(),
    expiresAt: z.union([z.number(), z.string()]).optional(),
    expires_at: z.union([z.number(), z.string()]).optional(),
    refreshToken: z.string().optional(),
    refresh_token: z.string().optional(),
    subscriptionType: z.string().optional(),
    subscription_type: z.string().optional(),
  })
  .strip();

const ClaudeCodeCredentialsSchema = z
  .object({
    claudeAiOauth: ClaudeAiOauthSchema.optional(),
    // Flat shape (UM-1705): some credential stores carry the OAuth fields at
    // the top level with no claudeAiOauth wrapper.  Carry the same fields
    // here so a flat record survives the parse instead of being stripped
    // into an empty object whose token silently disappears.
    accessToken: z.string().optional(),
    access_token: z.string().optional(),
    refreshToken: z.string().optional(),
    refresh_token: z.string().optional(),
    expiresAt: z.union([z.number(), z.string()]).optional(),
    expires_at: z.union([z.number(), z.string()]).optional(),
    subscriptionType: z.string().optional(),
    subscription_type: z.string().optional(),
  })
  .strip();

/**
 * Parse and validate Claude Code credential JSON from env or a file read.
 * Returns the stripped credential object, or null when JSON or schema is invalid.
 * Logs only a generic schema failure — never the payload or tokens.
 */
export function parseClaudeCodeCredentialsJson(raw, { logImpl } = {}) {
  const text = String(raw ?? "").trim();
  if (!text) return null;
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    if (logImpl) {
      logImpl("claude: OAuth credential JSON is not valid JSON");
    }
    return null;
  }
  const result = ClaudeCodeCredentialsSchema.safeParse(parsed);
  if (!result.success) {
    if (logImpl) {
      logImpl("claude: OAuth credential JSON failed schema validation");
    }
    return null;
  }
  return result.data;
}

const CredentialKeyShapeSchema = z
  .object({
    claudeAiOauth: z.object({}).passthrough().optional(),
  })
  .passthrough();

/**
 * Key names (never values) present in a raw credential record, validated
 * at the same trust boundary as parseClaudeCodeCredentialsJson.  The
 * stripping parser above removes unrecognized keys, so when a record
 * arrives in a shape the parser does not know, its result alone cannot
 * show what the record actually carried; this returns the raw record's
 * key names so a shape change is diagnosable without logging values.
 * Returns null when the JSON or the record shape is invalid.
 */
export function claudeCredentialKeyNames(raw) {
  const text = String(raw ?? "").trim();
  if (!text) return null;
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  const result = CredentialKeyShapeSchema.safeParse(parsed);
  if (!result.success) return null;
  return {
    root: Object.keys(result.data).sort(),
    oauth: Object.keys(result.data.claudeAiOauth ?? {}).sort(),
  };
}
