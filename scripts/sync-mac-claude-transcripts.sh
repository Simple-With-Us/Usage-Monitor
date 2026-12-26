#!/usr/bin/env bash
# Pull the Mac's Claude Code transcripts onto this server (UM-1689).
#
# The owner ruled that the server is the Claude Code transcript collector for
# both machines.  The Mac has no outbound SSH key, so the pull goes the other
# way: this server reaches the Mac over the tailnet and copies the
# transcripts down, and the server's collector reads that copy alongside its
# own (`USAGE_MONITOR_CLAUDE_PROJECT_ROOTS`).
#
# Only one pull runs at a time (UM-1714).  Cron starts this every 15 minutes,
# and without a lock a slow pull let the next one start beside it.  On
# December 26, 2026, 41 pulls were running at once, none could finish, and they
# used up every SSH connection the Mac accepts.  A run that finds another pull
# going steps aside.
#
# The desktop app on the Mac keeps a copy of every chat that runs on this
# server, in a folder named `ssh-<session id>`.  The collector already reads the
# originals here, so a file of such a chat is left out when its own original is
# here and holds everything the Mac's copy holds.
#
# The Mac is found from the tailnet at run time, so no address is written down
# here, and only the transcript tree is read.  Nothing is ever deleted on the
# Mac.  The copy here is pruned to the recent window, and it drops the files
# whose original is on this server now.
#
# Usage:
#   scripts/sync-mac-claude-transcripts.sh            pull the recent tree
#   scripts/sync-mac-claude-transcripts.sh --check    report only, pull nothing
#
# Environment:
#   UM_MAC_CLAUDE_DEST         destination root (default: the runtime root)
#   UM_MAC_CLAUDE_HOST         the Mac's tailnet name (default: found at run time)
#   UM_MAC_CLAUDE_USER         the Mac's user (default: jay)
#   UM_MAC_CLAUDE_MAX_AGE_DAYS how far back to pull (default: 14 days)
#   UM_MAC_CLAUDE_SOURCE       the tree to pull (default: ~/.claude/projects)
#   UM_MAC_CLAUDE_OWN          this server's own tree (default: ~/.claude/projects)
#   UM_MAC_CLAUDE_MAX_SECONDS  how long one pull may take (default: 2700)
#   UM_MAC_CLAUDE_MIN_FREE_MB  free space to leave on the volume (default: 10240)
#   UM_MAC_CLAUDE_MAX_PULL_MB  the most one pull may bring (default: 8192)
#   UM_MAC_CLAUDE_RECENT_MINUTES  a file of one of this server's chats whose original
#                              is gone is still pulled when its last line is newer
#                              than this (default: 60, which is how far back the
#                              collector reads before its last run)
set -euo pipefail
umask 077

DEST="${UM_MAC_CLAUDE_DEST:-/mnt/fleet-extra/apps/runtime/mac-claude-projects}"
MAC_USER="${UM_MAC_CLAUDE_USER:-jay}"
MAX_AGE_DAYS="${UM_MAC_CLAUDE_MAX_AGE_DAYS:-14}"
SOURCE="${UM_MAC_CLAUDE_SOURCE:-.claude/projects}"
OWN="${UM_MAC_CLAUDE_OWN:-$HOME/.claude/projects}"
MAX_SECONDS="${UM_MAC_CLAUDE_MAX_SECONDS:-2700}"
MIN_FREE_MB="${UM_MAC_CLAUDE_MIN_FREE_MB:-10240}"
MAX_PULL_MB="${UM_MAC_CLAUDE_MAX_PULL_MB:-8192}"
RECENT_MINUTES="${UM_MAC_CLAUDE_RECENT_MINUTES:-60}"
CHECK_ONLY=0
[[ "${1:-}" == "--check" ]] && CHECK_ONLY=1

for tool in rsync flock timeout python3; do
  command -v "$tool" >/dev/null || { echo "$tool is not installed" >&2; exit 2; }
done
for number in "$MAX_AGE_DAYS" "$MAX_SECONDS" "$MIN_FREE_MB" "$MAX_PULL_MB" "$RECENT_MINUTES"; do
  [[ "$number" =~ ^(0|[1-9][0-9]*)$ ]] || { echo "not a whole number: $number" >&2; exit 2; }
done
# `timeout 0` means no limit at all, and a window of 0 days would empty the copy.
if [[ "$MAX_SECONDS" == "0" || "$MAX_AGE_DAYS" == "0" ]]; then
  echo "UM_MAC_CLAUDE_MAX_SECONDS and UM_MAC_CLAUDE_MAX_AGE_DAYS must be above 0" >&2
  exit 2
