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
# original here, so those folders are left out when the original is found.
#
# The Mac is found from the tailnet at run time, so no address is written down
# here, and only the transcript tree is read.  Nothing is ever deleted on the
# Mac.  The copy here is pruned to the recent window, and it drops the chats
# whose original is on this server.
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
#   UM_MAC_CLAUDE_MIN_FREE_GB  free space to leave on the volume (default: 10)
set -euo pipefail
umask 077

DEST="${UM_MAC_CLAUDE_DEST:-/mnt/fleet-extra/apps/runtime/mac-claude-projects}"
MAC_USER="${UM_MAC_CLAUDE_USER:-jay}"
MAX_AGE_DAYS="${UM_MAC_CLAUDE_MAX_AGE_DAYS:-14}"
SOURCE="${UM_MAC_CLAUDE_SOURCE:-.claude/projects}"
OWN="${UM_MAC_CLAUDE_OWN:-$HOME/.claude/projects}"
MAX_SECONDS="${UM_MAC_CLAUDE_MAX_SECONDS:-2700}"
MIN_FREE_GB="${UM_MAC_CLAUDE_MIN_FREE_GB:-10}"
CHECK_ONLY=0
[[ "${1:-}" == "--check" ]] && CHECK_ONLY=1

for tool in rsync flock timeout; do
  command -v "$tool" >/dev/null || { echo "$tool is not installed" >&2; exit 2; }
done
for number in "$MAX_AGE_DAYS" "$MAX_SECONDS" "$MIN_FREE_GB"; do
  [[ "$number" =~ ^[0-9]+$ ]] || { echo "not a whole number: $number" >&2; exit 2; }
done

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

SIZES="$(mktemp)"
FILE_LIST="$(mktemp)"
trap 'rm -f "$SIZES" "$FILE_LIST"' EXIT
# The `true` is for a file that goes away while it is being listed.
timeout --kill-after=30 300 ssh "${SSH_OPTIONS[@]}" "${MAC_USER}@${MAC_HOST}" \
  "cd '${SOURCE}' && { find . -name '*.jsonl' -type f -mtime -${MAX_AGE_DAYS} -exec du -kl {} +; true; }" > "$SIZES"
LISTED=$(wc -l < "$SIZES")
echo "the Mac holds ${LISTED} transcript file(s) newer than ${MAX_AGE_DAYS} days"

# A folder is left out only when its name is `ssh-` and a full session id, and
# this server's own tree holds that session's transcript.
LEFT_OUT=0
while IFS= read -r folder; do
  id="${folder#ssh-}"
  [[ "$id" =~ ^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$ ]] || continue
  compgen -G "$OWN/*/$id.jsonl" >/dev/null || continue
  LEFT_OUT=$((LEFT_OUT + 1))
  awk -F '\t' -v start="./$folder/" 'index($2, start) != 1' "$SIZES" > "$FILE_LIST"
  cp "$FILE_LIST" "$SIZES"
  if [[ -d "$DEST/$folder" ]]; then
    find "$DEST/$folder" -name '*.jsonl' -type f -delete
  fi
done < <({ cut -f2 "$SIZES" | cut -d/ -f2; ls -1 "$DEST"; } | grep '^ssh-' | sort -u)
[[ "$LEFT_OUT" == "0" ]] || echo "left out ${LEFT_OUT} chat(s) whose original is on this server"

cut -f2 "$SIZES" > "$FILE_LIST"
WANTED=$(wc -l < "$FILE_LIST")

# The volume also holds the database backups, so a pull that would take the
# last of its space does not start.
WANTED_KB=$(awk -F '\t' '{ sum += $1 } END { printf "%d", sum }' "$SIZES")
HAVE_KB=$(du -sk "$DEST" | cut -f1)
FREE_KB=$(df -Pk "$DEST" | awk 'NR == 2 { print $4 }')
[[ "$FREE_KB" =~ ^[0-9]+$ ]] || { echo "the free space could not be read, so nothing was pulled" >&2; exit 4; }
ADDS_KB=$((WANTED_KB > HAVE_KB ? WANTED_KB - HAVE_KB : 0))
if ((FREE_KB - ADDS_KB < MIN_FREE_GB * 1024 * 1024)); then
  echo "low space: $((FREE_KB / 1024 / 1024)) GB free, and the pull must leave ${MIN_FREE_GB} GB, so nothing was pulled" >&2
  exit 4
fi

PULLED=0
if [[ "$WANTED" -gt 0 ]]; then
  # `--files-from` keeps the tree's shape, and the collector reads it as one
  # set of files, so a session copied from here is the same session.
  timeout --kill-after=30 "$MAX_SECONDS" \
    rsync --archive --relative --files-from="$FILE_LIST" --timeout=600 --compress --stats \
    --temp-dir="$INCOMING/temp" --partial-dir="$INCOMING/partial" --rsh="ssh ${SSH_OPTIONS[*]}" \
    "${MAC_USER}@${MAC_HOST}:${SOURCE}/" "${DEST}/" || PULLED=$?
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
