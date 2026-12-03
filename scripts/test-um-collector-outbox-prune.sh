#!/usr/bin/env bash
# Offline checks for scripts/ops/um-collector-outbox-prune.sh.
#
# The wrapper runs the sweep with the state root and the checkpoint root it is
# given.  It never reads the collector environment file, because that file
# holds credentials the sweep has no use for, and it refuses to run at all
# without the paths it needs.
#
# No network, no collector, no Sentry: a fake node records the arguments.
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
WRAPPER="$ROOT/scripts/ops/um-collector-outbox-prune.sh"

fail() { printf 'FAIL %s\n' "$*" >&2; exit 1; }

bash -n "$WRAPPER" || fail "bash -n wrapper"

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
mkdir -p "$TMP/collectors/scripts" "$TMP/state" "$TMP/checkpoints"

# The paths are required: a sweep without them would read the wrong tree.
for missing in UM_COLLECTORS_DIR UM_COLLECTOR_SENTRY_STATE_DIR; do
  if env -u "$missing" \
      UM_COLLECTORS_DIR="$TMP/collectors" \
      UM_COLLECTOR_SENTRY_STATE_DIR="$TMP/state" \
      bash "$WRAPPER" >/dev/null 2>&1; then
    fail "$missing is not required"
  fi
done

# The wrapper passes the roots and the sweep through to the sweep.
cat > "$TMP/node" <<'SH'
#!/bin/sh
printf '%s\n' "$@"
SH
chmod +x "$TMP/node"

out="$(UM_NODE="$TMP/node" \
  UM_COLLECTORS_DIR="$TMP/collectors" \
  UM_COLLECTOR_SENTRY_STATE_DIR="$TMP/state" \
  UM_COLLECTOR_CHECKPOINT_ROOT="$TMP/checkpoints" \
  bash "$WRAPPER" --dry-run 2>&1)" || fail "the wrapper must run"

printf '%s\n' "$out" | grep -qx -- "$TMP/collectors/scripts/prune-collector-sentry-outboxes.mjs" \
  || fail "the sweep is not the installed collector's sweep"
printf '%s\n' "$out" | grep -qx -- "--state-root" || fail "the state root is not passed"
printf '%s\n' "$out" | grep -qx -- "$TMP/state" || fail "the state root is not the one given"
printf '%s\n' "$out" | grep -qx -- "--checkpoint-root" || fail "the checkpoint root is not passed"
printf '%s\n' "$out" | grep -qx -- "$TMP/checkpoints" || fail "the checkpoint root is not the one given"
printf '%s\n' "$out" | grep -qx -- "--dry-run" || fail "the caller's arguments are not passed"

# The collector environment file holds credentials the sweep has no use for, so
# the wrapper must not read it.
grep -q 'usage-monitor.env' "$WRAPPER" && fail "the wrapper reads the collector environment file"

echo "ok  collector outbox prune wrapper offline checks"