fi

# A dead connection ends in about two minutes, and no shared connection is
# used, so nothing outlives this run and keeps the lock.
SSH_OPTIONS=(-o BatchMode=yes -o StrictHostKeyChecking=accept-new -o ConnectTimeout=20
  -o ServerAliveInterval=30 -o ServerAliveCountMax=4 -o ControlMaster=no -o ControlPath=none)

# The Mac's tailnet name, found at run time so that no address is kept here.
# A peer whose host name starts with "mac." is the Mac; the echo peer and the
# other hosts in the tailnet are not.
mac_host() {
  if [[ -n "${UM_MAC_CLAUDE_HOST:-}" ]]; then
    printf '%s\n' "$UM_MAC_CLAUDE_HOST"
    return 0
  fi
  command -v tailscale >/dev/null || { echo "tailscale is not installed" >&2; exit 2; }
  tailscale status --json | python3 -c '
import json, sys
status = json.load(sys.stdin)
for peer in (status.get("Peer") or {}).values():
    # The Mac is the online macOS peer whose host name starts with "Mac".
    # The other Mac-named hosts in the tailnet are Linux lanes, and the
    # online Apple TV is not macOS, so neither can be picked here.
    if (peer.get("OS") or "") != "macOS":
        continue
    if not (peer.get("HostName") or "").lower().startswith("mac"):
        continue
    if peer.get("Online") is False:
        continue
    dns = (peer.get("DNSName") or "").rstrip(".")
    if dns:
        print(dns)
        break
' || true
}

if [[ "$CHECK_ONLY" == "0" ]]; then
  mkdir -p "$DEST"
  # The programs this run starts hold the lock too, so it stays taken for as
  # long as any of them is still copying.
  exec 9>"${DEST}.lock"
  if ! flock -n 9; then
    echo "another pull is still running, so this one steps aside"
    exit 0
  fi
fi

MAC_HOST="$(mac_host)"
if [[ -z "$MAC_HOST" ]]; then
  echo "the Mac was not found in the tailnet; set UM_MAC_CLAUDE_HOST to its tailnet name" >&2
  exit 3
fi

# Only the recent window is pulled: the collector reads the last few days, and
# the Mac's whole tree is far larger than that.  The window is chosen with
# `find` on the Mac rather than with an rsync age option, because the rsync
# this host carries (3.5.2) has no `--max-age`, and the file list works on
# every version.
if [[ "$CHECK_ONLY" == "1" ]]; then
  echo "would pull ${SOURCE} from ${MAC_USER}@${MAC_HOST} into ${DEST} (files newer than ${MAX_AGE_DAYS} days)"
  exit 0
fi

# Files on their way in stay outside the copy, on the same volume, so the
# collector never sees half of one.  The part of a file that arrived before a
# pull was cut off is kept, and the next pull goes on from there.
INCOMING="${DEST}.incoming"
mkdir -p "$INCOMING/temp" "$INCOMING/partial"
# Transcripts hold conversation text, and a folder's inherited access rules can
# override the umask.
chmod 700 "$INCOMING"

# This run holds the lock, so anything half-sent is left over from a pull that
# was killed.  Earlier versions of this script left theirs inside the copy, as
# `.NAME.jsonl.XXXXXX`.
find "$INCOMING/temp" -type f -delete
find "$INCOMING/partial" -type f -mtime +2 -delete
find "$DEST" -regextype posix-extended -type f -regex '.*/\.[^/]+\.jsonl\.[A-Za-z0-9]{6}' -delete

LISTING="$(mktemp)"
FILE_LIST="$(mktemp)"
trap 'rm -f "$LISTING" "$FILE_LIST"' EXIT
# Every file with its size, a checksum of its last 4096 bytes and the last time
# written in them, then the files that changed on the Mac a short while ago.  A
# folder that goes away while it is being listed is an error once, so the list is
# made again.  After a second error there is no list, and nothing is pulled.  A
# file that cannot be read gets a checksum that fits nothing, so `rsync` is asked
# for it and reports it.  One program reads all of them, because this runs on the
# Mac every 15 minutes.
no_list() {
  echo "the Mac's files could not be listed (code $1), so nothing was pulled" >&2
  exit "$1"
}
timeout --kill-after=30 300 ssh "${SSH_OPTIONS[@]}" "${MAC_USER}@${MAC_HOST}" \
  "cd '${SOURCE}' && sh -s -- ${MAX_AGE_DAYS} ${RECENT_MINUTES}" > "$LISTING" <<'SH' || no_list $?
