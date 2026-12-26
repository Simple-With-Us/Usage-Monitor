#!/usr/bin/env bash
# Offline checks for scripts/sync-mac-claude-transcripts.sh (UM-1714).
#
# The real script runs with the real rsync.  Only `ssh` is a stand-in: it runs
# the remote command in a folder that plays the Mac.  No network, no Mac.
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PULL="${UM_TEST_PULL:-$ROOT/scripts/sync-mac-claude-transcripts.sh}"

fail() { printf 'FAIL %s\n' "$*" >&2; exit 1; }
for tool in rsync flock timeout; do
  command -v "$tool" >/dev/null || { echo "SKIP: $tool is not installed, and the pull only runs on the server"; exit 0; }
done
bash -n "$PULL" || fail "bash -n"

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
HERE_ID=11111111-2222-4333-8444-555555555555
AWAY_ID=99999999-2222-4333-8444-555555555555

mkdir -p "$TMP/bin"
cat > "$TMP/bin/ssh" <<'SH'
#!/bin/sh
# Drops the options and the host, then runs the rest where the Mac's home is.
while [ "${1#-}" != "$1" ]; do
  case "$1" in -o|-l) shift 2 ;; *) shift ;; esac
done
shift
echo "$*" >> "$FAKE_LOG"
case "$*" in *"--server"*) sleep "${FAKE_SLOW:-0}" ;; esac
[ -z "${FAKE_REFUSE:-}" ] || { echo "Connection reset by peer" >&2; exit 255; }
cd "$FAKE_MAC" && exec sh -c "$*"
SH
chmod +x "$TMP/bin/ssh"

line() { printf '{"sessionId":"%s"}\n' "$1"; }
setup() {
  rm -rf "$TMP/mac" "$TMP/own" "$TMP/run"
  local mac="$TMP/mac/.claude/projects"
  mkdir -p "$mac/-Users-me-app/chat/subagents" "$mac/ssh-$HERE_ID/$HERE_ID/subagents" "$mac/ssh-$AWAY_ID" \
    "$mac/ssh-notes" "$TMP/own/-srv-app" "$TMP/own/notes" "$TMP/run"
  line mac > "$mac/-Users-me-app/chat.jsonl"
  line mac-child > "$mac/-Users-me-app/chat/subagents/agent-a b.jsonl"
  line old > "$mac/-Users-me-app/old.jsonl"
  touch -d '30 days ago' "$mac/-Users-me-app/old.jsonl"
  line here > "$mac/ssh-$HERE_ID/$HERE_ID.jsonl"
  line here-child > "$mac/ssh-$HERE_ID/$HERE_ID/subagents/agent-b.jsonl"
  line away > "$mac/ssh-$AWAY_ID/$AWAY_ID.jsonl"
  line notes > "$mac/ssh-notes/notes.jsonl"
  line here > "$TMP/own/-srv-app/$HERE_ID.jsonl"
  line notes > "$TMP/own/notes/notes.jsonl"
  : > "$TMP/ssh.log"
}
DEST="$TMP/run/copy"
pull() {
  env PATH="$TMP/bin:$PATH" FAKE_MAC="$TMP/mac" FAKE_LOG="$TMP/ssh.log" UM_MAC_CLAUDE_HOST=mac.test \
    UM_MAC_CLAUDE_DEST="$DEST" UM_MAC_CLAUDE_OWN="$TMP/own" UM_MAC_CLAUDE_MIN_FREE_GB=0 "$@" bash "$PULL"
}
has() { [[ -f "$DEST/$1" ]] || fail "$2: $1 is missing"; }
hasnt() { [[ ! -e "$DEST/$1" ]] || fail "$2: $1 is there"; }

# 1. The Mac's own chats arrive.  A chat that runs on this server does not, and
#    a folder that only looks like one is still pulled.
setup
out="$(pull)" || fail "a plain pull ended with $?"
has "-Users-me-app/chat.jsonl" "plain pull"
has "-Users-me-app/chat/subagents/agent-a b.jsonl" "plain pull"
has "ssh-$AWAY_ID/$AWAY_ID.jsonl" "a chat that is not on this server"
has "ssh-notes/notes.jsonl" "a folder without a session id"
hasnt "ssh-$HERE_ID" "a chat that is on this server"
hasnt "-Users-me-app/old.jsonl" "a file outside the window"
[[ "$(stat -c %a "$DEST.incoming")" == *700 ]] || fail "others can open the incoming folder"
grep -q 'left out 1 chat' <<<"$out" || fail "the pull does not say what it left out: $out"

