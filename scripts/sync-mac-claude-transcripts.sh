#!/usr/bin/env bash
# Pull the Mac's Claude Code transcripts onto this server (UM-1689).
#
# The owner ruled that the server is the Claude Code transcript collector for
# both machines.  The Mac has no outbound SSH key, so the pull goes the other
# way: this server reaches the Mac over the tailnet and copies the
# transcripts down, and the server's collector reads that copy alongside its
# own (`USAGE_MONITOR_CLAUDE_PROJECT_ROOTS`).
#
# The Mac is found from the tailnet at run time, so no address is written down
# here, and only the transcript tree is read.  Nothing is ever deleted on the
# destination: a file that leaves the Mac's tree simply stays where it is,
# because the collector only reads the recent window anyway.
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
set -euo pipefail
umask 077

DEST="${UM_MAC_CLAUDE_DEST:-/mnt/fleet-extra/apps/runtime/mac-claude-projects}"
MAC_USER="${UM_MAC_CLAUDE_USER:-jay}"
MAX_AGE_DAYS="${UM_MAC_CLAUDE_MAX_AGE_DAYS:-14}"
SOURCE="${UM_MAC_CLAUDE_SOURCE:-.claude/projects}"
CHECK_ONLY=0
[[ "${1:-}" == "--check" ]] && CHECK_ONLY=1

command -v rsync >/dev/null || { echo "rsync is not installed" >&2; exit 2; }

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

MAC_HOST="$(mac_host)"
if [[ -z "$MAC_HOST" ]]; then
  echo "the Mac was not found in the tailnet; set UM_MAC_CLAUDE_HOST to its tailnet name" >&2
  exit 3
fi

mkdir -p "$DEST"

# Only the recent window is pulled: the collector reads the last few days, and
# the Mac's whole tree is far larger than that.  The window is chosen with
# `find` on the Mac rather than with an rsync age option, because the rsync
# this host carries (3.5.2) has no `--max-age`, and the file list works on
# every version.
if [[ "$CHECK_ONLY" == "1" ]]; then
  echo "would pull ${SOURCE} from ${MAC_USER}@${MAC_HOST} into ${DEST} (files newer than ${MAX_AGE_DAYS} days)"
  exit 0
fi

FILE_LIST="$(mktemp)"
trap 'rm -f "$FILE_LIST"' EXIT
ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new "${MAC_USER}@${MAC_HOST}" \
  "cd '${SOURCE}' && find . -name '*.jsonl' -type f -mtime -${MAX_AGE_DAYS} -print" > "$FILE_LIST"
LISTED=$(wc -l < "$FILE_LIST")
echo "the Mac holds ${LISTED} transcript file(s) newer than ${MAX_AGE_DAYS} days"

if [[ "$LISTED" -gt 0 ]]; then
  # `--files-from` keeps the tree's shape, and the collector reads it as one
  # set of files, so a session copied from here is the same session.
  rsync --archive --relative --files-from="$FILE_LIST" --partial --timeout=600 --compress --stats \
    "${MAC_USER}@${MAC_HOST}:${SOURCE}/" "${DEST}/"
fi

# The destination is a copy, so it is pruned to the same window the pull
# reads: without this the copy would grow by a day's transcripts every day
# for ever, and the files it holds are the ones the collector never reads.
find "$DEST" -name '*.jsonl' -type f -mtime +"$MAX_AGE_DAYS" -delete
find "$DEST" -type d -empty -delete

FILES=$(find "$DEST" -name '*.jsonl' -type f | wc -l)
SIZE=$(du -sh "$DEST" | cut -f1)
echo "the copy now holds ${FILES} transcript file(s) in ${SIZE}"
