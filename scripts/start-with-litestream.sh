#!/usr/bin/env bash
# Render startCommand entrypoint. Replaces the raw
# "node scripts/migrate-safe.mjs && npm start" tail with an opt-in wrapper:
#
#   - LITESTREAM_S3_* unset (default): create and integrity-check a bounded
#     local backup of an existing DB, run migrate-safe, then exec npm start.
#     `exec` makes npm start PID 1 so it receives Render's SIGTERM directly
#     instead of a wrapper shell swallowing it.
#   - LITESTREAM_S3_* all set AND bin/litestream present (see
#     scripts/fetch-litestream.sh): restore from R2 if the disk has no DB yet
#     (fresh disk / disaster recovery), run migrate-safe, then exec litestream
#     as PID 1 with npm start as its supervised child (-exec), so every write
#     to /data/prod.db is continuously replicated to R2.
#
# Partial replication configuration, a configured replica with no verified
# binary, or LITESTREAM_REQUIRED=true without an active replica is a startup
# error. This prevents a deploy from silently running without its intended
# backup path.
#
# A read-only Prisma schema diff skips the expensive pre-migration snapshot only
# when the database is already in sync.  Schema drift or a failed diff still
# requires the verified backup before migrate-safe.mjs can change the database.
# Both checks run against the post-restore (or existing) database file.
#
# Uses `exec` for the final process in each branch so it becomes PID 1 (or
# litestream's supervised child) and receives Render's SIGTERM directly for
# graceful shutdown — no wrapper shell left holding the signal.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
LITESTREAM_BIN="${LITESTREAM_BIN_PATH:-${REPO_ROOT}/bin/litestream}"
LITESTREAM_CONFIG="${REPO_ROOT}/litestream.yml"
DB_PATH="/data/prod.db"
export APP_STARTUP_WRAPPER="start-with-litestream-v2"
# Never trust a deploy-provided supervisor claim.  It is set only below after
# this wrapper starts the R2 watcher for this process.
unset LITESTREAM_R2_SUPERVISOR_ACTIVE LITESTREAM_R2_SUPERVISOR_PID

log() {
  echo "[start-with-litestream] $*"
}

# Normalize AWS_* unified secret names into LITESTREAM_S3_* for litestream.yml expansion
: "${LITESTREAM_S3_BUCKET:=${AWS_S3_BUCKET_NAME:-}}"
: "${LITESTREAM_S3_ENDPOINT:=${AWS_S3_ENDPOINT:-}}"
: "${LITESTREAM_S3_REGION:=${AWS_REGION:-auto}}"
: "${LITESTREAM_S3_ACCESS_KEY_ID:=${AWS_ACCESS_KEY_ID:-}}"
: "${LITESTREAM_S3_SECRET_ACCESS_KEY:=${AWS_SECRET_ACCESS_KEY:-}}"
export LITESTREAM_S3_BUCKET LITESTREAM_S3_ENDPOINT LITESTREAM_S3_REGION LITESTREAM_S3_ACCESS_KEY_ID LITESTREAM_S3_SECRET_ACCESS_KEY

REQUIRED_KEYS=(
  LITESTREAM_S3_BUCKET
  LITESTREAM_S3_ENDPOINT
  LITESTREAM_S3_ACCESS_KEY_ID
  LITESTREAM_S3_SECRET_ACCESS_KEY
)

case "${LITESTREAM_REQUIRED:-false}" in
  true|false) ;;
  *)
    log "ERROR: LITESTREAM_REQUIRED must be exactly true or false."
    exit 1
    ;;
esac

configured_keys=0
for key in "${REQUIRED_KEYS[@]}"; do
  if [[ -n "${!key:-}" ]]; then
    configured_keys=$((configured_keys + 1))
  fi
done

