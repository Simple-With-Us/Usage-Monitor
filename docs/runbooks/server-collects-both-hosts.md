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

On the server the pull runs from `/etc/cron.d/um-mac-claude-sync`, a minute after
each of the collector's own runs, so the collector reads a copy that is minutes
old at most:

    1,16,31,46 * * * * jay /usr/local/sbin/um-mac-claude-sync.sh >> /var/log/um-mac-claude-sync.log 2>&1

The installed file is a copy of the script in this repo.  Install a change from
merged `main`, and never edit the installed file in place:

    sudo install -o root -g root -m 0755 scripts/sync-mac-claude-transcripts.sh /usr/local/sbin/um-mac-claude-sync.sh

### One pull at a time

On December 26, 2026, 41 pulls were running at once, the oldest for more than ten
hours.  The script had no lock, so each slow pull let the next one start beside
it.  None could finish, the copy grew from 1.9 GB to about 15 GB during a database
backup on the same volume, and the pulls used up every SSH connection the Mac
accepts, so nothing on the server could reach the Mac
([UM-1714](https://linear.app/simple-with-us/issue/UM-1714)).  The pull now keeps
to these rules:

- **A lock.**  `<copy>.lock` is held for the whole pull, by `rsync` and `ssh` as
  well as the script.  A run that finds it taken steps aside and exits 0.
- **A time limit.**  One pull may take 45 minutes (`UM_MAC_CLAUDE_MAX_SECONDS`).  The
  part of a file that already arrived is kept in `<copy>.incoming/partial`, and the
  next pull goes on from there.  Exit code 124.
- **No second copy of this server's own files.**  The desktop app on the Mac keeps a
  copy of every chat that runs on this server, in `ssh-<session id>`.  On that day
  these were 21.7 GB of 23.9 GB.  Each file is judged by itself, against that
  session's folder in this server's own `~/.claude/projects`:
  - Its original is here, and holds the same last 4096 bytes where the Mac's file
    ends:  left out.  Length alone is not enough.
  - Its original is here but shorter or different:  pulled.
  - Its original is gone from here:  pulled while its last line is newer than 60
    minutes (`UM_MAC_CLAUDE_RECENT_MINUTES`), then left out.  The collector reads this
    server every 15 minutes, so it read the original first.  A tool that packs or
    removes transcripts here has to leave them alone for at least 60 minutes after the
    last line.  If the collector itself was down while originals went away, run one pull
    by hand with a larger number of minutes:  the Mac still has the files.  One that is
    already in the copy stays there until it is older than the window.
  - Its original is gone, and the session's own transcript is missing here or on the
    Mac, is empty, or differs:  pulled.

  The copy drops a file only when its original is here and holds the same bytes.
- **Room for the backups.**  `rsync` first says how much it would bring, counting
  every new or changed file at its full size.  Nothing is pulled when that would leave
  less than 10 GB free (`UM_MAC_CLAUDE_MIN_FREE_MB`), when it is more than 8 GB
  (`UM_MAC_CLAUDE_MAX_PULL_MB`), or when either number cannot be read.  Exit code 4.  If
  the log keeps saying "too large", run one pull by hand with a higher limit.
- **No half-sent files in the copy.**  Files arrive in `<copy>.incoming/temp`, and
  leftovers of a killed pull are cleared at the start of the next one.

`npm run test:mac-transcript-pull` checks all of this without a network.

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
anything but the transcript tree.  It does not catch up a gap in the ledger by
itself:  the collector reads again from one hour before its last complete run, so
calls that arrive here later than that need one run with an earlier start.  The
copy on the server is the Mac's
transcripts, so it holds the conversation text as well as the usage the
collector sends.
