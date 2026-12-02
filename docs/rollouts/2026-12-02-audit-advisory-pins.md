# Pin the three transitive dependencies that carry live high and critical advisories

**Date:** 2026-12-02 **Seat:** MM **Session:** `mvs_a255082786034a6ebcb6fbcb898ae99f`
**Files:** `package.json`, `package-lock.json`
**Rows:** UM-1686 (the PR whose CI surfaced it)

## What happened

The `verify` job on the UM-1686 branch failed at its audit step, and the reason
had nothing to do with that branch.  `npm audit` reports 7 high and 1 critical
advisory in this tree, all of them in build- and test-time tooling:

- `ws` under `miniflare`, which is under `wrangler` and under `@sentry/cloudflare`
(GHSA-37g9-w4hg-h9qr, memory exhaustion through unbounded automatic pong
responses)
- `minimatch` in three advisories (GHSA-cf2h-pxjq-68xw, GHSA-c859-jr93-m5j4,
GHSA-hqmv-qgp3-jx75)
- `cross-spawn` (GHSA-ghv9-86vm-4v8m, command injection on Windows when spawning batch
files)

The repo's gate is `npm run test:audit-ci`, which runs `audit-ci` at high
severity with an empty allowlist.  That allowlist is empty on purpose, and the
comment in `audit-ci.jsonc` records why: every id it held was a withdrawn
advisory, and a retained withdrawn id would suppress a republished advisory of
the same id, which is the failure the braces entry cites.  The comment also
records the condition it was written under: "npm audit reports 0 high advisories
at this tree".

That condition no longer holds.  Three advisories have landed since, so the gate
is red for every PR in the repo, not for one branch.

## The fix

Three override pins, all of them inside the major version that was already
resolved:

- `minimatch` moves from `^11.0.0` to `^11.0.8`, which takes the resolved tree from
11.0.3 to 11.0.10 and clears all three of its advisories
- a new `ws` pin of `^8.23.0` takes the resolved tree from 8.21.0 to 8.23.1 and
clears the advisory, and with it the `wrangler`, `miniflare`,
`@cloudflare/vitest-plugin` and `@sentry/cloudflare` chains that reach `ws`
through `miniflare`
- a new `cross-spawn` pin of `^7.1.2` takes the resolved tree from 7.0.6 to 7.1.2

The `overrides` block is where this repo already pins transitive packages for
exactly this reason: it carries `minimatch`, `braces`, `brace-expansion`,
`postcss`, `undici`, `js-yaml`, `deepmerge-ts`, `source-map-js`, `sharp` and
`effect`, and the `braces` and `picomatch` precedents of 2026-10-05 and
2026-11-18 were resolved the same way.  This is that mechanism again, not a new
one.

No shipped runtime dependency moved: `wrangler`, `miniflare`, `@sentry/nextjs`
and `@cloudflare/vitest-plugin` keep the versions they had, and the only three
packages that move are the three that carry the advisories.

## Verification

- `npm run test:audit-ci` passes in the lane: "Passed npm security audit".
- `npm audit --json` reports 0 high, 0 critical and 0 total advisories.
- The lockfile moves four entries: `ws` 8.21.0 to 8.23.1, `minimatch` 11.0.3 to
11.0.10, `cross-spawn` 7.0.6 to 7.1.2, and `@isaacs/nonrecursive-glob-match`
1.0.3 to 1.1.0, which `minimatch`'s own range pulls in.
- `npm ci --dry-run` accepts the new lockfile against the new `package.json`, so CI
installs the same tree this change was measured on.

## Follow-up

The `audit-ci.jsonc` comment still says "npm audit reports 0 high advisories at
this tree", which is true again after this change, but the sentence will go
stale the next time an advisory lands.  The honest replacement is a note that
the gate is expected to go red on a fresh advisory and that the fix is a pin in
the `overrides` block, not an allowlist entry.
