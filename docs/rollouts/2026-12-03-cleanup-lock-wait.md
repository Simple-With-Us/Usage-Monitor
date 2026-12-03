# The cleanup failed on the application's own write lock

**Date:** 2026-12-03 **Seat:** ZC **Session:** `sess_6ab61beb-b36e-4e27-b44f-5bf2948f67d3`
**Files:** `scripts/cleanup-claude-duplicate-lines.mjs`, `scripts/lib/claude-duplicate-stored-plan.mjs`,
`scripts/__tests__/claude-duplicate-cleanup.test.mjs`
**Rows:** UM-1689 (follow-up)

## What happened

The cross-host cleanup runs against the live database, one transaction per shard of a
hundred candidates, and it writes to the same database the application writes to.  The
connection's busy timeout was the driver's default of five seconds, and the application's
fifteen-minute maintenance cycle holds the write lock for longer than that.  So the
cleanup failed with `SQLITE_BUSY` on the writer lock, twice: once at shard 1,029 and once
at shard 2,455, roughly ten minutes apart, which is the shape of a periodic lock rather
than of a race.

The failure was cheap in itself - every applied shard leaves a receipt, so the cleanup
resumes where it stopped - but it cost an hour of work each time, and the run would have
failed again at the next maintenance cycle.

One flag made it worse before it was understood: `--litestream-wal-owner-verified` sets
`PRAGMA wal_autocheckpoint = 0`, so the cleanup's own writes stop checkpointing the WAL,
the WAL grows, and the application's checkpoint then has a much larger WAL to copy while
holding the lock.  That is how the first failure happened.  With the flag off, the
cleanup's connection checkpoints as it goes, the WAL stays small, and the contention is
only the application's own writes.

## The fix

The cleanup waits for the lock instead of failing on it: the busy timeout is raised to
thirty seconds, and the transaction that holds it is given a minute, so the wait has room
inside the transaction.  Waiting is the right answer because the cleanup is resumable:
every shard it has already applied has a receipt, so failing over a lock that lasts a few
seconds throws away an hour of work for no reason.

Waiting is only half of it.{g}SQLite has one writer, and the cleanup takes the write
lock a thousand times over, so the application's own writes wait behind it and time
out.{g}That is not a theoretical cost: the application's scheduler tick failed with
`SQLITE_BUSY` while the cleanup was running, and so did the cleanup.{g}The cleanup now
pauses between shards and lets the application have the lock, which costs it about
four minutes over the whole run and keeps the service it is cleaning up working.

A test asserts the two timeout numbers against each other, so the transaction timeout
cannot quietly become shorter than the lock wait it allows for.

## What it did not change

Nothing about what is deleted.  The plan is the reviewed plan, every shard's digest is
checked, every row is re-read and compared with its fingerprint before it is removed, and
the backup is verified before the first shard.  Only the patience changed.

## What the run did

With the wait and the pause in place the cleanup finished and verified itself: 448,977
rows deleted across 4,490 shards, every shard with a receipt, zero candidates left,
zero keeper checks failed, and a tombstone for every removed row.

The ledger says the same thing from the other side.  Grouping the Claude Code rows on the
transcript's session id, the message id inside it and the label, and counting the groups
that span two collector instances: **zero**, where there were 447,209.  The row counts
per day are the distinct counts exactly: November 29 holds 11,165 rows and November 30
holds 18,288, where the ledger held 22,316 and 36,564.

The application kept working throughout: its scheduler tick stopped failing once the
cleanup waited and yielded, and the cleanup ran to the end without a single busy
database.
