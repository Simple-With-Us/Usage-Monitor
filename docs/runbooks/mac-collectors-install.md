# Mac Collector Install (installed copy, not ~/Code)

Owner rule: `~/Code/<App>` is the human integration tree and a daemon resets it.
A LaunchAgent that executes `~/Code/Usage-Monitor/scripts/...` runs whatever
that tree happens to hold, and breaks when the tree moves.  The Mac collector
LaunchAgents therefore run from an installed copy:

```
~/apps/usage-monitor-collectors/        (override: UM_COLLECTORS_HOME)
  scripts/                              collector entry points + scripts/lib
  node_modules/zod                      only third-party import the collectors have
  VERSION                               git sha, install time, source checkout
```

## Install or refresh

From any Usage-Monitor lane or checkout that holds the code you want live:

```bash
scripts/install-collectors.sh            # copy files, smoke-check every entry point
scripts/install-collectors.sh --plists   # also repoint + reload the LaunchAgents
```

`--plists` touches only the `com.jays.*collector` LaunchAgents that still
reference a `Usage-Monitor/scripts/` path, plus the Antigravity CLI `statusLine`
hook in `~/.gemini/antigravity-cli/settings.json`.  The script refuses a
destination under `~/Code`.  Re-run it after merging collector changes; the
copy does not update itself.

Check what is live with `cat ~/apps/usage-monitor-collectors/VERSION`.

## Custody: what is a file in the installed tree?

When a file in the installed tree is in question — a leftover backup, a stray
helper, anything the installer did not obviously put there — do not answer
from the records of whoever installed it.  Run the deterministic custody
checker; any agent can run it and every run over the same inputs gives the
same verdicts:

```bash
node scripts/check-collector-custody.mjs            # defaults: the installed
                                                    # tree + this checkout
node scripts/check-collector-custody.mjs --tree <dir> --repo <checkout> --ref <ref>
```

