#!/usr/bin/env bash
# Deterministic runner for the Muse usage collector cron job.
#
# Replaces the agent-interpreted cron body for the muse-usage-collector job.
# It performs the dedicated checkout update and the collector run, then
# classifies THIS run's own log segment against the collector's known
# outcomes and prints exactly one verdict as its first line:
#
#   VERDICT SILENT   healthy run -- relay nothing
#   VERDICT BLOCKED  anything else; the failure class is named on the lines
#                    that follow -- never a silent pass
#
# The healthy outcomes, from scripts/muse-usage-collector.mjs:
#   1. an "ingest ack:" line with "rejected":0 (changed readings posted as
#      measurements, or unchanged readings posted as confirmations)
#   2. "no material change since last post; skipping ingest" (no ack line)
#   3. "no quota windows found; exiting without an ingest call" (empty
#      parse; nothing confirmable, not a failure by itself)
#
# Failure classes: checkout update failed, runner or collector missing from
# the checkout, status binary missing, key file missing, collector timed
# out, collector exit non-zero (sub-classed by the stage in the collector's
# own failure line: config / collect / ingest), rejected > 0 in an ack,
# an authentication marker (401 / unauthorized) in the run segment, and
# unrecognized output.
#
# Note on the 401 class: the collector never prints upstream error text
# (its failure line carries only the stage), so an ingest authentication
# failure surfaces as stage=ingest; the explicit 401 scan below is a
# belt-and-braces check on the segment.
#
# Phase 1 updates the checkout, then re-execs this script from the updated
# tree, so the code that runs is always the checked-in copy.
#
# Path overrides (used by offline tests only; the cron job sets none):
#   MUSE_RUNNER_CHECKOUT, MUSE_RUNNER_LOG, MUSE_RUNNER_STATUS_BIN,
#   MUSE_RUNNER_KEYS_FILE
set -u

CHECKOUT="${MUSE_RUNNER_CHECKOUT:-/home/hatch/workspace/sot-usage-monitor-collector}"
COLLECTOR="scripts/muse-usage-collector.mjs"
RUNNER="scripts/muse-usage-collector-run.sh"
LOG_FILE="${MUSE_RUNNER_LOG:-${HOME}/.config/muse-usage-collector.log}"
STATUS_BIN="${MUSE_RUNNER_STATUS_BIN:-/opt/hatch/bin/subscription-status}"
KEYS_FILE="${MUSE_RUNNER_KEYS_FILE:-${HOME}/.secrets/global-api-keys}"

blocked() {
  printf 'VERDICT BLOCKED\n'
  printf '%s\n' "$1"
  exit 0
}

# ---- Phase 1: update the dedicated checkout to latest main. ----
if [ "${MUSE_COLLECTOR_RUN_PHASE:-}" != "2" ]; then
  if [ ! -d "$CHECKOUT/.git" ]; then
    blocked "Muse usage collector: the dedicated checkout is missing at ${CHECKOUT}.  The collector did not run."
  fi
  if ! timeout 180 git -C "$CHECKOUT" fetch -q origin main; then
    blocked "Muse usage collector: the checkout update failed at git fetch origin main.  The collector did not run."
  fi
  if ! git -C "$CHECKOUT" reset -q --hard origin/main; then
    blocked "Muse usage collector: the checkout update failed at git reset --hard origin/main.  The collector did not run."
  fi
  if [ ! -f "$CHECKOUT/$RUNNER" ]; then
    blocked "Muse usage collector: the runner script is missing from the updated checkout.  The collector did not run."
  fi
  MUSE_COLLECTOR_RUN_PHASE=2 exec bash "$CHECKOUT/$RUNNER"
fi

# ---- Phase 2: preflight, run the collector, classify the log segment. ----
if [ ! -x "$STATUS_BIN" ]; then
  blocked "Muse usage collector: the subscription-status binary is missing or not executable at ${STATUS_BIN}.  The collector did not run."
fi
if [ ! -f "$CHECKOUT/$COLLECTOR" ]; then
  blocked "Muse usage collector: the collector script is missing from the checkout.  The collector did not run."
fi
if [ ! -f "$KEYS_FILE" ]; then
  blocked "Muse usage collector: the ingest key file is missing, so the collector cannot authenticate.  The collector did not run."
fi

mkdir -p "$(dirname "$LOG_FILE")"
touch "$LOG_FILE"
offset=$(stat -c %s "$LOG_FILE")

(
  cd "$CHECKOUT" || exit 97
  export SUBSCRIPTION_STATUS_BIN="$STATUS_BIN"
  set -a
  # shellcheck disable=SC1091
  . "$KEYS_FILE"
  set +a
  timeout 600 node "$COLLECTOR"
) >> "$LOG_FILE" 2>&1
collector_rc=$?

size=$(stat -c %s "$LOG_FILE")
if [ "$size" -lt "$offset" ]; then
  offset=0
fi
segment=$(tail -c "+$((offset + 1))" "$LOG_FILE")

evidence() {
  printf '%s\n' "$segment" | grep -E 'ingest ack:|collector failed' | tail -n 3
}

if [ "$collector_rc" -eq 124 ]; then
  blocked "Muse usage collector: the collector timed out after 600 seconds (failure class: timeout)."
fi

if [ "$collector_rc" -ne 0 ]; then
  failure_line=$(printf '%s\n' "$segment" | grep -E 'collector failed \(stage=[a-z]+\)' | tail -n 1)
  stage=$(printf '%s' "$failure_line" | sed -n 's/.*stage=\([a-z]*\).*/\1/p')
  case "$stage" in
    config) class_text="config -- the status binary path was not supplied to the collector" ;;
    collect) class_text="collect -- the status CLI run or the reading parse failed" ;;
    ingest) class_text="ingest -- the ingest post was refused or failed, which includes an authentication rejection and an ack with rejected events" ;;
    *) class_text="exit ${collector_rc} with no stage line from the collector" ;;
  esac
  printf 'VERDICT BLOCKED\n'
  printf 'Muse usage collector: the collector exited %s (failure class: %s).  Lines from this run:\n' "$collector_rc" "$class_text"
  evidence
  exit 0
fi

if printf '%s\n' "$segment" | grep -Eq '"rejected":[[:space:]]*[1-9]'; then
  printf 'VERDICT BLOCKED\n'
  printf 'Muse usage collector: the ingest ack reports rejected events (failure class: rejected).  Lines from this run:\n'
  evidence
  exit 0
fi

if printf '%s\n' "$segment" | grep -Eq '(^|[^0-9])401([^0-9]|$)|[Uu]nauthorized'; then
  printf 'VERDICT BLOCKED\n'
  printf 'Muse usage collector: an authentication marker (401 / unauthorized) appears in this run (failure class: authentication).  Lines from this run:\n'
  evidence
  exit 0
fi

if printf '%s\n' "$segment" | grep -Fq 'ingest ack:' \
  && printf '%s\n' "$segment" | grep -F 'ingest ack:' | grep -q '"rejected":0'; then
  printf 'VERDICT SILENT\n'
  exit 0
fi
if printf '%s\n' "$segment" | grep -Fq 'no material change since last post; skipping ingest'; then
  printf 'VERDICT SILENT\n'
  exit 0
fi
if printf '%s\n' "$segment" | grep -Fq 'no quota windows found; exiting without an ingest call'; then
  printf 'VERDICT SILENT\n'
  exit 0
fi

printf 'VERDICT BLOCKED\n'
printf 'Muse usage collector: the run exited 0 but its output matches no known healthy outcome (failure class: unrecognized output).  Last lines of this run:\n'
printf '%s\n' "$segment" | tail -n 5
exit 0