# 2. Leftovers go: the copy of a chat that is on this server, and half-sent
#    files.  A file that only looks half-sent stays.
setup
mkdir -p "$DEST/ssh-$HERE_ID/$HERE_ID" "$DEST/-Users-me-app" "$DEST.incoming/temp"
line here > "$DEST/ssh-$HERE_ID/$HERE_ID.jsonl"
line half > "$DEST/ssh-$HERE_ID/.$HERE_ID.jsonl.Ab12Cd"
line half > "$DEST/-Users-me-app/.chat.jsonl.zZ90aa"
line half > "$DEST.incoming/temp/.chat.jsonl.q1W2e3"
line keep > "$DEST/-Users-me-app/.chat.jsonl.backup-1"
line keep > "$DEST/-Users-me-app/gone-from-the-mac.jsonl"
pull >/dev/null || fail "the clearing pull ended with $?"
hasnt "ssh-$HERE_ID" "leftover copy"
hasnt "-Users-me-app/.chat.jsonl.zZ90aa" "half-sent file"
[[ -z "$(ls -A "$DEST.incoming/temp")" ]] || fail "a half-sent file stays in the incoming folder"
has "-Users-me-app/.chat.jsonl.backup-1" "a name that is not rsync's"
has "-Users-me-app/gone-from-the-mac.jsonl" "a recent file that left the Mac"
[[ -f "$TMP/own/-srv-app/$HERE_ID.jsonl" && -f "$TMP/mac/.claude/projects/ssh-$HERE_ID/$HERE_ID.jsonl" ]] \
  || fail "an original was removed"

# 3. While another pull holds the lock, this one steps aside: no connection,
#    no change, and no error.
setup
mkdir -p "$DEST"
line half > "$DEST/.live.jsonl.Ab12Cd"
exec 8>"$DEST.lock"; flock -n 8 || fail "the test could not take the lock"
out="$(pull 8>&-)" || fail "stepping aside ended with $?"
grep -q 'steps aside' <<<"$out" || fail "it does not say that it steps aside: $out"
[[ ! -s "$TMP/ssh.log" ]] || fail "it connected to the Mac without the lock"
[[ -f "$DEST/.live.jsonl.Ab12Cd" ]] || fail "it cleared the running pull's file"
exec 8>&-

# 4. Pulls that start together do not run together.
setup
for n in 1 2 3 4; do pull FAKE_SLOW=2 > "$TMP/run/out.$n" 2>&1 & done
wait
[[ "$(cat "$TMP"/run/out.* | grep -c 'steps aside')" == "3" ]] || fail "more than one pull ran: $(cat "$TMP"/run/out.*)"
[[ "$(grep -c -- '--server' "$TMP/ssh.log")" == "1" ]] || fail "more than one copy was started"

# 5. A pull that takes too long is stopped, says so, and frees the lock.
setup
out="$(pull FAKE_SLOW=20 UM_MAC_CLAUDE_MAX_SECONDS=1 2>&1)"; code=$?
[[ "$code" == "124" ]] || fail "a pull over its time ended with $code: $out"
grep -q 'stopped after 1 seconds' <<<"$out" || fail "it does not say why it stopped: $out"
pull >/dev/null || fail "the pull after a stopped one ended with $?"
has "-Users-me-app/chat.jsonl" "the pull after a stopped one"

# 6. Low space, or space that cannot be read, stops the pull before it copies.
setup
out="$(pull UM_MAC_CLAUDE_MIN_FREE_GB=99999999 2>&1)"; code=$?
[[ "$code" == "4" ]] || fail "low space ended with $code: $out"
grep -q 'low space' <<<"$out" || fail "it does not say that space is low: $out"
hasnt "-Users-me-app/chat.jsonl" "low space"
printf '#!/bin/sh\necho unreadable\n' > "$TMP/bin/df"; chmod +x "$TMP/bin/df"
pull >/dev/null 2>&1; code=$?
rm "$TMP/bin/df"
[[ "$code" == "4" ]] || fail "unreadable space ended with $code"
hasnt "-Users-me-app/chat.jsonl" "unreadable space"

# 7. A Mac that refuses the connection is an error, and the copy stays.
setup
mkdir -p "$DEST/-Users-me-app"
line keep > "$DEST/-Users-me-app/kept.jsonl"
pull FAKE_REFUSE=1 >/dev/null 2>&1 && fail "a refused connection passed as a pull"
has "-Users-me-app/kept.jsonl" "a refused connection"

# 8. A limit that is not a number is refused, and --check changes nothing.
setup
pull UM_MAC_CLAUDE_MAX_SECONDS=soon >/dev/null 2>&1; [[ $? == 2 ]] || fail "a limit in words was accepted"
env PATH="$TMP/bin:$PATH" UM_MAC_CLAUDE_HOST=mac.test UM_MAC_CLAUDE_DEST="$DEST" bash "$PULL" --check >/dev/null || fail "--check failed"
[[ ! -e "$DEST" && ! -e "$DEST.lock" ]] || fail "--check wrote something"

# 9. A Mac with nothing recent leaves an empty copy, not an error.
setup
rm -rf "$TMP/mac/.claude/projects"/*
pull >/dev/null || fail "an empty Mac ended with $?"
[[ -d "$DEST" ]] || fail "the copy's own folder was removed"

echo "PASS sync-mac-claude-transcripts"
