# Weekly R2 archive: a killed run left its snapshot behind for a day

**Date:** 2026-11-30  **Seat:** ZC  **Session:** `sess_6ab61beb-b36e-4e27-b44f-5bf2948f67d3`
**Files:** `scripts/ops/r2-weekly-archive.mjs`, `scripts/start-with-litestream.sh`,
`scripts/test-r2-weekly-archive.mjs`, `scripts/test-startup-config.mjs`
**Rows:** UM-1682 (the credential fix, MM), UM-1683 (this one)

## Symptom

The weekly second-vendor DR copy stopped working in a new way after the credential
fix landed (#2102).  The job stopped *failing* and started being *killed*:

```
[r2-weekly-archive] snapshotting /data/prod.db
[manual run exit=137]
```

`exit=137` is SIGKILL.  The host job runs the archive **inside the app container**:

```cron
0 23 * * 6 root flock -n /var/lock/um-r2-weekly-archive.lock -c \
  "docker exec yagelvqux9e8l1kztif7bf2o node /app/scripts/ops/r2-weekly-archive.mjs"
```

so any deployment that replaces the container mid-run kills the archive with it.

## The cost, measured on the server

A SIGKILL skips the `finally` block that removes the work directory, so the killed
run's snapshot stayed on the root filesystem.  The script's own recovery only
reclaimed a leftover after **24 hours**, and the next attempt is a week away — so
three attempts on one day left three directories of 8.5 GB each:

```
/data/.r2-archive-work/run-ccYZnr   8.5G
/data/.r2-archive-work/run-rV7G7N   8.5G
/data/.r2-archive-work/run-P546Rl   8.5G
```

26 GB of the root filesystem, on the disk that was already at 80%.  They were
removed under the archive's own `flock` with no open handles, which freed 27.3 GB
(root went 80% → 61%).  Two of the three were from manual proof runs on
2026-11-30 and one from the Nov 28 scheduled run, so the leak has happened at
least four times.

## The fix

**The question "is anyone still using this directory?" now has an answer.**
Each run takes an exclusive `flock` on a lock file beside its work dir and
holds it for as long as the run lives:

```
/data/.r2-archive-work/run-abc123/       the work dir
/data/.r2-archive-work/run-abc123.lock   the lock, held while the run lives
```

The lock is on the shared data volume, so every container that mounts it sees
the same lock, and the kernel drops it the instant the holder dies — including
the SIGKILL that a container replacement sends.  So "can I take this lock?"
answers "is that run still alive?" correctly across containers.

**A pid cannot do that, and that is why the lock exists.**  A container has a
private pid namespace: the host sees the app container's init as pid 617578
while the container itself calls it pid 1, and the container that replaces it
has yet another namespace.  A pid recorded by a run is therefore meaningless
to the container whose startup sweep has to judge it — worse, a pid can be
REUSED, so the replacement container's own pid 4711 may be some unrelated
process.  Reading that as "the owner is gone" is a guess, and the guess is
wrong exactly when it matters: while the old container is still running the
archive, the new one would delete a LIVE run's work dir out from under it.
The pid is kept only as a diagnostic, and a record from another namespace is
never used to judge a pid here.

**The ordering is what makes the reclaim safe.**  The lock is taken BEFORE
the work dir is created, so a reclaimer that sees a work dir always knows its
lock was already taken.  That closes the race in which a sweep reads "the lock
is free" for a run that has merely not started yet.  When the run ends, the
work dir is removed first and the lock released second, so the reverse race
cannot happen either.

A run that is provably alive is never touched, however old its directory is;
a run that is provably gone is reclaimed at once.  The 24-hour age guard
remains as the fallback for a directory with no lock and no usable owner
record — which is what a run from before this change leaves behind — and for
any platform that cannot lock at all.

**`--reclaim-only` makes the sweep a standalone job.**  It needs no credential,
no database and no network, so it can run on a short schedule or at container
start:

```sh
node scripts/ops/r2-weekly-archive.mjs --reclaim-only
```

**The startup wrapper runs it.**  `scripts/start-with-litestream.sh` calls it
before `migrate-safe.mjs`, so a container replacement reclaims the dead run's
directory at the moment the new container comes up — while the volume still
has room.  The sweep needs no credential, so a week in which the archive
cannot run still reclaims.

**`flock` is asserted at build time.**  The runtime image installs
`util-linux` and the build fails if `flock` is missing: without it the reclaim
would silently degrade to the 24-hour age guard, which is the exact leak this
fixes.

## What this does not fix

The archive is still run inside the container a deploy replaces, so a deploy
during the Saturday 23:00 CT window still kills the run.  That needs the job to
move somewhere the deploy does not reach, and it is tracked separately
(UM-1683).  This change makes the kill *cheap*: the bytes come back on the next
container start instead of a day later.

## Verification

`npm run test:r2-archive` — 50 passed, 0 failed, including the new cases:

* a work dir whose owner is gone is reclaimed even when it is young;
* a work dir whose owner is alive is never reclaimed, however old it is;
* a work dir with no owner record still waits for the age guard;
* `ownerStatus` reads a dead owner as dead, a live one as alive, a reused pid as
  dead, a pre-reboot record as dead, and an unanswerable platform as unknown;
* `ownerStatus` never calls a record from another pid namespace dead, because a
  pid from another namespace says nothing about a process here;
* a malformed owner record is rejected outright, so a corrupt file can never
  steer the delete path;
* a locked work dir is never reclaimed, however old it is;
* a work dir whose lock is free is reclaimed even when it is young — the
  UM-1683 case, where the container that ran the archive was replaced;
* a work dir with no lock file is not assumed dead;
* releasing the lock frees it for the next container;
* `--reclaim-only` sweeps abandoned dirs and writes no archive receipt.

The cross-container property was measured on the production server, not
assumed: a container holding the lock on the shared volume was probed from a
SECOND container with a different pid namespace, and the probe saw the lock as
held.  After the holder was killed the probe saw it free, which is what lets
the next container reclaim the dead run's directory.

`npm run test:startup-config` — passes; it now asserts that the reclaim runs
before `migrate-safe.mjs`, so a future edit cannot quietly move it after the
migration.
