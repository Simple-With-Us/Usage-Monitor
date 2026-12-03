# The server collects the Claude Code transcripts for both machines

**Date:** 2026-12-02 **Seat:** MM **Session:** `mvs_a255082786034a6ebcb6fbcb898ae99f`
**Rows:** [UM-1689](https://linear.app/simple-with-us/issue/UM-1689/claude-code-token-events-are-stored-twice)

The owner ruled that the server is the Claude Code transcript collector for the
Mac and for the server, so that one call is collected once.  The Mac's
collector and the server's collector used to read the same sessions and each
post the same usage under its own event id, and the ledger counted every call
twice.

## What is where

- The server's own transcripts are in `~/.claude/projects`, read by
  `scripts/claude-usage-collector.mjs` as it always has been.
- The Mac's transcripts are pulled onto the server by
  `scripts/sync-mac-claude-transcripts.sh` into
  `/mnt/fleet-extra/apps/runtime/mac-claude-projects`, which mirrors the Mac's
  `~/.claude/projects` folder for folder.
- The collector reads both roots.  The extra roots come from
  `USAGE_MONITOR_CLAUDE_PROJECT_ROOTS`, a colon-separated list of absolute
  paths; a root that is not there is skipped, so a server that has not pulled
  the Mac's tree yet still collects its own.

## The pull

The Mac has no outbound SSH key, so the pull goes the other way: the server
reaches the Mac over the tailnet.  The Mac's tailnet name is found at run time
from the tailnet's own peer list, so no address is written down anywhere, and
the peer that is picked is the online macOS host whose name starts with "Mac".

The pull takes only the recent window, because the collector reads the last few
days and the Mac's whole tree is far larger than that.  The window is chosen
with `find` on the Mac rather than with an rsync age option, because the rsync
this host carries (3.5.2) has no `--max-age`, and a file list works on every
version.  The destination is pruned to the same window after each pull, so the
copy does not grow by a day's transcripts every day for ever.

On the server the pull runs from cron, a few minutes before the collector's own
run, so the collector reads a copy that is minutes old at most:

    */15 5,20,35,50 * * * jay /usr/local/sbin/um-mac-claude-sync.sh

The collector's own run reads the extra root from the seat's secrets file,
which its wrapper sources before it starts:

    USAGE_MONITOR_CLAUDE_PROJECT_ROOTS=/mnt/fleet-extra/apps/runtime/mac-claude-projects

The variable is in the secrets file rather than in the cron line, so the
collector's token and its extra roots are read from one place, and the cron
line carries nothing but the command.

## What has to be true before the Mac's collector stops

The Mac's collector is retired last, and only after all of this holds:

1. The identity fix is deployed, so a call read from both roots carries one id
   and the receiver stores one row ([PR #2112](https://github.com/Simple-With-Us/Usage-Monitor/pull/2112)).
2. The pull runs on a timer and the copy is fresh.
3. The server's collector reads the pulled copy: a session that only ever ran
   on the Mac appears in the collector's own pass, and the acknowledgement's
   persisted count covers it.

Only then is the Mac's `com.jays.claude-usage-collector` LaunchAgent unloaded.
The Mac's other collectors keep running: the Antigravity, quota and Codex
collectors stay where they are.

## What the pull does not do

It never writes to the Mac, never deletes anything there, and never reads
anything but the transcript tree.  The copy on the server is the Mac's
transcripts, so it holds the conversation text as well as the usage the
collector sends.
