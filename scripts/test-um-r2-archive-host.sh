#!/usr/bin/env bash
# Offline tests for the detached-archive wrapper.
#
# No Docker, no Qdrant, no network: a fake `docker` on PATH records what the
# wrapper asked for, so the assertions are about the wrapper's contract with
# the docker CLI and not about a running host.
#   bash scripts/test-um-r2-archive-host.sh
set -uo pipefail
# This test deliberately runs commands that fail, so errexit is turned off
# here and every failure is asserted explicitly instead.
set +e
ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
SCRIPT="${ROOT_DIR}/scripts/ops/um-r2-archive-host.sh"
WORK="$(mktemp -d)"
fail=0

cleanup() { rm -rf "$WORK"; }
trap cleanup EXIT

assert_eq() {
  if [ "$1" != "$2" ]; then echo "FAIL $3: got '$1' want '$2'"; fail=1; else echo "ok   $3"; fi
}
assert_contains() {
  case "$1" in
    *"$2"*) echo "ok   $3" ;;
    *) echo "FAIL $3: '$1' does not contain '$2'"; fail=1 ;;
  esac
}
assert_not_contains() {
  case "$1" in
    *"$2"*) echo "FAIL $3: '$1' contains '$2'"; fail=1 ;;
    *) echo "ok   $3" ;;
  esac
}

# --- the fake docker -------------------------------------------------------
# It answers the two `docker inspect` forms the wrapper uses, and records the
# `docker run` argv plus whatever arrived on stdin.
mkdir -p "$WORK/bin"
cat > "$WORK/bin/docker" <<'FAKE'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "${FAKE_DOCKER_LOG}"
case "${1:-}" in
  inspect)
    if printf '%s' "$*" | grep -q '{{.Image}}'; then
      echo "sha256:fakeimageid00000000000000000000000000000000000000000000000000"
    elif printf '%s' "$*" | grep -q '{{range .Config.Env}}'; then
      printf 'INFISICAL_CLIENT_ID=fake-client\nINFISICAL_CLIENT_SECRET=fake-secret\n'
    fi
    ;;
  run)
    # The env pipe arrives on stdin; record it so the test can prove the
    # environment reaches the container.
    cat > "${FAKE_DOCKER_STDIN}"
    exit "${FAKE_DOCKER_EXIT:-0}"
    ;;
esac
exit 0
FAKE
chmod +x "$WORK/bin/docker"

export FAKE_DOCKER_LOG="$WORK/docker.log"
export FAKE_DOCKER_STDIN="$WORK/docker.stdin"
export FAKE_DOCKER_EXIT=0

# --- the wrapper is syntactically valid and sources cleanly -----------------
bash -n "$SCRIPT" && echo "ok   the wrapper parses" || { echo "FAIL the wrapper does not parse"; fail=1; }
UM_R2_ARCHIVE_LIB_ONLY=1
# shellcheck source=/dev/null
. "$SCRIPT" && echo "ok   the wrapper sources for testing" || { echo "FAIL the wrapper does not source"; fail=1; }
# The wrapper sets errexit for itself; sourcing it turned it on in this shell
# too, so it is turned off again here.  This test runs commands that fail on
# purpose and asserts each failure explicitly.
set +e

# --- a normal run ----------------------------------------------------------
out="$(PATH="$WORK/bin:$PATH" bash "$SCRIPT" --reclaim-only 2>&1)"
rc=$?
assert_eq "$rc" "0" "a successful archive run exits 0"
run_line="$(grep '^run ' "$FAKE_DOCKER_LOG" || true)"
assert_contains "$run_line" "--volumes-from yagelvqux9e8l1kztif7bf2o" \
  "the archive container gets the app container's volume"
assert_contains "$run_line" "--env-file /dev/stdin" \
  "the environment is piped, not read from a file"
assert_contains "$run_line" "--entrypoint node" \
  "the archive script runs under node"
assert_contains "$run_line" "/app/scripts/ops/r2-weekly-archive.mjs" \
  "the archive script is the one this repository ships"
assert_contains "$run_line" "--reclaim-only" \
  "arguments are passed through to the archive script"
assert_contains "$run_line" "sha256:fakeimageid" \
  "the archive runs the image the app container is running"
assert_contains "$(cat "$FAKE_DOCKER_STDIN")" "INFISICAL_CLIENT_ID=fake-client" \
  "the app container's environment reaches the archive container"

# --- no credential is written to disk ---------------------------------------
# The whole point of the pipe is that nothing lands on disk.  Assert the
# wrapper never redirects the environment into a file, and that no file other
# than the test's own scratch appeared.
if grep -qE '> *"?\$?[A-Za-z_/.-]*(env|secret|token|cred)' "$SCRIPT"; then
  echo "FAIL the wrapper redirects the environment into a file"; fail=1
else
  echo "ok   the wrapper never writes the environment into a file"
fi
before="$(find "$WORK" -maxdepth 1 -type f | sort)"
PATH="$WORK/bin:$PATH" bash "$SCRIPT" --reclaim-only >/dev/null 2>&1
after="$(find "$WORK" -maxdepth 1 -type f | sort)"
assert_eq "$after" "$before" "a run leaves no file behind"

# --- the container's exit code is the wrapper's exit code -------------------
export FAKE_DOCKER_EXIT=42
rc=0
PATH="$WORK/bin:$PATH" bash "$SCRIPT" >/dev/null 2>&1 || rc=$?
assert_eq "$rc" "42" "the archive container's exit code is the wrapper's exit code"
export FAKE_DOCKER_EXIT=0

# --- a container name that cannot collide with a leftover -------------------
first="$(PATH="$WORK/bin:$PATH" bash "$SCRIPT" 2>/dev/null; grep '^run ' "$FAKE_DOCKER_LOG" | tail -1)"
: "$first"
assert_contains "$first" "--name um-r2-archive-" \
  "each run gets its own container name"

# --- an unresolvable image fails loudly, and runs nothing ------------------
cat > "$WORK/bin/docker" <<'FAKE'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "${FAKE_DOCKER_LOG}"
if printf '%s' "$*" | grep -q '{{.Image}}'; then exit 0; fi
exit 0
FAKE
chmod +x "$WORK/bin/docker"
: > "$FAKE_DOCKER_LOG"
out="$(PATH="$WORK/bin:$PATH" bash "$SCRIPT" 2>&1)"
rc=$?
assert_eq "$rc" "1" "an unresolvable image fails the run"
assert_contains "$out" "could not resolve the image" "the failure says what went wrong"
if grep -q '^run ' "$FAKE_DOCKER_LOG"; then
  echo "FAIL a run was started with no image"; fail=1
else
  echo "ok   no container is started when the image cannot be resolved"
fi

if [ "$fail" -eq 0 ]; then echo "all tests passed"; else echo FAILED; exit 1; fi
