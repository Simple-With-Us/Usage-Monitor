# The collector installer's drift baseline could not express an additive patch

**Date:** 2026-12-03 **Seat:** ZC **Session:** `sess_6ab61beb-b36e-4e27-b44f-5bf2948f67d3`
**Files:** `scripts/check-collector-install.mjs`, `scripts/check-collector-install.node-test.mjs`,
`scripts/install-collectors.sh`, `package.json`, `.github/workflows/ci.yml`,
`docs/runbooks/mac-collectors-install.md`
**Rows:** UM-1688

## Symptom

The server's installed collector copy was stuck for three weeks, and the freeze was silent.
`fleet-host-autodeploy.service` logged

```
2026-11-29T12:36:49Z MEMBER collectors VERDICT BLOCKED installer refused or failed: [collector-install-preflight] Preserving independently modified installed collector: lib/run-session-token-collector.mjs
```

every fifteen minutes, 281 consecutive verdicts, from 2026-11-29T12:36:49Z until
2026-12-02T09:33:05Z.  The verdict contract silences a persistent identical blocker, so
after the first line nothing was printed to the journal and nothing alerted.

The cost was not the install.  It was that the five cron collectors feeding this host's
telemetry kept running the frozen copy, so every collector change merged after 2026-11-12
never reached them.

## Why

The drift check modelled the installed set as exactly one commit's tree.  It reads the `sha=`
line of the installed `VERSION` file, loads that commit's tree as the baseline, and compares
every installed file against the baseline's blob for the same path.

On 2026-11-07 (UM-1661, seat ZC, owner-directed) five files were patched additively on top
of the `ca19ad6a` install, and the install directory's own `ADDENDUM-um1661.txt` records
exactly which ones.  The `VERSION` file was never re-baselined, so those five files differ
from the baseline's blobs and the check reads them as independently modified files.  The
refusal is permanent: the installer never reaches the point of writing a new `VERSION`, so
the stale baseline survives and every later run refuses the same way.

The baseline could express "the installed set is commit C" and "the installed set is commit
D".  It could not express "the installed set is C plus an owner-directed additive patch
from D".

## The fix

The acceptable installed states of one path are now the tracked versions of that path in the
source HEAD's ancestry, not the single baseline tree.  A file whose bytes and mode match one
of those is an installed state, so the install proceeds and the installer rewrites `VERSION`:
the additive patch is absorbed and the host re-baselines itself.  Bytes that match no tracked
version are still an independent modification, and that is still refused and preserved.

This encodes the property the host repair was verified against, that every installed file's
blob and mode pair appears in upstream history, so it is a baseline that can express an
additive patch rather than a weaker check.

The history of every path that needs it is resolved in ONE Git pass, over the paths that
actually drifted, with each path passed as a literal pathspec so a file whose name looks like
a glob matches only itself.  The check against the real frozen tree takes half a second;
resolving the same history one commit at a time spawned twenty-two processes for one path,
and a host with many drifted files would have paid that per file until the per-call timeout
turned a slow walk into the same permanent refusal this change exists to remove.

Two smaller changes to the same installer, because they can produce the same permanent freeze:

- the source is syntax-checked BEFORE anything is copied, and the dependency is installed
  before the copy rather than after it, so a source that does not parse never reaches the
  install directory and a failed dependency install leaves no scripts tree behind at all.  A
  broken collector was previously copied in and left running, and a first install that failed
  left an install directory with a scripts tree and no `VERSION`, which the next preflight
  could not verify;
- the version is written to a temporary file and renamed into place, so an interrupted write
  cannot leave a partial `VERSION` that no later run can verify.

## Verification

Both checks were run against the real frozen tree the host repair moved aside, not a fixture:
the tree still carries its original `VERSION` and its addendum.

```
$ node scripts/check-collector-install.mjs <source> <frozen> # before
[collector-install-preflight] Preserving independently modified installed collector: kimi-usage-collector.mjs
$ node scripts/check-collector-install.mjs <source> <frozen> # after
e6ddfcb6b02b618c576b1474e09646fe3bdb3c15 ^4.6.6 0
```

The protection is unchanged on the same tree: a copy with one file's bytes edited to anything
upstream never produced is still refused, with the production error and no writes.

```
[collector-install-preflight] Preserving independently modified installed collector: lib/run-session-token-collector.mjs
```

`scripts/check-collector-install.node-test.mjs` passes 84 assertions, including the additive
patch, the independently modified copy of the same patch, a file added and retired after the
baseline, a file upstream never tracked, and a source that does not parse reaching the install
directory.

## The second freeze, and the two lists that drifted apart

The first freeze was fixed above.  A second one arrived on its own, from a change
elsewhere: a commit that added the Mac transcript sync to the collectors also added
`scripts/sync-mac-claude-transcripts.sh` to the files the installer copies, and the drift
check's managed set had never heard of that name.  So the install wrote the file, and the
next preflight refused the directory it had just written:

```
[collector-install-preflight] Preserving unrecognized installed collector path: sync-mac-claude-transcripts.sh
```

It has blocked every fifteen minutes since 2026-12-02T19:33:05Z with the same silence as
the first one.  The check was right to refuse a file it did not know: the two lists that say
what is managed, the installer's include patterns and the check's managed set, had drifted
apart, and nothing checked that they agree.

The managed set now names every file the installer copies, and a new test checks the two
lists against each other over this repository's own scripts tree, so the next file added to
one of them fails the build instead of freezing a host.  The test has teeth: with the managed
set as it was, the sync-mac file is the one that fails it.

## The gate that was missing

`scripts/check-collector-install.node-test.mjs` was in neither `npm run verify` nor CI, so the
assertions protecting the installed copy ran nowhere and a regression in the drift check would
have merged green.  It is now `npm run test:collector-install`, in the verify chain and in
CI, next to the other collector gates.
