# Weekly R2 archive: a killed run left its snapshot behind for a day

**Date:** 2026-11-30 **Seat:** ZC **Session:** `sess_6ab61beb-b36e-4e27-b44f-5bf2948f67d3`
**Files:** `scripts/ops/r2-weekly-archive.mjs`, `scripts/start-with-litestream.sh`,
`scripts/test-r2-weekly-archive.mjs`, `scripts/test-startup-config.mjs`
**Rows:** UM-1682 (the credential fix, MM), UM-1683 (this one)

## Symptom

The weekly second-vendor DR copy stopped working in a new way after the credential
fix landed (#2102).  The job stopped *failing* and started being *killed*:

```
[r2-weekly-archive] snapshotting /data/prod.db
[manual run exit=137]
```

`exit=137` is SIGKILL.  The host job runs the archive **inside the app container**:

```cron
0 23 * * 6 root flock -n /var/lock/um-r2-weekly-archive.lock -c \
  "docker exec yagelvqux9e8l1kztif7bf2o node /app/scripts/ops/r2-weekly-archive.mjs"
```

so any deployment that replaces the container mid-run kills the archive with it.

## The cost, measured on the server

A SIGKILL skips the `finally` block that removes the work directory, so the killed
run's snapshot stayed on the root filesystem.  The script's own recovery only
reclaimed a leftover after **24 hours**, and the next attempt is a week away — so
three attempts on one day left three directories of 8.5 GB each:

```
/data/.r2-archive-work/run-ccYZnr   8.5G
/data/.r2-archive-work/run-rV7G7N   8.5G
/data/.r2-archive-work/run-P546Rl   8.5G
```

26 GB of the root filesystem, on the disk that was already at 80%.  They were
removed under the archive's own `flock` with no open handles, which freed 27.3 GB
(root went 80% → 61%).  Two of the three were from manual proof runs on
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
the SIGKILL that a container replacement sends.  So "can I take this lock?"
answers "is that run still alive?" correctly across containers.

**A pid cannot do that, and that is why the lock exists.**  A container has a
private pid namespace: the host sees the app container's init as pid 617578
while the container itself calls it pid 1, and the container that replaces it
has yet another namespace.  A pid recorded by a run is therefore meaningless
to the container whose startup sweep has to judge it — worse, a pid can be
REUSED, so the replacement container's own pid 4711 may be some unrelated
process.  Reading that as "the owner is gone" is a guess, and the guess is
wrong exactly when it matters: while the old container is still running the
archive, the new one would delete a LIVE run's work dir out from under it.
The pid is kept only as a diagnostic, and a record from another namespace is
never used to judge a pid here.

**The ordering is what makes the reclaim safe.**  The lock is taken BEFORE
the work dir is created, so a reclaimer that sees a work dir always knows its
lock was already taken.  That closes the race in which a sweep reads "the lock
is free" for a run that has merely not started yet.  When the run ends, the
work dir is removed first and the lock released second, so the reverse race
cannot happen either.

A run that is provably alive is never touched, however old its directory is;
a run that is provably gone is reclaimed at once.  The 24-hour age guard
remains as the fallback for a directory with no lock and no usable owner
record — which is what a run from before this change leaves behind — and for
any platform that cannot lock at all.

**`--reclaim-only` makes the sweep a standalone job.**  It needs no credential,
no database and no network, so it can run on a short schedule or at container
start:

```sh
node scripts/ops/r2-weekly-archive.mjs --reclaim-only
```

**An orphan lock file is reclaimed too.**  A run killed between removing its
work dir and releasing its lock leaves the lock file behind, and nothing else
ever removed it.  The sweep looks for a `run-*.lock` file with no work dir
beside it and reclaims it.

The unlink happens INSIDE the lock, not after it.  Probing with `flock -n`
and then unlinking would leave a window: the probe releases the lock, a run
blocked on `flock -x` for that path takes it, and the sweep then unlinks the
path under that live run.  The live run would hold a lock on an unlinked
inode, and the next sweep would read its work dir as having no lock file at
all — which is "unknown", and the age guard, instead of the lock.
Unlinking while the lock is held means a blocked run can only acquire the
lock after the path is gone, so the next sweep reads "unknown" rather than
the dangerous "free".

**The startup wrapper runs it.**  `scripts/start-with-litestream.sh` calls it
before `migrate-safe.mjs`, so a container replacement reclaims the dead run's
directory at the moment the new container comes up — while the volume still
has room.  The sweep needs no credential, so a week in which the archive
cannot run still reclaims.

**`flock` is asserted at build time.**  The runtime image installs
`util-linux` and the build fails if `flock` is missing: without it the reclaim
would silently degrade to the 24-hour age guard, which is the exact leak this
fixes.

**A run without a confirmed lock does not run.**  The lock is what makes the
reclaim safe, so a run that cannot take it is refused rather than left
unprotected.  The reason is specific: `flock` creates the lock file before it
takes the lock, so a run whose lock was never confirmed leaves a file that
nobody holds.  Another container's sweep reads such a file as "free" — which
means "the run is gone" — and deletes the live run's multi-GB snapshot while it
is still writing it.  So when the lock cannot be confirmed the run releases
the attempt, removes the lock file so the next sweep reads "unknown" (no lock
evidence at all) and falls back to the owner record and the age guard, and
fails with the reason `lock_unavailable`.  The lock is retried a couple of
times first, so a transient spawn failure does not cost a week's DR copy.

## What this does not fix

The archive is still run inside the container a deploy replaces, so a deploy
during the Saturday 23:00 CT window still kills the run.  That needs the job to
move somewhere the deploy does not reach, and it is tracked separately
(UM-1683).  This change makes the kill *cheap*: the bytes come back on the next
container start instead of a day later.

## Verification

### The test suite

```sh
npm run test:r2-archive
```

```
55 passed, 0 failed
```

The new cases are:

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
* an orphan lock file with no work dir is reclaimed once it is free;
* a held lock file with no work dir is left alone — a run that has taken the
  lock and not yet created its dir;
* the path an orphan lock file used stays usable for the next run, so the
  unlink-under-lock leaves nothing broken behind it;
* releasing the lock frees it for the next container;
* a run whose lock was never confirmed refuses to start, and leaves no lock
  file behind for the next sweep to misread as "free";
* a confirmed lock is accepted and its file left in place;
* `--reclaim-only` sweeps abandoned dirs and writes no archive receipt.

### The cross-container property, measured

The claim that matters is that the lock is a usable liveness signal across
containers, where a pid is not.  It was measured on the production server, not
assumed: a container holds an exclusive `flock` on the shared data volume, and a
SECOND container — a different pid namespace — tries to take the same lock
non-blocking.  The holder is then killed the way a container replacement kills
it, and the probe runs again.

```sh
docker run -d --name um1683-holder -v "$VOLUME:/data" alpine:3 \
  sh -c 'flock -x "/data/.um1683-probe.lock" -c "while true; do sleep 60; done"'
docker run --rm -v "$VOLUME:/data" alpine:3 \
  sh -c 'flock -n /data/.um1683-probe.lock true; echo "probe exit=$?  (1 = busy, 0 = free)"'
docker rm -f um1683-holder
```

```
app container : pid:[4026532628]
pids visible: 22
holder        : pid:[4026533441]
pids visible: 7
--- while the holder is alive ---
probe exit=1  (1 = busy, 0 = free)
--- after the holder is killed (container replacement) ---
probe exit=0  (1 = busy, 0 = free)
```

The two containers are alive at the same time and their pid namespaces differ
(`4026532628` and `4026533441`), so the probe is a genuinely separate pid
namespace and not the same one looking at itself.  The holder's 7 visible pids
and the app container's 22 are the same point from the other direction: a pid
recorded by one of them means nothing to the other.

### The startup ordering

```sh
npm run test:startup-config
```

It asserts that the reclaim runs before `migrate-safe.mjs`, so a future edit
cannot quietly move it after the migration.

### The server-side gate

```sh
npm run verify:server
```

```
server-side gate passed, with the skipped steps left to CI
```

The two steps this skips (`test:backup-concurrent-startup` and
`test:collector-runtime`) cannot complete on the server for reasons of the
server's own process and filesystem shape; CI on `ubuntu-latest` runs them.
Neither assertion was weakened to make the gate pass.