all() { find . -name '*.jsonl' -type f -mtime "-$1" -exec perl -MDigest::MD5=md5_hex -e '
  for my $file (@ARGV) {
    my ($in, $part) = (undef, "");
    if (!open($in, "<:raw", $file)) { print "0 -  $file\n" if -e $file; next }
    my $size = -s $in;
    seek($in, $size > 4096 ? $size - 4096 : 0, 0);
    read($in, $part, $size > 4096 ? 4096 : $size);
    my @said = $part =~ /"timestamp":"([0-9TZ:.+-]*)"/g;
    printf "%d %s %s %s\n", $size, md5_hex($part), $said[-1] // "", $file;
  }' {} +; }
changed() { find . -name '*.jsonl' -type f -mmin "-$1" -print; }
files=$(all "$1") || files=$(all "$1") || exit 1
recent=$(changed "$2") || recent=$(changed "$2") || exit 1
printf '%s\nrecent:\n%s\nend:\n' "$files" "$recent"
SH

# Chooses the files to pull.  Only a file in a folder named `ssh-` and a full
# session id can be left out, and only when
#   - its own original is here and holds the same bytes where the Mac's file ends.
#     A transcript only ever grows, and anything added or removed earlier would move
#     those bytes, so this shows that the original holds all of it.  Or
#   - its original is gone from here, the session's transcript here holds the Mac's
#     one in the same way, and nothing was written to the file for RECENT_MINUTES.
#     The collector read the original while it was new, and it skips calls older
#     than that.  The time in the last line decides:  the file's own time on the Mac
#     only says when the app copied it, and is used when the last line shows none.
# Anything else is pulled.  Only the first case clears a file from the copy:  one
# whose original is gone stays until it is older than the window.
python3 - "$LISTING" "$FILE_LIST" "$OWN" "$DEST" "$RECENT_MINUTES" <<'PY'
import glob, hashlib, os, re, sys, time
from datetime import datetime

listing, file_list, own, dest, recent_minutes = sys.argv[1:]
CHAT = re.compile(r"\./ssh-([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})/.+")
lines = open(listing, errors="surrogateescape").read().split("\n")
if lines[-2:] != ["end:", ""] or "recent:" not in lines:
    sys.exit("the Mac's file list is not complete, so nothing was pulled")
middle = lines.index("recent:")
files = {}
for line in filter(None, lines[:middle]):
    found = re.fullmatch(r"([0-9]+) ([0-9a-f]+|-) ([0-9TZ:.+-]*) (\./.+)", line)
    if not found:
        sys.exit("the Mac's file list could not be read, so nothing was pulled")
    files[found[4]] = (int(found[1]), found[2], found[3])
changed = set(lines[middle + 1:-2])
oldest = time.time() - int(recent_minutes) * 60

def is_recent(said, was_changed):
    """Whether a file may hold a call the collector has not read yet."""
    if not was_changed:
        return False
    try:
        return datetime.fromisoformat(said).timestamp() >= oldest
    except ValueError:
        return True

def last_bytes(path, end):
    """The 4096 bytes before `end`, or all of them when there are fewer."""
    with open(path, "rb") as file:
        file.seek(max(0, end - 4096))
        return file.read(min(end, 4096))

def checksum(part):
    return hashlib.md5(part, usedforsecurity=False).hexdigest()

def holds(paths, size, ending):
    """Whether one of these files holds the same bytes where the other one ends.

    An empty file ends nowhere, so it proves nothing."""
    for path in paths if size else []:
        try:
            if os.path.getsize(path) >= size and checksum(last_bytes(path, size)) == ending:
                return True
        except OSError:
            continue
    return False

known = {}
def originals(chat):
    if chat not in known:
        names = {}
        for main in glob.glob(os.path.join(glob.escape(own), "*", chat + ".jsonl")):
            paths = [main]
            for folder, _, inside in os.walk(main[: -len(".jsonl")]):
                paths += [os.path.join(folder, name) for name in inside if name.endswith(".jsonl")]
            for path in paths:
                names.setdefault(os.path.basename(path), []).append(path)
        known[chat] = names
    return known[chat]

def not_needed(path, size, ending, recent):
    chat = CHAT.fullmatch(path)
    if not chat:
        return False
    chat = chat[1]
    names = originals(chat)
    name = os.path.basename(path)
    # The app writes a workflow helper's file under this longer name.
    here = names.get(name, []) + names.get(name.removeprefix("workflow-"), [])
    if here:
        return holds(here, size, ending)
    main = files.get(f"./ssh-{chat}/{chat}.jsonl")
    return not recent and main is not None and holds(names.get(chat + ".jsonl", []), *main[:2])

wanted = [path for path, (size, ending, said) in files.items()
          if not not_needed(path, size, ending, is_recent(said, path in changed))]
with open(file_list, "w", errors="surrogateescape") as out:
    out.writelines(path + "\n" for path in wanted)

keep, cleared = set(wanted), 0
for folder in glob.glob(os.path.join(glob.escape(dest), "ssh-*")):
    for where, _, inside in os.walk(folder):
        for name in inside:
            path = os.path.join(where, name)
            relative = "./" + os.path.relpath(path, dest)
            if not name.endswith(".jsonl") or relative in keep:
                continue
            size = os.path.getsize(path)
            # Taken as recent, so that it goes only when its original is here.
            if not_needed(relative, size, checksum(last_bytes(path, size)), True):
                os.unlink(path)
                cleared += 1
print(f"the Mac holds {len(files)} transcript file(s) in the window; "
      f"{len(files) - len(wanted)} left out because this server has the original; {cleared} cleared from the copy")
PY

# A transcript the app removed after the listing is skipped.
RSYNC=(rsync --archive --relative --files-from="$FILE_LIST" --ignore-missing-args
  --timeout=600 --compress --stats
  --temp-dir="$INCOMING/temp" --partial-dir="$INCOMING/partial" --rsh="ssh ${SSH_OPTIONS[*]}"
  "${MAC_USER}@${MAC_HOST}:${SOURCE}/" "${DEST}/")
PULLED=0
if [[ -s "$FILE_LIST" ]]; then
  # The volume also holds the database backups.  `rsync` says how much it would
  # bring:  the full size of every file that is new or changed, because a changed
  # file is written beside the old one first.
  BRINGS="$(LC_ALL=C timeout --kill-after=30 300 "${RSYNC[@]}" --dry-run \
    | sed -n 's/^Total transferred file size: \([0-9,]*\) bytes.*/\1/p' | tr -d ,)"
  FREE_KB=$(df -Pk "$DEST" | awk 'NR == 2 { print $4 }')
  if ! [[ "$BRINGS" =~ ^[0-9]+$ && "$FREE_KB" =~ ^[0-9]+$ ]]; then
    echo "the size of the pull or the free space could not be read, so nothing was pulled" >&2
    exit 4
  fi
  BRINGS_MB=$((BRINGS / 1048576 + 1))
  if ((BRINGS_MB > MAX_PULL_MB)); then
    echo "too large: the pull would bring ${BRINGS_MB} MB and one pull may bring ${MAX_PULL_MB} MB, so nothing was pulled" >&2
    exit 4
  fi
  if ((FREE_KB / 1024 - BRINGS_MB < MIN_FREE_MB)); then
    echo "low space: $((FREE_KB / 1024)) MB free, the pull would bring ${BRINGS_MB} MB and must leave ${MIN_FREE_MB} MB, so nothing was pulled" >&2
    exit 4
  fi
  # `--files-from` keeps the tree's shape, and the collector reads it as one
  # set of files, so a session copied from here is the same session.
  timeout --kill-after=30 "$MAX_SECONDS" "${RSYNC[@]}" || PULLED=$?
fi

# The destination is a copy, so it is pruned to the same window the pull
# reads: without this the copy would grow by a day's transcripts every day
# for ever, and the files it holds are the ones the collector never reads.
find "$DEST" -name '*.jsonl' -type f -mtime +"$MAX_AGE_DAYS" -delete
find "$DEST" -mindepth 1 -type d -empty -delete

FILES=$(find "$DEST" -name '*.jsonl' -type f | wc -l)
SIZE=$(du -sh "$DEST" | cut -f1)
echo "the copy now holds ${FILES} transcript file(s) in ${SIZE}"

if [[ "$PULLED" == "124" || "$PULLED" == "137" ]]; then
  echo "the pull was stopped after ${MAX_SECONDS} seconds; the next one goes on from there" >&2
elif [[ "$PULLED" == "24" ]]; then
  # A transcript the app removed between the listing and the copy.
  PULLED=0
elif [[ "$PULLED" != "0" ]]; then
  echo "rsync ended with code ${PULLED}" >&2
fi
exit "$PULLED"
