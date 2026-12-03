#!/bin/bash
# Prune the collectors' durable Sentry receipt caches.
#
# The receipts are idempotency records: they say which telemetry events have
# already been handed to Sentry, so a re-spooled event is not sent twice.  They
# are written on every pass and were never pruned, so the cache grew for as
# long as the collectors ran and landed on the root filesystem, which is the
# disk with the least room.
#
# The sweep needs no credential, no network and no database.  It reads each
# producer's own checkpoint and removes only the receipts that checkpoint
# proves the collector can no longer need, so it runs as the collector's own
# user and nothing else.
#
# The state root and the checkpoint root are passed in rather than read from
# the collector environment file, because that file holds credentials this
# sweep has no use for and must not hold.
#
# Usage: um-collector-outbox-prune.sh [--dry-run]
set -euo pipefail
umask 077

COLLECTOR_DIR="${UM_COLLECTORS_DIR:?the installed collector directory is required}"
STATE_ROOT="${UM_COLLECTOR_SENTRY_STATE_DIR:?the Sentry outbox root is required}"
CHECKPOINT_ROOT="${UM_COLLECTOR_CHECKPOINT_ROOT:-$HOME/.cache/usage-monitor/collector-state}"
NODE="${UM_NODE:-$HOME/.local/bin/node}"

exec "$NODE" "${COLLECTOR_DIR}/scripts/prune-collector-sentry-outboxes.mjs" \
  --state-root "$STATE_ROOT" \
  --checkpoint-root "$CHECKPOINT_ROOT" \
  "$@"
