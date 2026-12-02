# The collector installer's drift baseline could not express an additive patch

**Date:** 2026-12-02 **Seat:** ZC **Session:** `sess_6ab61beb-b36e-4e27-b44f-5bf2948f67d3`
**Files:** `scripts/check-collector-install.mjs`, `scripts/check-collector-install.node-test.mjs`,
`scripts/install-collectors.sh`, `package.json`, `.github/workflows/ci.yml`
**Rows:** UM-1688

## Symptom

The server's installed collector copy was frozen.  `fleet-host-autodeploy.service` logged

```
2026-11-29T12:36:49Z MEMBER collectors VERDICT BLOCKED installer refused or failed: [collector-install-preflight] Preserving independently modified installed collector: lib/run-session-token-collector.mjs
```

every fifteen minutes, 281 times, until 2026-12-02T09:33:05Z.    The verdict contract
silences a persistent identical blocker, so after the first line nothing was printed and
nothing alerted.

The cost was not the install.    It was that the five cron collectors feeding this host's
telemetry kept running the frozen copy, so every collector change merged after 2026-11-12
never reached them.

## Why

The installed set was modelled as exactly one commit's tree.    `scripts/check-collector-install.mjs`
reads the `sha=` line of the installed `VERSION` file, loads that commit's tree as the
baseline, and for every installed file compares the bytes against the baseline's blob for
the same path.

On 2026-11-07 (UM-1661, seat ZC, owner-directed) five files were patched additively on top
of the `ca19ad6a` install, and the install directory's own `ADDENDUM-um1661.txt` records
exactly which ones.    The `VERSION` file was never re-baselined, so those five files differ
from the baseline's blobs and the check reads them as independently modified files.    The
refusal is permanent: the installer never reaches the point of writing a new `VERSION`, so
the stale baseline survives and every later run refuses the same way.

The baseline could express "the installed set is commit C" and "the installed set is commit
D".    It could not express "the installed set is C plus an owner-directed additive patch
from D".

## The fix

The acceptable installed states of one path are now the tracked versions of that path in the
source HEAD's ancestry, not the single baseline tree.    A file whose bytes and mode match
one of those is an installed state, so the install proceeds and the installer rewrites
`VERSION`: the additive patch is absorbed and the host re-baselines itself.    Bytes that
match no tracked version are still an independent modification, and that is still refused
and preserved.

The property this encodes is the one the host repair was verified against: every installed
file's blob and mode pair appears in upstream history.

Two smaller changes to the same installer, because they can produce the same permanent
freeze:

- the version is recorded only after the installed tree passes its syntax checks, so a tree
  that does not parse fails the install loudly instead of being recorded as installed and
  left running;
- the version is written to a temporary file and renamed into place, so an interrupted write
  cannot leave a partial `VERSION` that no later run can verify.

## Verification

Both checks were run against the real frozen tree, not a fixture.    The tree is the one
the host repair moved aside, still carrying its original `VERSION` and its addendum:

```
$ node scripts/check-collector-install.mjs <source> <frozen> # before this change
[collector-install-preflight] Preserving independently modified installed collector: kimi-usage-collector.mjs
$ node scripts/check-collector-install.mjs <source> <frozen> # after this change
423dc9b35c2121559bbf29d70ee3d4e4f73505de ^4.6.6 0
```

The protection is unchanged on the same tree: a copy with one file's bytes edited to
anything upstream never produced is still refused, with the production error and no writes.

```
[collector-install-preflight] Preserving independently modified installed collector: lib/run-session-token-collector.mjs
```

`scripts/check-collector-install.node-test.mjs` passes 84 assertions, including the additive
patch, the independently modified copy of the same patch, a file added and retired after the
baseline, a file upstream never tracked, and a tree that does not parse.

## The gate that was missing

`scripts/check-collector-install.node-test.mjs` was in neither `npm run verify` nor CI, so
the assertions protecting the installed copy ran nowhere and a regression in the drift check
would have merged green.    It is now `npm run test:collector-install`, in the verify chain
and in CI, next to the other collector gates.