It enumerates the tree at runtime (no file list; `node_modules/` is the
installer's own npm output and is excluded), computes each file's git blob
id, and looks that content up in the repo — the ref's current tree, the ref's
reachable history, or nowhere — then scans the LaunchAgent plists and the
tree's own files for live references to the file's name.  One verdict line
per file:

- `CURRENT` — the content is the ref's current blob for its path.
- `STALE-BACKUP` — the content matches an older commit (the line names it)
  and nothing live references the file.
- `REFERENCED` — the content is stale, but a LaunchAgent or an installed
  script still names it; a live reference overrides the stale verdict.
- `UNTRACKED-REFERENCED` / `UNTRACKED-UNREFERENCED` — no repo history for
  this content, with or without a live reference.
- `UNKNOWN` — custody could not be determined (symlink, unreadable, not a
  regular file).  Never a pass: the checker exits 1 when any file is
  UNKNOWN, and 2 when the check itself cannot run.

The checker is provenance only: it says what a file is, not whether a
collector is producing fresh records.

Before copying, the installer checks that incoming managed scripts and the root
package manifest match their tracked Git commit.  The manifest must specify an
explicit stable major-4 npm Zod version or caret/tilde range; that verified value
is passed to dependency installation.  Existing scripts may be replaced or removed only when they
already match the incoming version, or their bytes and executable flag match a
version of that same path that the source checkout's verified local history has
produced.  That set is every tracked version of the path in the source HEAD's
ancestry, not only the commit the prior `VERSION` names, so a known upstream
version left in place by an owner-directed additive patch is an installed state
and the install proceeds; bytes that match no tracked version of the path are an
independent modification and are preserved.  Unknown helpers, changed entries,
symlinks, unsupported paths, or unavailable baseline history stop the install
before copying, dependency installation, or receipt changes.  Fresh installations require a verified Git source checkout;
`VERSION` records its full checked source SHA.  A failed preflight does not
authorize deleting files, fabricating a baseline, or copying unreviewed installed
code into a canonical release.

The `VERSION` output is checked for safe regular-file custody even when script
comparison needs no baseline; an absent receipt remains valid in that case.  Before
a needed dependency installation, the destination must have no existing
lockfile, shrinkwrap, local npm configuration, or occupied dependency directory,
and its package manifest must be absent or the installer's exact minimal
manifest.  Symlinks, hardlinks, and independently managed package contents are
preserved by refusing the write.  Existing Zod is left unchanged when dependency
installation is skipped; this check does not attest its dependency identity.

This is a read-only preflight, not an atomic installation transaction.  Source
and installed trees must remain unchanged through copying and validation, with
all independent writers coordinated beforehand.  The flat-copy installer does
not provide interruption recovery; a later rollout needs a verified backup and
recovery plan as well as this drift check.

For scoped-token composition, start from approved `main` containing merged
[#1885](https://github.com/Simple-With-Us/Usage-Monitor/pull/1885), preserving its
idle outbox drains and tests.  Obtain each independent owner's exact old/new
entry and helper source, hashes, dependencies, and installed-versus-prepared
receipts.  Review and merge only the intended credential initialization into
that canonical source, preserving all later collector behavior; credentials and
custody-file contents stay outside the source artifact.  Commit approved helper
source and test the composed imports and idle/retry paths before producing a
release.  Immediately before an authorized rollout, freeze independent writers
and verify the installed graph against the agreed hashes again.  Unbound
installed helper bytes are not automatically admitted into a content-addressed
release.
The updater fetches the fixed public GitHub HTTPS repository without
authentication.  It deliberately ignores inherited Git variables and system/global
Git configuration and disables credential prompts; authenticated/private mirrors
or custom CA/proxy settings available only through Git configuration are not
supported.  This prevents inherited configuration from redirecting the approved
origin or changing Git's interpretation of the release checkout.

The detached updater (`scripts/update-local-collector-runtime.mjs`) publishes
canonical releases as `release-<git-sha>-<content-sha256>` and compatibility
releases as `compat-<git-sha>-<content-sha256>`.  Both identities cover the exact
copied Zod paths, bytes, executable flags, and directory set; compatibility
identities also cover every untracked overlay path, byte, and executable flag.  The
updater recomputes these identities before activation, rollback, transition
recovery, or receipt generation.  Do not edit a published release in place.

Dependency file hashing opens the final path without following a symlink,
checks its owner, regular-file type, inode, mode, and size on that descriptor,
and streams at most 8 MiB through the same descriptor using one shared 64-KiB
buffer per digest before checking for changes.  The descriptor closes on every
path, and the length-prefixed content identity is unchanged.  These checks do not make ancestor-directory
lookups atomic or prevent the same owner from modifying a release after
validation; the runtime tree and its ancestors must remain trusted and published
releases must remain unchanged while collectors can use them.

Existing SHA-only `current` and `previous` links are accepted only as migration
inputs under the updater lock.  Each legacy tree's tracked scripts are checked,
then rebuilt in a fresh checkout whose exact commit must be an ancestor of the
approved origin's current `main`.  Unbound legacy dependencies and untracked
files are never copied or imported; each rebuilt tree receives a clean copy of
the invoking updater's Zod dependency and only the missing compatibility entry
points from a verified bound release.  Automatic donor selection tries bound
current and previous releases in that order, then clean approved rebuilds of
the historical current and previous commits for rollback, and finally the
requested forward release or current `origin/main` for rollback bootstrap.  Every
candidate must pass approved ancestry and cross-version import checks for both
historical versions before a migration journal or either link changes.  That
bootstrap donor is not activated; both historical Git versions remain
the versions requested by the existing links and the rollback command.

Historical SHA candidates must themselves track every required entry point;
donor staging does not add missing entry points to the donor.  If both legacy
versions predate those entry points, an incompatible latest release can leave
no automatic donor, requiring a verified pin to another compatible approved
commit that includes them.

If none is compatible, migration fails explicitly and preserves both links.  An
operator can select a known compatible historical donor with
`--migration-donor-sha <full-40-character-sha>` alongside `--rollback` or `--sha`.  The
pinned donor still requires approved ancestry and complete compatibility
validation; an invalid pin fails without silently selecting another donor.  Compatibility
imports are never skipped to force a rollback.  The reported failure reason
describes only the last candidate attempted, not every rejected candidate.

All rebuilt trees must pass dependency identity and cross-version import
validation before the migration journal or either link is published.  An
unapproved legacy commit, modified tracked file, unavailable clean donor, or
incompatible overlay fails without changing the original links.  A migration
journal names only bound compatibility identities and first preserves the
logical current/previous pair; recovery completes that identity migration
before applying the requested update or rollback.  SHA-only journal targets
remain rejected.  The original legacy directories and their dependency data
remain untouched and available to in-flight processes.

Published canonical and compatibility releases are retained automatically.  An
injector already awaiting Infisical may still need its original absolute
collector path after `current` changes.  Automatic cleanup removes only
abandoned staging directories; deleting a published release requires separately
proving that no running collector or injector can still use it.  This includes
an unreferenced compatibility tree published while preparing a donor candidate
that subsequently fails validation of the other historical version.

A measured fixture snapshot used 9,369,413–9,507,511 bytes (about 9.4–9.5 MB)
per published tree.  A forward update that publishes one canonical and one
compatibility tree therefore adds about 19 MB in that fixture; identical
content-addressed trees are reused.  These are fixture measurements, not deployed
inventory or storage bounds; Git history, dependencies, overlay changes, and
migration bootstrap can change the cost.  [UM-1657](https://linear.app/simple-with-us/issue/UM-1657/add-lease-protected-bounded-retention-for-published-collector-runtimes)
tracks bounded reclamation with a stable external launcher, process leases,
and a verified pre-lease cutover.  Published-tree garbage collection is not
implemented yet.

## Why a collector can sit at HTTP 409 for weeks (UM-1469)

Every v2 event is stamped with `metadata._producerInstanceId`, the sending
host's name.  When macOS renamed this Mac (`jays.services` to
`Mac.Jays.Services`, Sep 17 2026), every collector replay of an older event
differed from its stored row only in that label, ingest answered
`409 idempotency_conflict` for the whole batch, and because collectors advance
their checkpoint only after a clean ack, the same batch was re-sent every 15
minutes until Oct 15.

Fixes now in place:

* Ingest ignores the host label (and a `machine` field that merely echoes it)
  when deciding whether a replay is the same event.  Real content differences
  still collide.
* Collectors isolate a conflicting event by halving the batch, log its
  `eventId`, skip it and let the rest land, so one bad event can no longer
  freeze a stream.  The 409 body is now part of the thrown error.
* Maintenance sends one Pushover per UTC day when a watched
  (`sourceApp`, `metricType`) stream goes quiet (`src/lib/producer-staleness.ts`;
  allowances live in `PRODUCER_STREAM_RULES`, measured from prod gaps (UM-1616:
  `deepseek-dsh` 120h, `opencode` 96h); disable with
  `USAGE_PRODUCER_STALENESS_DISABLED=1`).

## Known non-collector gaps

* `claude-code` quota from this Mac (UM-1616): the subscription-quota collector
  does not read the Keychain itself (PR #1592).  The LaunchAgent now runs
  `scripts/run-subscription-quota-collector.sh`, which reads the login Keychain
  item `Claude Code-credentials` with `/usr/bin/security`, passes it in
  `CLAUDE_CODE_OAUTH_CREDENTIALS_JSON` and execs the collector.  The credential
  is never printed.  If the read fails (denied, locked, item missing, no answer
  to the prompt within 20 seconds) the wrapper logs one line starting
  `[run-subscription-quota-collector] keychain:` to
  `~/Library/Logs/subscription-quota-collector.log` and the collector still runs
  for Codex, Grok and MiniMax.  Owner step, once:
  1. Run `scripts/install-collectors.sh --plists` from a checkout that has this
     change.  It copies the wrapper to the installed collectors and rewrites the
     `com.jays.subscription-quota-collector` LaunchAgent to run it, then reloads
     that agent.
  2. When macOS asks whether `security` may use "Claude Code-credentials", click
     **Always Allow**.  Click it on the first prompt; a Deny or a timeout just
     repeats the one-line log on the next 15 minute pass.
  3. Within one pass `claude-code` `quota` rows resume and the
     "no Claude Code OAuth credential found" line stops.  If the symptom is
     instead "Claude Code access token is expired; skipping this tick", the
     read succeeded but the stored token's `expiresAt` has passed.  The
     collector deliberately never refreshes it (that would race Claude Code's
     own refresh), so rows resume only once the CLI refreshes that token — run
     Claude Code once.  Clicking "Always Allow" does not address this case.
* `fx` usage: unwatched.  No rows since Sep 16 while the collector stays
  installed; `PRODUCER_STREAM_RULES` has no fx rule until usage resumes.
* `agent-bar` quota: retired.  The app was renamed CodeCaps and reports as
  `codecaps` since Sep 21 2026.
* `com.jays.mac-server-watchdog` still runs from the checkout; it is a host
  heartbeat, not a collector, and is not covered by the installer.

## Harness feeds: DSH, opencode, fx, Kimi, ZCode (UM-1594, UM-1649)

Five LaunchAgents feed the harnesses that have no complete vendor billing API.  Create
each from its template (`scripts/com.jays.<name>-usage-collector.plist.example`),
replacing every absolute-path placeholder with the installed node, detached collector
runtime, and home paths, and replacing the hub-host placeholder with the approved
telemetry hub endpoint, then `launchctl bootstrap`:

| Label | Source | Producer |
|---|---|---|
| `com.jays.deepseek-usage-collector` | `~/.dsh/sessions` and `~/.clutch/dsh/sessions` (`session.jsonl.zstd` and `session.v3.jsonl.zstd`) | `deepseek-dsh` |
| `com.jays.opencode-usage-collector` | `~/.local/share/opencode/opencode.db`, opened read-only | `opencode` |
| `com.jays.fx-usage-collector` | `~/.fx/usage.jsonl` | `fx` |
| `com.jays.kimi-usage-collector` | `$KIMI_CODE_HOME/sessions/**/agents/*/wire.jsonl` (`~/.kimi-code` by default) | `kimi-code` |
| `com.jays.zcode-usage-collector` | `$ZCODE_DATA_BASE_DIR/.zcode/cli/db/db.sqlite` (`~` by default), opened read-only | `zcode` |

All five run on `/opt/homebrew/opt/node@24/bin/node` (opencode and ZCode need
`node:sqlite`).  The Kimi and ZCode templates use the detached runtime's
`collector-injector.mjs`; the Muse Code template uses the same launcher.  Choose
`service-token` or `machine-identity` for `AUTH_MODE`, and point the template at
an absolute owner-owned regular custody file with mode `0600`, never a
symlink.  For service-token mode the file contains either a raw ASCII `st.` token
(optionally followed by one LF or CRLF) or only `{"token":"..."}`; for
machine-identity mode it contains only `{"clientId":"...","clientSecret":"..."}`.
Raw tokens cannot contain spaces, control characters, or non-ASCII bytes.  Existing
custody files are read without rewriting or converting them.
Use a dedicated Usage Monitor identity, never shared Automation credentials.
The service token must have exactly read access to the Usage Monitor project,
`prod:/telemetry`; the launcher verifies its metadata before fetching.  The
machine identity must be explicitly provisioned for that same scope; the launcher
cannot attest that its credentials are app-specific or inspect its grants.  Provision
the profile's two required values in that folder and the producer in the receiver
maps before bootstrap.  The launcher does not follow imports or expand references,
and passes only the profile's credentials to the child.  Verify an ingest ACK and,
where configured, a hub ACK before calling the feed live.  The DSH agent sets
`USAGE_MONITOR_EXCLUDE_BOTFLEET_CHILDREN=1`, because BotFleet already reports
its own workspaces.  A first run backfills the source's retained history and then keeps a watermark
in `~/.cache/usage-monitor/collector-state/`.

Required folder keys are `KIMI_CODE_INGEST_TOKEN` and
`KIMI_CODE_TELEMETRY_HUB_TOKEN` for Kimi; `ZCODE_INGEST_TOKEN` and
`ZCODE_TELEMETRY_HUB_TOKEN` for ZCode; and `MUSE_CODE_ACCESS_TOKEN` and
`USAGE_INGEST_MUSE_CODE` for Muse Code.  The launcher fails before starting a
collector if any required value is missing or remains a reference.  An inherited
`INFISICAL_*` variable also fails the launch; remove it from the LaunchAgent
environment rather than relying on it for authentication.
If `USAGE_MONITOR_INGEST_URL` is set, it must be exactly
`https://usage.jays.services/api/ingest/usage`; leaving it unset preserves the
collector default.  For an interactive dry run append `--dry-run` to the same
launcher command; `--debug` is the only other supported collector flag.

Kimi emits only durable `usage.record` rows whose `usageScope` is `turn`;
session-scope or omitted-scope totals are cumulative and are not added again.  ZCode
emits terminal `model_usage` rows, including failed or cancelled requests that
still reported usage.  ZCode retains only 30 days of these rows, so a broken
collector must be repaired before that source history expires.
