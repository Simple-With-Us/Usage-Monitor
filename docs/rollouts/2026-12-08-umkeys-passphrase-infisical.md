# 2026-12-08 — UMKeys Passphrase Moves to Infisical (UM-1136)

## What Changed

`scripts/local-keys-bundle.mjs` no longer takes `--passphrase-file`.  The bundle passphrase now comes from the `UMKEYS_PASSPHRASE` environment variable, injected by Infisical through the existing `scripts/infisical-run.mjs` wrapper.  A missing or empty value fails closed with a named error, and no partial bundle is written.

Usage:

```
node scripts/infisical-run.mjs -- node scripts/local-keys-bundle.mjs build --out <path.umkeys>
node scripts/infisical-run.mjs -- node scripts/local-keys-bundle.mjs verify <path.umkeys>
```

## Why

The old step asked the owner to create `~/.secrets/umkeys-pass` (chmod 600) before a real AirDrop key bundle.  The owner retired secrets files on Dec 8, 2026: Infisical is the sole source of truth.  The passphrase is now one more secret in the store this script already trusts for the provider keys themselves.

## Infisical Entry

- Project: `usage-monitor`
- Environment: `prod`
- Secret path: `/`
- Key name: `UMKEYS_PASSPHRASE`
- Value: the bundle passphrase, entered once by the owner in Infisical.  The iOS Import Keys screen asks for the same passphrase typed by hand; no file is read on either side.

## Verification

The bundle script was smoke-tested outside the repo harness: build and verify round-tripped with `UMKEYS_PASSPHRASE` set in the environment, and build failed closed with the named error when it was absent.  The Vitest suite in `src/lib/__tests__/local-keys-bundle.test.ts` now supplies the passphrase through the environment in every case, including the wrong-passphrase, pinned-vector, and missing-passphrase cases.
