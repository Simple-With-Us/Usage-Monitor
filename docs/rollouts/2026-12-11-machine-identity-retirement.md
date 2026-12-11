# 2026-12-11 — every machine-identity path retires in favour of a scoped service token

## Context & Objective

UM-1701: 27 paths in this repository asked Infisical for a credential the way a person logs in, not the way a service should.  
The owner ruling on Dec 11 2026: nothing recurring may use the Infisical CLI session, the macOS Keychain, or a machine identity.  
Every recurring job uses a scoped, read-only service token, delivered as a file and read over HTTPS.

Two reasons, both measured rather than assumed:

- Infisical Cloud refuses every machine identity on the service-token routes with a 403, before any permission check.  
  An identity that cannot mint the tokens its own agents need does not earn its place, and the owner ruled that it goes.
- The login Keychain cannot be read by a launchd job.  
  The read fails with `errSecInteractionNotAllowed` (exit 36), so a recurring job that depended on it fell through to attempting a sign-in, which then failed on a machine with no GUI session.  
  On the Mac that is how `com.jay.fleet-tools-doctor` began failing with `keychain-timeout` once the identity was deleted.

The production app is unaffected by the deletion:  
it already reads scoped service tokens, so no running path depended on the identity that was removed.

## Changes Made

Scripts, eight files.  No universal-auth login survives in any of them.

- `scripts/infisical-run.mjs` — requires a scoped read token; the universal-auth login is gone.
- `scripts/lib/infisical-app-auth-env.mjs` — returns only `projectId`, `secretPath`, `token` and `serviceToken`.
- `scripts/start-with-infisical.sh` — token-only bootstrap.
- `scripts/cf-token-map.sh` — token-only.
- `scripts/cursor-cloud-start.sh` — token-only; the Python fallback reads `/api/v3/secrets/raw?workspaceId=` with a bearer header instead of logging in.
- `scripts/ops/r2-weekly-archive.mjs` — `infisicalBootstrapPresent` means a token only.
- `scripts/ops/um-r2-archive-host.sh` — the host check now requires `INFISICAL_UM_READ_TOKEN` or `INFISICAL_TOKEN` together with `INFISICAL_UM_PROJECT_ID`, and still rejects `INFISICAL_AUTOMATION_TOKEN`.
- `.github/workflows/ios-appstore-gm.yml` — mirrors `ios-ship.yml`: `INFISICAL_UM_ASC_READ_TOKEN` for the Fleet-OPS `/asc` project (`8dae6d03-8f12-48b2-adf3-e5c1b881c8c5`) and `INFISICAL_UM_DIST_READ_TOKEN` for this app's own project at `/`.  
  The two read from separate sources on purpose; they are not collapsed into one.

Application code, eight files.

- `src/lib/infisical-auth.ts` — the universal-auth branch is gone; a machine-identity connection fails closed rather than silently falling back.
- `src/lib/infisical-provider-sync.ts`, `src/lib/platform-status/probes/secrets.ts`, `src/lib/app-settings.ts`, `src/lib/infisical-connections.ts`, `src/lib/infisical-settings-client.ts`, `src/app/api/settings/infisical/route.ts` — the same rule, applied to each reader.
- `src/components/InfisicalSettingsPanel.tsx` — the Machine Identity option is gone from the editor, and a connection that still points at a retired machine identity shows an alert instead of a form that cannot work.

Tests, eight files: the six vitest suites and the two script suites that pin the archive and the Cloudflare token paths.

## The gate

`scripts/check-infisical-machine-identity.py` (from AI-Fleet-Coordinator PR #2986) scans a repository for machine-identity paths and reports `ok (1 repo(s), service tokens only)` when it finds none.  
It is the check that keeps a path from coming back.

## Verification State

```
npx tsc --noEmit
# 0 errors
npx vitest run <the six affected suites>
# 175 passed / 0 failed
bash scripts/test-um-r2-archive-host.sh
# all tests passed
bash scripts/test-cf-token-map.sh
# ok
node scripts/test-r2-weekly-archive.mjs
# 56 passed / 0 failed
python3 scripts/check-infisical-machine-identity.py .
# ok (1 repo(s), service tokens only)
```

The e2e spec no longer drives the retired Authentication combobox, and the settings page's visual baseline was regenerated on the ubuntu-latest runner by the "Regenerate visual baselines" workflow, never on a dev machine.  
The only change in that regeneration was `settings-chromium-linux.png`, and the page grew by 27 pixels: the removed Client ID and Client Secret fields are gone and the retired-identity alert is in.

## Next Steps & Blockers

The Mac's own recurring jobs are not in this repository.  
The fleet-tools doctor and the code-mirror mover read their credential through the managed runtime in AI-Fleet-Coordinator, and that conversion is tracked there.  
The provider credentials that exist in no Infisical scope cannot be created from this seat and are tracked as UM-1699.
