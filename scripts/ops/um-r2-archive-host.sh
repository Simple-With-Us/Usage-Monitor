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
#   * the app container's own environment, PIPED rather than written to disk.
#     The archive needs the same Infisical bootstrap identity the app uses to
#     resolve its R2 keys, and a credential file is a credential on disk.
#
# It runs the SAME image as the app, so the archive script, the Infisical
# runner and the Node runtime are the ones the app was built and tested with.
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
  # A unique name per run, so a leftover container from a killed run cannot
  # block the next one, and so a stale one is easy to find.
  name="${ARCHIVE_LABEL}-$$"

  echo "[um-r2-archive] starting a detached archive container (image $image) at $(date -u +%Y-%m-%dT%H:%M:%SZ)"
  # `docker run` returns the container's exit code, so the cron records the
  # archive's own result.
  archive_env "$container" \
    | docker run --rm --name "$name" \
        --volumes-from "$container" \
        --env-file /dev/stdin \
        --entrypoint node \
        "$image" "$ARCHIVE_SCRIPT" "$@"
}

main "$@"
