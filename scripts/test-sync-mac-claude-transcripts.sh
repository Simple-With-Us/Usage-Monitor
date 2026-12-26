#!/usr/bin/env bash
# Offline checks for scripts/sync-mac-claude-transcripts.sh (UM-1714).
#
# The real script runs with the real rsync.  Only `ssh` is a stand-in: it runs
# the remote command in a folder that plays the Mac.  No network, no Mac.
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PULL="${UM_TEST_PULL:-$ROOT/scripts/sync-mac-claude-transcripts.sh}"

fail() { printf 'FAIL %s\n' "$*" >&2; exit 1; }
for tool in rsync flock timeout python3 perl; do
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
# A dry run carries an `n` among rsync's short options.  Only a real copy is slow.
if echo "$*" | grep -q -e '--server' && ! echo "$*" | grep -q -E ' -[A-Za-z]*n[A-Za-z]*\.'; then
  echo COPY >> "$FAKE_LOG"
  sleep "${FAKE_SLOW:-0}"
fi
[ -z "${FAKE_REFUSE:-}" ] || { echo "Connection reset by peer" >&2; exit 255; }
cd "$FAKE_MAC" || exit 255
case "${FAKE_CUT:-}:$*" in early:*"sh -s"*) sh -c "$*" | head -n 2; exit 0 ;; late:*"sh -s"*) sh -c "$*" | sed '$d'; exit 0 ;; esac
if [ -n "${FAKE_GONE:-}" ]; then
  case "$*" in *"sh -s"*) sh -c "$*"; rm -f "$FAKE_GONE"; exit 0 ;; esac
fi
exec sh -c "$*"
SH
chmod +x "$TMP/bin/ssh"