if (( configured_keys > 0 && configured_keys < ${#REQUIRED_KEYS[@]} )); then
  log "ERROR: Litestream is partially configured (${configured_keys}/${#REQUIRED_KEYS[@]} required values set)."
  log "Set all bucket/endpoint/access-key-id/secret-access-key values together, or unset all four."
  exit 1
fi

# Cloudflare R2 free-tier kill switch applies ONLY when the replica endpoint is
# R2. Production primary is Backblaze B2 (jays-usage-monitor-eu, 2026-08-07);
# R2 is historic freeze and must not gate B2 replication.
litestream_endpoint_is_r2=false
litestream_endpoint_is_b2=false
endpoint_lc="$(printf '%s' "${LITESTREAM_S3_ENDPOINT:-}" | tr '[:upper:]' '[:lower:]')"
if [[ "${endpoint_lc}" == *"r2.cloudflarestorage.com"* || "${endpoint_lc}" == *".r2.cloudflare.com"* ]]; then
  litestream_endpoint_is_r2=true
fi
if [[ "${endpoint_lc}" == *"backblazeb2.com"* ]]; then
  litestream_endpoint_is_b2=true
fi

# R2 free-tier kill switch. Precedence must match isR2AutoDisabled() in
# src/lib/r2-usage.ts exactly:
#   1. the disable flag FILE wins — an explicit, persisted kill
#   2. otherwise an env-set kill applies UNLESS the auto-resume marker exists
#   3. otherwise replication runs
# The marker exists because an env-sourced kill used to be unclearable: the
# app could only resume by mutating its own process.env, so every restart
# re-injected the variable from deploy config and undid it.
r2_free_tier_kill=false
if [[ -f "/data/r2-disabled-70pct.flag" ]]; then
  r2_free_tier_kill=true
elif [[ "${LITESTREAM_EMERGENCY_DISABLE:-false}" == "true" || "${R2_WRITES_DISABLED:-false}" == "true" ]]; then
  if [[ -f "/data/r2-auto-resumed.flag" ]]; then
    log "R2 kill switch is set in the environment, but /data/r2-auto-resumed.flag records an auto-resume — honouring the resume. Remove the stale env vars."
  else
    r2_free_tier_kill=true
  fi
fi

litestream_enabled=false
if (( configured_keys == ${#REQUIRED_KEYS[@]} )); then
  if [[ ! -x "${LITESTREAM_BIN}" ]]; then
    log "ERROR: Litestream is configured but the verified binary is unavailable at ${LITESTREAM_BIN}."
    exit 1
  fi
  litestream_enabled=true
  if [[ "${r2_free_tier_kill}" == "true" && "${litestream_endpoint_is_r2}" == "true" ]]; then
    log "WARNING: Litestream replication disabled via R2 free-tier kill switch (70% threshold)."
    log "Delete /data/r2-disabled-70pct.flag and clear LITESTREAM_EMERGENCY_DISABLE to resume after pruning R2."
    log "Prefer switching LITESTREAM_S3_* to Backblaze B2 (jays-usage-monitor-eu) — R2 kill does not apply to B2."
    litestream_enabled=false
  elif [[ "${r2_free_tier_kill}" == "true" && "${litestream_endpoint_is_b2}" == "true" ]]; then
    log "R2 free-tier kill switch is set, but Litestream endpoint is Backblaze B2 — leaving replication ENABLED."
  elif [[ "${r2_free_tier_kill}" == "true" && "${litestream_endpoint_is_r2}" != "true" ]]; then
    log "R2 free-tier kill switch is set, but Litestream endpoint is not R2 — leaving replication ENABLED."
  fi
elif [[ "${LITESTREAM_REQUIRED:-false}" == "true" ]]; then
  log "ERROR: LITESTREAM_REQUIRED=true but no replica credentials are configured."
  exit 1
fi

if [[ "${STARTUP_PREFLIGHT_ONLY:-false}" == "true" ]]; then
  log "preflight OK (replication ${litestream_enabled}; r2_endpoint=${litestream_endpoint_is_r2}; r2_kill=${r2_free_tier_kill})."
  exit 0
fi

# Datadog APM is opt-in (existing fleet vars only).  A start with no DD_* vars
# runs dark.  Partial keys, or DD_REQUIRE=1 without DD_SERVICE, refuse to boot
# instead of running half-blind.  DD_TRACE_ENABLED=false is the
# throwaway-container opt-out.
dd_opted_out=false
dd_required=false
# Trim and lowercase guard inputs to match the TypeScript reference in
# src/lib/datadog-options.ts (nonEmptyEnv, isTruthyEnv, isFalsyEnv).  Padded or
# mixed-case values must behave identically in the entrypoint and at runtime,
# and a whitespace-only value must count as unset.
dd_trim() {
  local value="${1:-}"
  value="${value#"${value%%[![:space:]]*}"}"
  value="${value%"${value##*[![:space:]]}"}"
  printf '%s' "${value}"
}
dd_trace_enabled_norm="$(dd_trim "${DD_TRACE_ENABLED:-}")"
case "${dd_trace_enabled_norm,,}" in
  0|false|off|no) dd_opted_out=true ;;
esac
dd_require_norm="$(dd_trim "${DD_REQUIRE:-}")"
case "${dd_require_norm,,}" in
  1|true|yes|on) dd_required=true ;;
esac
dd_service="$(dd_trim "${DD_SERVICE:-}")"
dd_signaled=false
for dd_key in DD_SERVICE DD_ENV DD_AGENT_HOST DD_TRACE_AGENT_PORT DD_API_KEY DD_SITE DD_TRACE_ENABLED DD_TRACE_SAMPLE_RATE; do
  if [[ -n "$(dd_trim "${!dd_key:-}")" ]]; then
    dd_signaled=true
    break
  fi
done
if [[ "${dd_opted_out}" != "true" ]]; then
  if [[ -z "${dd_service}" && ( "${dd_signaled}" == "true" || "${dd_required}" == "true" ) ]]; then
    log "ERROR: Datadog is required (DD_REQUIRE=1) or partially configured but DD_SERVICE is missing."
    log "Reuse the existing fleet DD_* vars. Do not invent secrets. DD_REQUIRE=1 keeps the fail-closed guard; DD_TRACE_ENABLED=false opts a throwaway container out."
    exit 1
  fi
  if [[ -n "${dd_service}" ]]; then
    case " ${NODE_OPTIONS:-} " in
      *" --require dd-trace/init "*|*" --require dd-trace/init") ;;
      *)
        export NODE_OPTIONS="${NODE_OPTIONS:+${NODE_OPTIONS} }--require dd-trace/init"
        ;;
    esac
  fi
fi

if [[ "${litestream_enabled}" == "true" ]]; then
  export LITESTREAM_ACTIVE=true
  # Side-channel path consumed by getBackupRuntimeStatus. Coolify/Infisical
  # may also set this; default so /api/ready never stays env_active_unverified
  # when replication is actually on.
  export LITESTREAM_REPLICA_STATUS_PATH="${LITESTREAM_REPLICA_STATUS_PATH:-/data/.litestream-replica-status.json}"
  log "replication ENABLED (LITESTREAM_S3_* set, bin/litestream present, r2=${litestream_endpoint_is_r2}, b2=${litestream_endpoint_is_b2})."
  log "replica status path: ${LITESTREAM_REPLICA_STATUS_PATH}"

  if [[ ! -f "${DB_PATH}" ]]; then
    log "no local DB at ${DB_PATH} — attempting restore from replica (no-op if none exists yet)."
    "${LITESTREAM_BIN}" restore -config "${LITESTREAM_CONFIG}" -if-db-not-exists -if-replica-exists "${DB_PATH}"
  else
    log "local DB already present at ${DB_PATH} — skipping restore."
  fi
else
  export LITESTREAM_ACTIVE=false
  log "replication DISABLED (set LITESTREAM_S3_BUCKET, LITESTREAM_S3_ENDPOINT,"
  log "LITESTREAM_S3_ACCESS_KEY_ID, LITESTREAM_S3_SECRET_ACCESS_KEY to enable — see docs/litestream.md)."
fi

# Background LTX tip probe → status file for /api/ready. Must run under the
# same Infisical-injected env as litestream (Coolify). Host timers are optional.
start_replica_heartbeat() {
  local heartbeat="${REPO_ROOT}/scripts/replica-status-heartbeat.sh"
  if [[ ! -x "${heartbeat}" ]]; then
    if [[ -f "${heartbeat}" ]]; then
      chmod +x "${heartbeat}" 2>/dev/null || true
    fi
  fi
  if [[ ! -f "${heartbeat}" ]]; then
    log "WARNING: replica-status-heartbeat.sh missing — /api/ready backup stays env_active_unverified."
    return 0
  fi
  # One immediate write so readiness is green before the first 10m tick.
  bash "${heartbeat}" --once || log "WARNING: initial replica heartbeat failed (will retry in loop)."
  bash "${heartbeat}" &
  REPLICA_HEARTBEAT_PID=$!
  log "replica heartbeat started pid=${REPLICA_HEARTBEAT_PID}"
}

stop_replica_heartbeat() {
  if [[ -n "${REPLICA_HEARTBEAT_PID:-}" ]] && kill -0 "${REPLICA_HEARTBEAT_PID}" 2>/dev/null; then
    kill "${REPLICA_HEARTBEAT_PID}" 2>/dev/null || true
    wait "${REPLICA_HEARTBEAT_PID}" 2>/dev/null || true
  fi
  REPLICA_HEARTBEAT_PID=""
}

# Keep one idle read-only connection open from here until the container dies
# so the node startup scripts below are never the last READ-WRITE connection to
# close prod.db.  The last read-write closer checkpoints and deletes/resets the
# WAL, and Litestream then writes a full-database snapshot L0 (~4 GB) on its
# next start ("wal truncated by another process").  See
# scripts/sqlite-wal-guard.mjs and docs/litestream.md.  The guard is never
# stopped: after `exec litestream` it stays a child of Litestream and is
# SIGKILLed with the container.  It runs without NODE_OPTIONS (no dd-trace
# preload) and with stdio on /dev/null so it cannot hold a log pipe open.
start_sqlite_wal_guard() {
  if [[ "${litestream_enabled}" != "true" || ! -f "${DB_PATH}" ]]; then
    return 0
  fi
  local ready_file
  ready_file="$(mktemp /tmp/um-sqlite-wal-guard-ready.XXXXXX)"
  rm -f "${ready_file}"
  env -u NODE_OPTIONS node "${REPO_ROOT}/scripts/sqlite-wal-guard.mjs" "${DB_PATH}" "${ready_file}" \
    </dev/null >/dev/null 2>&1 &
  SQLITE_WAL_GUARD_PID=$!
  local waited=0
  while [[ ! -f "${ready_file}" ]] && kill -0 "${SQLITE_WAL_GUARD_PID}" 2>/dev/null && (( waited < 100 )); do
    sleep 0.1
    waited=$((waited + 1))
  done
  if [[ -f "${ready_file}" ]]; then
    log "sqlite WAL guard started pid=${SQLITE_WAL_GUARD_PID}."
  else
    log "WARNING: sqlite WAL guard did not become ready; the next Litestream start may write a full snapshot."
  fi
  rm -f "${ready_file}"
}
start_sqlite_wal_guard

log "Disk space on /data before backup:"
df -h /data || true
du -sh /data/.* 2>/dev/null || true
du -sh /data/* 2>/dev/null || true

if [[ -d "/data/.pre-migration-backups" ]]; then
  log "cleaning up old partial pre-migration backups to prevent disk full errors."
  # Only collect partials older than twice the resolved snapshot deadline: a
  # partial being written by a live snapshot child (possibly in another
  # container sharing this volume) is younger and must survive startup cleanup.
  stale_guard_out=""
  stale_guard_status=0
  stale_guard_out="$(
    node "${REPO_ROOT}/scripts/lib/sqlite-pre-migration-backup-timing.mjs" --guard-minutes
  )" || stale_guard_status=$?
  if (( stale_guard_status != 0 )) || [[ ! "${stale_guard_out}" =~ ^[0-9]+$ ]]; then
    log "ERROR: stale-partial guard could not be computed; stale .partial cleanup is SKIPPED this boot."
  else
    find /data/.pre-migration-backups -maxdepth 1 -type f -name '*.partial' -mmin +"${stale_guard_out}" -delete 2>/dev/null || true
  fi
fi

log "creating and verifying pre-migration SQLite backup when a database exists."
node "${REPO_ROOT}/scripts/backup-sqlite-before-migrate.mjs" --if-schema-changed

# Reclaim the work dirs of archive runs that are gone.  The weekly R2 archive
# runs inside this container, so a container replacement mid-run kills it and
# leaves its multi-GB snapshot in the data volume (UM-1683).  The sweep is safe
# here: a run that is still alive owns its dir, and it never touches one.  It
# needs no credential, so a failed archive cannot stop it from reclaiming.
if [[ -d "/data/.r2-archive-work" ]]; then
  log "reclaiming abandoned R2 archive work dirs."
  node "${REPO_ROOT}/scripts/ops/r2-weekly-archive.mjs" --reclaim-only || \
    log "WARNING: the R2 archive work-dir reclaim did not complete; continuing."
fi


log "checking provider billing links before enforcing uniqueness."
node "${REPO_ROOT}/scripts/audit-subscription-links.mjs"
node "${REPO_ROOT}/scripts/ensure-subscription-link-unique-index.mjs"

node "${REPO_ROOT}/scripts/migrate-safe.mjs"

if [[ "${litestream_enabled}" == "true" && "${litestream_endpoint_is_r2}" == "true" ]]; then
  # R2 path: run litestream as a sibling of npm so the free-tier kill switch can
  # stop replication mid-cycle without taking the app down. A watcher polls the
  # flag every 30s: stop litestream when killed, and RESTART it after the flag
  # is cleared (auto-resume after tip-prune) without requiring a container bounce.
  log "starting litestream replicate (R2) as supervised sibling of npm start."
  LITESTREAM_PID_FILE="$(mktemp /tmp/um-litestream-pid.XXXXXX)"
  start_r2_litestream() {
    "${LITESTREAM_BIN}" replicate -config "${LITESTREAM_CONFIG}" &
    echo $! >"${LITESTREAM_PID_FILE}"
    log "litestream started pid=$(cat "${LITESTREAM_PID_FILE}")"
  }
  stop_r2_litestream() {
    local pid=""
    if [[ -f "${LITESTREAM_PID_FILE}" ]]; then
      pid="$(cat "${LITESTREAM_PID_FILE}" 2>/dev/null || true)"
    fi
    if [[ -n "${pid}" ]] && kill -0 "${pid}" 2>/dev/null; then
      log "stopping litestream pid=${pid}"
      kill "${pid}" 2>/dev/null || true
      wait "${pid}" 2>/dev/null || true
    fi
    : >"${LITESTREAM_PID_FILE}"
  }
  # Same precedence as the boot-time check above and isR2AutoDisabled().
  r2_kill_active() {
    if [[ -f "/data/r2-disabled-70pct.flag" ]]; then return 0; fi
    if [[ "${LITESTREAM_EMERGENCY_DISABLE:-false}" == "true" \
      || "${R2_WRITES_DISABLED:-false}" == "true" ]]; then
      [[ -f "/data/r2-auto-resumed.flag" ]] && return 1
      return 0
    fi
    return 1
  }
  start_replica_heartbeat
  start_r2_litestream
  (
    was_killed=false
    while true; do
      if r2_kill_active; then
        if [[ "${was_killed}" != "true" ]]; then
          log "R2 free-tier kill switch active — stopping litestream."
          stop_r2_litestream
          was_killed=true
        fi
      else
        pid=""
        if [[ -f "${LITESTREAM_PID_FILE}" ]]; then
          pid="$(cat "${LITESTREAM_PID_FILE}" 2>/dev/null || true)"
        fi
        if [[ -z "${pid}" ]] || ! kill -0 "${pid}" 2>/dev/null; then
          if [[ "${was_killed}" == "true" ]]; then
            log "R2 kill cleared — restarting litestream."
          else
            log "litestream not running (unexpected exit) — restarting."
          fi
          start_r2_litestream
          was_killed=false
        fi
      fi
      sleep 30
    done
  ) &
  R2_WATCH_PID=$!
  if kill -0 "${R2_WATCH_PID}" 2>/dev/null; then
    export LITESTREAM_R2_SUPERVISOR_ACTIVE=true
    export LITESTREAM_R2_SUPERVISOR_PID="${R2_WATCH_PID}"
  else
    log "WARNING: R2 watcher did not start; runtime checkpoint handoff is disabled."
  fi
  cleanup_r2_litestream() {
    log "shutting down R2 litestream sibling, watcher, and replica heartbeat."
    kill "${R2_WATCH_PID}" 2>/dev/null || true
    stop_r2_litestream
    stop_replica_heartbeat
    rm -f "${LITESTREAM_PID_FILE}" 2>/dev/null || true
  }
  trap cleanup_r2_litestream SIGTERM SIGINT EXIT
  # npm start as the foreground process (receives container SIGTERM via trap).
  npm start
  app_status=$?
  cleanup_r2_litestream
  trap - SIGTERM SIGINT EXIT
  exit "${app_status}"
fi

if [[ "${litestream_enabled}" == "true" ]]; then
  # Non-R2 (B2 primary): litestream as PID 1 with -exec. Heartbeat runs beside
  # npm under scripts/run-app-with-replica-heartbeat.sh so Infisical env is
  # inherited and /api/ready gets a live LTX side-channel.
  log "starting litestream replicate (non-R2/B2) wrapping app+heartbeat as supervised child."
  exec "${LITESTREAM_BIN}" replicate -config "${LITESTREAM_CONFIG}" \
    -exec "bash ${REPO_ROOT}/scripts/run-app-with-replica-heartbeat.sh"
fi

exec npm start
