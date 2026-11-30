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
Each run writes an owner record into its work directory before the heavy work
starts:

```json
{ "pid": 4711, "startTicks": "88214573", "bootId": "…", "startedAt": "2026-11-30T22:23:11.000Z" }
```

The reclaim sweep reads it and asks the kernel whether that process is still
there.  Three signals, because any one of them alone is wrong:

* the pid is gone → the run is dead;
* the pid exists but its **start ticks** differ → the pid was reused, so the
  process that wrote the record is gone even though the number is in use;
* the **boot id** differs → the host rebooted, so no pid can be the original.

A run that is provably alive is never touched, however old its directory is.
The 24-hour age guard stays as the fallback for a directory with no owner
record, which is what a run from before this change leaves behind.

**`--reclaim-only` makes the sweep a standalone job.**  It needs no credential,
no database and no network, so it can run on a short schedule or at container
start:

```sh
node scripts/ops/r2-weekly-archive.mjs --reclaim-only
```

**The startup wrapper runs it.**  `scripts/start-with-litestream.sh` calls it
before `migrate-safe.mjs`, so a container replacement reclaims the dead run's
directory at the moment the new container comes up — while the volume still has
room.  The sweep needs no credential, so a week in which the archive cannot
run still reclaims.

## What this does not fix

The archive is still run inside the container a deploy replaces, so a deploy
during the Saturday 23:00 CT window still kills the run.  That needs the job to
move somewhere the deploy does not reach, and it is tracked separately
(UM-1683).  This change makes the kill *cheap*: the bytes come back on the next
container start instead of a day later.

## Verification

`npm run test:r2-archive` — 44 passed, 0 failed, including the new cases:

* a work dir whose owner is gone is reclaimed even when it is young;
* a work dir whose owner is alive is never reclaimed, however old it is;
* a work dir with no owner record still waits for the age guard;
* `ownerStatus` reads a dead owner as dead, a live one as alive, a reused pid as
  dead, a pre-reboot record as dead, and an unanswerable platform as unknown;
* `--reclaim-only` sweeps abandoned dirs and writes no archive receipt.

`npm run test:startup-config` — passes; it now asserts that the reclaim runs
before `migrate-safe.mjs`, so a future edit cannot quietly move it after the
migration.
