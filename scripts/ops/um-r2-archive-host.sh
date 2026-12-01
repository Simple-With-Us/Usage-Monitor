#!/usr/bin/env bash
# Run the weekly R2 archive in a container of its own, so an app-container
# replacement cannot kill it.
#
# Why this exists (UM-1685, after UM-1683).  The archive used to run as
# `docker exec` INTO the app container:
#
#   flock -n /var/lock/um-r2-weekly-archive.lock -c \
#     "docker exec <app-container> node /app/scripts/ops/r2-weekly-archive.mjs"
#
# A deploy replaces that container, and a container replacement SIGKILLs
# everything running inside it.  So every deploy during the Saturday window
# killed the weekly DR copy, and a SIGKILL skips the script's cleanup, which
# left an 8.5 GB snapshot in its work directory on the root filesystem.  The
# reclaim fix (PR #2105) makes that leak cheap; this makes the kill itself
# stop happening.
#
# This wrapper starts a SEPARATE container instead.  Coolify replaces the app
# container and never touches this one, so an in-flight archive survives a
# deploy.  The separate container gets:
#
#   * the data volume, from the app container's own mount configuration
#     (--volumes-from), so the archive sees the same /data the app writes;
#   * the image the app container is running right now;
#   * the app container's own environment, read through a PIPE.
#
# On the credential, because it is the part that has to be right.  The archive
# resolves its R2 keys through the SAME Infisical binding the app uses, and it
# resolves them with the SAME script (scripts/ops/r2-weekly-archive.mjs and
# scripts/infisical-run.mjs) in the SAME image, so this wrapper introduces no
# new consumer and no new binding: the archive already used exactly this
# identity when it ran inside the app container.  It is the app's own
# bootstrap service token, which is the standing exception in the owner's
# credential policy of 2026-11-11.
#
# The environment is checked before anything starts, so the "approved source"
# rule is enforced by the code rather than by a comment:
#
#   * the scoped Infisical client pair and the project id must be present;
#   * a legacy automation token must NOT be present.
#
# And the environment is moved by PIPE, never by a variable in a command line
# and never by a file: a value in a command line is in the process list, and a
# file is a credential on disk.
set -euo pipefail

APP_CONTAINER="${UM_APP_CONTAINER:-yagelvqux9e8l1kztif7bf2o}"
ARCHIVE_SCRIPT="${UM_R2_ARCHIVE_SCRIPT:-/app/scripts/ops/r2-weekly-archive.mjs}"
ARCHIVE_LABEL="${UM_R2_ARCHIVE_LABEL:-um-r2-archive}"

# The image the app container is running right now.  Resolving it per run
# means the archive always uses the image that is actually live, and a deploy
# that swaps the image does not change what the archive runs.
archive_image() {
  docker inspect "$1" --format '{{.Image}}'
}

# The app container's environment, one NAME=VALUE per line, exactly as docker
# holds it.  Read, not copied: the caller pipes it straight into the new
# container.
archive_env() {
  docker inspect "$1" --format '{{range .Config.Env}}{{println .}}{{end}}'
}

# Check that the environment carries the identity the archive needs, and that
# it does not carry a legacy automation token.  It reads the environment from
# stdin and writes NOTHING, so the values never reach a variable, a command
# line or a file.  Only names are reported, on stderr.
#
# Exit 0 when the environment is usable, 3 when it is not.
check_archive_env() {
  awk '
    /^INFISICAL_CLIENT_ID=/ { cid = 1 }
    /^INFISICAL_CLIENT_SECRET=/ { sec = 1 }
    /^INFISICAL_UM_PROJECT_ID=/ { pid = 1 }
    /^INFISICAL_TOKEN=/ || /^INFISICAL_AUTOMATION_TOKEN=/ { legacy = 1 }
    END {
      if (!cid) print "[um-r2-archive] the app container has no INFISICAL_CLIENT_ID" > "/dev/stderr"
      if (!sec) print "[um-r2-archive] the app container has no INFISICAL_CLIENT_SECRET" > "/dev/stderr"
      if (!pid) print "[um-r2-archive] the app container has no INFISICAL_UM_PROJECT_ID" > "/dev/stderr"
      if (legacy) print "[um-r2-archive] the app container carries a legacy Infisical automation token" > "/dev/stderr"
      exit (cid && sec && pid && !legacy) ? 0 : 3
    }
  '
}

if [ "${UM_R2_ARCHIVE_LIB_ONLY:-0}" = "1" ]; then
  return 0 2>/dev/null || exit 0
fi

main() {
  local container image name
  container="$APP_CONTAINER"
  image="${UM_R2_ARCHIVE_IMAGE:-}"
  if [ -z "$image" ]; then
    image="$(archive_image "$container")"
  fi
  if [ -z "$image" ]; then
    echo "[um-r2-archive] FAIL could not resolve the image of $container" >&2
    return 1
  fi

  # Check the environment BEFORE starting anything.  A container started with
  # an empty environment would fail late, inside the archive, with an error
  # that looks like a credential problem rather than a wrapper problem.
  if ! archive_env "$container" | check_archive_env; then
    echo "[um-r2-archive] FAIL the app container's environment is not usable for the archive" >&2
    return 1
  fi

  # A unique name per run, so a leftover container from a killed run cannot
  # block the next one, and so a stale one is easy to find.
  name="${ARCHIVE_LABEL}-$$"

  echo "[um-r2-archive] starting a detached archive container (image $image) at $(date -u +%Y-%m-%dT%H:%M:%SZ)"
  # `docker run` returns the container's exit code, so the cron records the
  # archive's own result.  --no-healthcheck because the image's healthcheck
  # asks whether the APP is serving HTTP, and this container runs the archive
  # script, not the app.
  archive_env "$container" \
    | docker run --rm --name "$name" \
        --no-healthcheck \
        --volumes-from "$container" \
        --env-file /dev/stdin \
        --entrypoint node \
        "$image" "$ARCHIVE_SCRIPT" "$@"
}

main "$@"
