# Run the weekly R2 archive outside the app container

**Rows:** UM-1685 (this), UM-1683 (the reclaim half, PR #2105)

## The problem this solves

The weekly second-vendor DR copy runs on Saturday at 23:00 CT.  It used to run
as a `docker exec` INTO the app container:

```cron
0 23 * * 6 root flock -n /var/lock/um-r2-weekly-archive.lock -c \
  "docker exec yagelvqux9e8l1kztif7bf2o node /app/scripts/ops/r2-weekly-archive.mjs" \
  >> /var/log/fleet-backup/um-r2-weekly-archive.log 2>&1
```

A deploy replaces that container, and a container replacement SIGKILLs
everything running inside it.  Measured on 2026-11-30: the container was
replaced at 18:26 UTC, and the archive attempts at 16:04, 17:44 and 18:20 UTC
all reached `snapshotting /data/prod.db` and all died there with exit 137.

A SIGKILL also skips the script's cleanup, so each killed attempt left an
8.5 GB work directory on the root filesystem, and the script's own recovery
could not reclaim it for 24 hours.

PR #2105 fixed the second half of that: the reclaim now recognises a dead run
from a kernel lock on the shared volume, so the next container start reclaims
the directory at once instead of a day later.  This runbook covers the first
half, so the kill stops happening at all.

## What the wrapper does

`scripts/ops/um-r2-archive-host.sh` starts a SEPARATE container for the
archive.  Coolify replaces the app container and never touches this one, so an
in-flight archive survives a deploy.

* **The volume comes from the app container.**  `--volumes-from` copies the
  app container's mount configuration, so the archive sees the same `/data` the
  app writes, and its work directory lands on the same volume.
* **The image comes from the app container.**  The wrapper resolves the image
  id of the running app container at run time, so the archive always runs the
  image that is actually live.
* **The environment is piped, never written down.**  The archive needs the
  same Infisical bootstrap identity the app uses to resolve its R2 keys, so the
  wrapper reads the app container's environment and pipes it into the new
  container with `--env-file /dev/stdin`.  Nothing lands on disk.  Nothing lands on disk, and nothing lands in a command line either: a value in a command line is in the process list.

## On the credential

The archive resolves its R2 keys through the SAME Infisical binding the app
uses, with the SAME script (`scripts/ops/r2-weekly-archive.mjs` and
`scripts/infisical-run.mjs`) in the SAME image.  The wrapper introduces no new
consumer and no new binding: the archive already used exactly this identity
when it ran inside the app container, so the only thing that changes is where
the process runs.  The owner's credential policy of 2026-11-11 names the
consumer's own bootstrap service token as the standing exception.

Because "the wrapper reuses the app's identity" is not something a reader can
tell from a diff, the wrapper CHECKS it, and refuses to start a container when
the environment is not what it must be:

* the scoped Infisical client pair and the project id must be present;
* a legacy automation token must NOT be present.

The check reads the same pipe the run reads and writes nothing, so the values
never reach a file, a variable or the process list, and only the missing NAMES
are reported.  The check runs BEFORE the container starts, so an unusable
environment fails in the wrapper with a clear message instead of inside the
archive with a misleading one.

Verified on the production server: the detached container receives
`INFISICAL_CLIENT_ID`, `INFISICAL_CLIENT_SECRET`, `INFISICAL_ENV` and
`INFISICAL_UM_PROJECT_ID`, and `--volumes-from` on its own carries none of
them.

## Installing it on the server

The wrapper is a host script, so it is installed the way the other host
helpers are: copied to `/usr/local/sbin` and pointed at by the cron.

```sh
install -m 0755 scripts/ops/um-r2-archive-host.sh /usr/local/sbin/um-r2-weekly-archive.sh
```

Then repoint `/etc/cron.d/um-r2-weekly-archive` at the wrapper:

```cron
0 23 * * 6 root flock -n /var/lock/um-r2-weekly-archive.lock -c \
  "/usr/local/sbin/um-r2-weekly-archive.sh" \
  >> /var/log/fleet-backup/um-r2-weekly-archive.log 2>&1
```

The `flock` stays exactly as it was: it is the host-level mutual exclusion, and
it is what keeps two archive runs from overlapping.  The wrapper's exit code is
the archive container's exit code, so the cron log keeps its meaning.

## Checking it

```sh
# the wrapper resolves the image and starts the container
/usr/local/sbin/um-r2-weekly-archive.sh --reclaim-only

# the archive itself, end to end
/usr/local/sbin/um-r2-weekly-archive.sh

# what the health endpoint sees
curl -s https://usage.jays.services/api/health | jq .checks.storage.r2Weekly
```

The sweep needs no credential, no database and no network, so `--reclaim-only`
is the cheap smoke test: it proves the volume, the image and the environment
all resolve without writing an archive.

## The proof that a deploy does not kill it

Start an archive, then replace the app container while it runs, and check that
the archive container is still there and still working:

```sh
/usr/local/sbin/um-r2-weekly-archive.sh &
docker ps --filter name=um-r2-archive
# replace the app container here
docker ps --filter name=um-r2-archive   # still there
```

The archive container's name carries its pid, so a leftover from a killed run
is easy to find and remove.

## Verified retention and timeout rollout

Both existing schedules stay in place. Retention is shared by archivers using the
same persistent archive status path. Each archive takes a stable publish lock
there before snapshotting; do not unlink the lock file. This is separate from
the per-run workspace lock and the host wrapper's outer lock.

The successful archive's download-back hash, decompressed byte count and SQLite
integrity check are unchanged. A successful proof is recorded atomically in a
bucket- and prefix-scoped ledger next to the existing status file. Its prior
records count only when metadata and sizes still match and the streamed object
body hashes to the digest recorded by the successful restore. The legacy
status file can seed one record with the same checks. Before any archive work,
its one candidate is saved separately from health so a failed first migration
can retry. This is not proof until the current body is checked. A metadata-only
HEAD is a rollout preflight, not the runtime proof. A filename, upload success, or
metadata alone is not proof. An unreadable ledger fails closed without deleting
copies. A runner that loses the publish lock leaves the shared receipt untouched.

Only prune after the fresh copy is verified and the configured number of
verified copies are present inside the existing 14-day window at decision time.
If there aren't enough proofs, the run records a `retention_deferred` failure
and does not delete anything, even if the newest restore passed. That is an operator exception to investigate before the age limit, not
a replacement retention policy. Stop a rollout that cannot satisfy both the
published two-week limit and the required verified-copy count. Do not manually
delete anything or run the production archive just to test migration.

Before deployment, confirm both schedules invoke this revision's archive script
on the same volume and status path, that no old archive is running, and that
one legacy receipt still matches the intended object through metadata-only HEAD.
The scheduled next run should then provide the second proof. Verify the
successful status, verified retained count, no deferral, and the object list
at the next normal scheduled run. A missing receipt or unexpected, older object
means stop the rollout and investigate; never infer that an upload succeeded.

The Coolify job's command timeout is managed on the application scheduled-task
record, not by this script. Review that as a separate setting. The Dec 20 host
archive needed almost 32 minutes on the previous code. The extra streamed
proof check adds a prior-object read, so 45 minutes is a candidate, not proven
headroom. Reassess against bounded historical timing and the one-hour
schedule separation. Do not increase it before verified retention is deployed and both
runners are confirmed on the safe path: the existing shorter run may currently
stop before entering the old pruning logic. After any approved timeout change,
read back the configured value and confirm the next normal run completes and
records its own verification. Keep all other schedule fields unchanged.
