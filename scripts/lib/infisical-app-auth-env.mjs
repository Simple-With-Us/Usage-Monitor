/** Canonical explicit Usage Monitor bootstrap coordinates.  No fleet fallback.
 *
 * Service tokens only.  A machine identity (a client id plus a client secret)
 * is retired fleet-wide by the owner ruling of 2026-12-11, so this helper
 * resolves a scoped read-only token and the coordinates of the folder it may
 * read.  It never resolves, returns or asks for a machine identity.
 *
 * @param {Record<string, string | undefined>} env
 */
export function resolveUmInfisicalEnv(env) {
  const clean = (name) => env[name]?.trim() || undefined;
  const token = clean("INFISICAL_UM_READ_TOKEN") || clean("INFISICAL_TOKEN");
  return {
    projectId: clean("INFISICAL_UM_PROJECT_ID") || clean("INFISICAL_PROJECT_ID") || clean("INFISICAL_APP_PROJECT_ID"),
    secretPath: clean("INFISICAL_UM_SECRET_PATH") || clean("INFISICAL_PATH") || "/",
    token,
    serviceToken: token?.startsWith("st.") ? token : undefined,
  };
}