line() { printf '{"sessionId":"%s"}\n' "$1"; }
said() { printf '{"sessionId":"%s","timestamp":"%s"}\n' "$1" "$(date -u -d "$2" +%Y-%m-%dT%H:%M:%S.000Z)"; }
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
  mkdir -p "$TMP/own/-srv-app/$HERE_ID/subagents"
  line here-child > "$TMP/own/-srv-app/$HERE_ID/subagents/agent-b.jsonl"
  line notes > "$TMP/own/notes/notes.jsonl"
  : > "$TMP/ssh.log"
}
DEST="$TMP/run/copy"
pull() {
  env PATH="$TMP/bin:$PATH" FAKE_MAC="$TMP/mac" FAKE_LOG="$TMP/ssh.log" UM_MAC_CLAUDE_HOST=mac.test \
    UM_MAC_CLAUDE_DEST="$DEST" UM_MAC_CLAUDE_OWN="$TMP/own" UM_MAC_CLAUDE_MIN_FREE_MB=0 "$@" bash "$PULL"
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
grep -q '2 left out because this server has the original' <<<"$out" || fail "the pull does not say what it left out: $out"

# 2. Leftovers go: the copy of a chat that is on this server, and half-sent
#    files.  A file that only looks half-sent stays.
setup
mkdir -p "$DEST/ssh-$HERE_ID/$HERE_ID/subagents" "$DEST/-Users-me-app" "$DEST.incoming/temp"
line here > "$DEST/ssh-$HERE_ID/$HERE_ID.jsonl"
line here-child > "$DEST/ssh-$HERE_ID/$HERE_ID/subagents/agent-b.jsonl"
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
[[ "$(grep -c '^COPY' "$TMP/ssh.log")" == "1" ]] || fail "more than one copy was started"

# 5. A pull that takes too long is stopped, says so, and frees the lock.
setup
out="$(pull FAKE_SLOW=20 UM_MAC_CLAUDE_MAX_SECONDS=1 2>&1)"; code=$?
grep -q '^COPY' "$TMP/ssh.log" || fail "the slow copy never started"
[[ "$code" == "124" ]] || fail "a pull over its time ended with $code: $out"
grep -q 'stopped after 1 seconds' <<<"$out" || fail "it does not say why it stopped: $out"
pull >/dev/null || fail "the pull after a stopped one ended with $?"
has "-Users-me-app/chat.jsonl" "the pull after a stopped one"

# 6. The size of a pull is what rsync would bring, whatever else the copy holds.
big() { head -c 3000000 /dev/zero | tr '\0' "$2" > "$1"; }
free_mb() { printf '#!/bin/sh\necho header\necho disk 0 0 %s 0%% /\n' "$(($1 * 1024))" > "$TMP/bin/df"; chmod +x "$TMP/bin/df"; }
refused() {
  local what="$1"; shift
  out="$(pull "$@" 2>&1)"; code=$?
  [[ "$code" == "4" ]] || fail "$what ended with $code: $out"
  grep -q 'nothing was pulled' <<<"$out" || fail "$what does not say that nothing was pulled: $out"
}
setup
BIG="-Users-me-app/big.jsonl"
big "$TMP/mac/.claude/projects/$BIG" a
mkdir -p "$DEST/-other"
for n in 1 2 3 4 5 6; do big "$DEST/-other/$n.jsonl" x; done
free_mb 12
refused "low space beside unrelated files" UM_MAC_CLAUDE_MIN_FREE_MB=10
grep -q 'low space' <<<"$out" || fail "it does not say that space is low: $out"
refused "a pull over the limit" UM_MAC_CLAUDE_MAX_PULL_MB=2
hasnt "$BIG" "a refused pull"
free_mb 14
pull UM_MAC_CLAUDE_MIN_FREE_MB=10 >/dev/null || fail "a pull with room ended with $?"
has "$BIG" "a pull with room"
free_mb 12
pull UM_MAC_CLAUDE_MIN_FREE_MB=10 >/dev/null || fail "files that are already here were counted again"
big "$TMP/mac/.claude/projects/$BIG" b
touch -d '10 minutes ago' "$TMP/mac/.claude/projects/$BIG"
refused "a changed file of the same size" UM_MAC_CLAUDE_MIN_FREE_MB=10
printf '#!/bin/sh\necho unreadable\n' > "$TMP/bin/df"
refused "unreadable space"
grep -q 'could not be read' <<<"$out" || fail "it does not say that the space could not be read: $out"
rm "$TMP/bin/df"

# 7. A Mac that refuses the connection is an error, and the copy stays.
setup
mkdir -p "$DEST/-Users-me-app"
line keep > "$DEST/-Users-me-app/kept.jsonl"
pull FAKE_REFUSE=1 >/dev/null 2>&1 && fail "a refused connection passed as a pull"
has "-Users-me-app/kept.jsonl" "a refused connection"

# 8. A limit that is not a number is refused, and --check changes nothing.
setup
pull UM_MAC_CLAUDE_MAX_SECONDS=soon >/dev/null 2>&1; [[ $? == 2 ]] || fail "a limit in words was accepted"
for limit in UM_MAC_CLAUDE_MAX_SECONDS=0 UM_MAC_CLAUDE_MAX_AGE_DAYS=0 UM_MAC_CLAUDE_MAX_SECONDS=010; do
  pull "$limit" >/dev/null 2>&1; [[ $? == 2 ]] || fail "$limit was accepted"
done
env PATH="$TMP/bin:$PATH" UM_MAC_CLAUDE_HOST=mac.test UM_MAC_CLAUDE_DEST="$DEST" bash "$PULL" --check >/dev/null || fail "--check failed"
[[ ! -e "$DEST" && ! -e "$DEST.lock" ]] || fail "--check wrote something"

# 9. A Mac with nothing recent leaves an empty copy, not an error.
setup
rm -rf "$TMP/mac/.claude/projects"/*
pull >/dev/null || fail "an empty Mac ended with $?"
[[ -d "$DEST" ]] || fail "the copy's own folder was removed"

# 10. Within a chat of this server, each file is judged by its own original.
here_mac="$TMP/mac/.claude/projects/ssh-$HERE_ID"
here_own="$TMP/own/-srv-app"
C="ssh-$HERE_ID"
setup
line gone-new > "$here_mac/agent-new.jsonl"
line gone-old > "$here_mac/agent-old.jsonl"; touch -d '3 hours ago' "$here_mac/agent-old.jsonl"
line longer-on-the-mac > "$here_mac/agent-cut.jsonl"; touch -d '3 hours ago' "$here_mac/agent-cut.jsonl"
line cut > "$here_own/$HERE_ID/subagents/agent-cut.jsonl"
line flow > "$here_mac/workflow-agent-w.jsonl"; line flow > "$here_own/$HERE_ID/subagents/agent-w.jsonl"
pull >/dev/null || fail "the per-file pull ended with $?"
has "$C/agent-new.jsonl" "a new file whose original is gone"
has "$C/agent-cut.jsonl" "a file that is shorter on this server"
hasnt "$C/agent-old.jsonl" "an old file whose original is gone"
hasnt "$C/workflow-agent-w.jsonl" "a workflow helper that is on this server"
hasnt "$C/$HERE_ID.jsonl" "a transcript that is on this server"
#     Being as long, or longer, is not enough:  the bytes have to be the same.
line same-length-A > "$here_mac/agent-same.jsonl"; line same-length-B > "$here_own/$HERE_ID/subagents/agent-same.jsonl"
line rewritten > "$here_mac/agent-long.jsonl"; line rewritten-and-much-longer > "$here_own/$HERE_ID/subagents/agent-long.jsonl"
{ head -c 9000 /dev/zero | tr '\0' z; echo; line grown; } > "$here_mac/agent-grown.jsonl"
{ cat "$here_mac/agent-grown.jsonl"; line later; } > "$here_own/$HERE_ID/subagents/agent-grown.jsonl"
pull >/dev/null || fail "the second per-file pull ended with $?"
has "$C/agent-same.jsonl" "a file of the same length with other content"
has "$C/agent-long.jsonl" "a longer file with other content"
hasnt "$C/agent-grown.jsonl" "a file that only grew on this server"
#     The time in the last line decides, not when the app copied the file.  A time
#     inside a quoted text is not the line's own.
said copied-late '3 hours ago' > "$here_mac/agent-late.jsonl"
said just-now '5 minutes ago' > "$here_mac/agent-now.jsonl"
{ said two '5 hours ago'; said two '5 minutes ago'; } > "$here_mac/agent-two.jsonl"
printf '{"text":"{\\"timestamp\\":\\"2020-01-01T00:00:00.000Z\\"}"}\n' > "$here_mac/agent-quote.jsonl"
grep -q '\\"timestamp' "$here_mac/agent-quote.jsonl" || fail "the quoted time is not written as meant"
pull >/dev/null || fail "the pull by the time inside ended with $?"
hasnt "$C/agent-late.jsonl" "an old file the app copied just now"
has "$C/agent-now.jsonl" "a file written just now"
has "$C/agent-two.jsonl" "a file with an old time before the new one"
has "$C/agent-quote.jsonl" "a file with a time in a quoted text"
#     When the new one gets old, the copy keeps it, because its original is gone.  So
#     does it keep one that is gone from the Mac too.  Once an original is back here,
#     the copy drops its file.
touch -d '3 hours ago' "$here_mac/agent-new.jsonl" "$DEST/$C/agent-new.jsonl"
said only-here '3 hours ago' > "$DEST/$C/agent-only-here.jsonl"
pull >/dev/null || fail "the later pull ended with $?"
has "$C/agent-new.jsonl" "a file that got old"
has "$C/agent-only-here.jsonl" "a file that only the copy has"
cp "$here_mac/agent-new.jsonl" "$here_own/$HERE_ID/subagents/agent-new.jsonl"
pull >/dev/null || fail "the pull after an original came back ended with $?"
hasnt "$C/agent-new.jsonl" "a file whose original is back"
has "$C/agent-cut.jsonl" "a file that is still shorter on this server"

# 11. An empty or cut-off transcript here proves nothing about its chat.
for state in empty cut; do
  setup
  line gone-old > "$here_mac/agent-old.jsonl"; touch -d '3 hours ago' "$here_mac/agent-old.jsonl"
  if [[ "$state" == empty ]]; then : > "$here_own/$HERE_ID.jsonl"; else printf '{' > "$here_own/$HERE_ID.jsonl"; fi
  pull >/dev/null || fail "the pull with an $state transcript here ended with $?"
  has "$C/$HERE_ID.jsonl" "$state transcript here"
  has "$C/agent-old.jsonl" "$state transcript here"
done

#     Neither does a chat with no transcript here at all, even when the Mac's list
#     holds only an old helper of it.  A file of such a chat stays in the copy.
setup
mv "$TMP/mac/.claude/projects/ssh-$AWAY_ID/$AWAY_ID.jsonl" "$TMP/mac/.claude/projects/ssh-$AWAY_ID/agent-old.jsonl"
touch -d '3 hours ago' "$TMP/mac/.claude/projects/ssh-$AWAY_ID/agent-old.jsonl"
mkdir -p "$DEST/ssh-$AWAY_ID"
line kept > "$DEST/ssh-$AWAY_ID/agent-gone-from-the-mac.jsonl"
touch -d '3 hours ago' "$DEST/ssh-$AWAY_ID/agent-gone-from-the-mac.jsonl"
pull >/dev/null || fail "the pull of a chat that is not here ended with $?"
has "ssh-$AWAY_ID/agent-old.jsonl" "a chat that is not here"
has "ssh-$AWAY_ID/agent-gone-from-the-mac.jsonl" "a chat that is not here"

#     The same when the Mac no longer has the transcript itself.
setup
line gone-old > "$here_mac/agent-old.jsonl"; touch -d '3 hours ago' "$here_mac/agent-old.jsonl"
rm "$here_mac/$HERE_ID.jsonl"
: > "$here_own/$HERE_ID.jsonl"
pull >/dev/null || fail "the pull with only an empty transcript here ended with $?"
has "$C/agent-old.jsonl" "only an empty transcript here"
#     Nor does a transcript here that the Mac's one cannot be compared with, because
#     that one is gone or empty.  A file that is already in the copy stays.
for state in gone empty; do
  setup
  mkdir -p "$DEST/$C"
  for file in "$here_mac/agent-old.jsonl" "$DEST/$C/agent-kept.jsonl"; do
    line gone-old > "$file"; touch -d '3 hours ago' "$file"
  done
  if [[ "$state" == gone ]]; then rm "$here_mac/$HERE_ID.jsonl"; else : > "$here_mac/$HERE_ID.jsonl"; fi
  pull >/dev/null || fail "the pull with the Mac's transcript $state ended with $?"
  has "$C/agent-old.jsonl" "the Mac's transcript is $state"
  has "$C/agent-kept.jsonl" "the Mac's transcript is $state"
done
#     A longer transcript with other content proves nothing either.
setup
line gone-old > "$here_mac/agent-old.jsonl"; touch -d '3 hours ago' "$here_mac/agent-old.jsonl"
line another-transcript-of-another-chat > "$here_own/$HERE_ID.jsonl"
pull >/dev/null || fail "the pull with another transcript here ended with $?"
has "$C/$HERE_ID.jsonl" "another transcript here"
has "$C/agent-old.jsonl" "another transcript here"

# 12. A file that goes away after the listing does not stop the others.
setup
line going > "$TMP/mac/.claude/projects/-Users-me-app/going.jsonl"
pull FAKE_GONE="$TMP/mac/.claude/projects/-Users-me-app/going.jsonl" >/dev/null 2>&1 \
  || fail "a file that went away ended the pull with $?"
has "-Users-me-app/chat.jsonl" "a pull with a file that went away"

# 13. A file list that was cut short is not used, even when only its last line is gone.
for cut in early late; do
  setup
  mkdir -p "$DEST/ssh-$HERE_ID"; line here > "$DEST/ssh-$HERE_ID/$HERE_ID.jsonl"
  pull FAKE_CUT="$cut" >/dev/null 2>&1 && fail "a file list with an $cut cut was used"
  has "$C/$HERE_ID.jsonl" "a file list with an $cut cut"
done

# 14. A folder on the Mac that cannot be listed stops the pull.  An error that
#     does not come back does not, and the first, partial list is not used.
if [[ "$(id -u)" != "0" ]]; then
  setup
  mkdir "$TMP/mac/.claude/projects/-locked"; chmod 000 "$TMP/mac/.claude/projects/-locked"
  out="$(pull 2>&1)"; code=$?
  chmod 700 "$TMP/mac/.claude/projects/-locked"
  [[ "$code" != "0" ]] || fail "a folder that cannot be listed passed as a pull"
  grep -q 'could not be listed' <<<"$out" || fail "it does not say that the list failed: $out"
  hasnt "-Users-me-app/chat.jsonl" "a pull without a list"

  # A file that cannot be read is reported, and it is not taken for one that is here.
  setup
  chmod 000 "$here_mac/$HERE_ID/subagents/agent-b.jsonl"
  out="$(pull 2>&1)"; code=$?
  [[ "$code" == "23" ]] || fail "a file that cannot be read ended with $code: $out"
  grep -q '; 1 left out' <<<"$out" || fail "a file that cannot be read was left out: $out"
  has "-Users-me-app/chat.jsonl" "a pull with a file that cannot be read"
fi
setup
REAL_FIND="$(command -v find)"
cat > "$TMP/bin/find" <<SH
#!/bin/sh
case "\$*" in
  *-exec*) for flag in "$TMP/find-fails-again" "$TMP/find-fails"; do
      if [ -f "\$flag" ]; then rm "\$flag"; echo "5 5  ./-Users-me-app/chat.jsonl"; exit 1; fi
    done ;;
esac
exec "$REAL_FIND" "\$@"
SH
chmod +x "$TMP/bin/find"
: > "$TMP/find-fails"
pull >/dev/null || fail "an error that did not come back ended the pull with $?"
[[ ! -e "$TMP/find-fails" ]] || fail "the test did not make the listing fail"
has "-Users-me-app/chat/subagents/agent-a b.jsonl" "a pull after an error that did not come back"
setup
: > "$TMP/find-fails"; : > "$TMP/find-fails-again"
pull >/dev/null 2>&1 && fail "a list that failed twice was used"
[[ ! -e "$TMP/find-fails" ]] || fail "the list was not made a second time"
rm "$TMP/bin/find"

echo "PASS sync-mac-claude-transcripts"
