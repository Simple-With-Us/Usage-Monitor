# UM-1686: the collectors dropped the ingest acknowledgement counters on the way back

**Date:** 2026-12-02 **Seat:** MM **Session:** `mvs_a255082786034a6ebcb6fbcb898ae99f`
**Files:** `scripts/lib/session-token-collectors.mjs`, 16 collector scripts, `scripts/test-session-token-collectors.mjs`
**Rows:** [UM-1686](https://linear.app/simple-with-us/issue/UM-1686/the-ingest-ack-the-collectors-receive-can-report-events-as-received)

## Symptom

UM-1686 was filed with a claim about the ingest acknowledgement: the ack a
collector receives can report events as received with none of them persisted,
duplicated or rejected, and the sender advances its watermark on it, so the
batch is never retried.  The shape quoted in the issue was a log line reading
`received=63, persisted=0, duplicates=0, pruned=0, rejected=0`.

## What the evidence actually showed

The receiver was never wrong.  The five counters the ingest route returns do add
up: `persisted + duplicates + pruned + rejected === received`, because a
replayed event is counted as a duplicate and a retention-tombstoned one as
pruned.

The counters were dropped on the way back to the collector.  `postUsageBatches`
in `scripts/lib/session-token-collectors.mjs` summed only `received`,
`persisted`, `rejected` and `conflicted` out of the parsed acknowledgement, so
every collector printed `duplicates: ack.duplicates ??  0`, which is a hard zero
whatever the receiver said.  The `dryRun` flag in the same log line is the
collector's own flag, so the shape of the ack says nothing about which service
answered, and the telemetry hub is not in this path at all: the collectors post
straight to `USAGE_MONITOR_INGEST_URL`.

Nothing was lost.  `isCompleteUsageIngestAck` refuses an ack that does not add
up, so the collector retried the batch 8 times before failing loudly, and the
production ledger holds 398 `claude-code` rows in exactly that window with
continuous daily counts on either side of it.

## The fix

The counters now travel with the acknowledgement all the way to the collector's
log line, and a batch whose counters do not add up says so out loud.

- `postUsageBatches` accumulates `duplicates` and `pruned` next to the counters it already had, returns all six, and includes the conflict-isolation halved path (`postBatchIsolatingConflicts`), which now carries the two new counters through its own recursive total.
- A new exported `usageIngestAckAddsUp` holds the invariant: every received event is persisted, a duplicate, pruned, rejected, or one of the conflicts the pass isolated.  A batch that fails the invariant is logged as a warning rather than quietly reported as a normal pass.
- Every collector's ack log line prints the full counter set, so the next reader can see the numbers that were actually reported instead of three of them.
- The deepseek collector's reducer and the fleet collector's per-seat totals were the two places that rebuilt the counters from parts; both now sum `duplicates`, `pruned` and `conflicted` with a zero default, so an injected acknowledgement that answers without them cannot turn a count into `NaN` on the log line.

## Verification

- `npm run test:session-token-collectors` passes, including 7 new assertions: the duplicate counter reaches the collector, a fully duplicated batch adds up, a pruned batch adds up, a batch with an isolated conflict adds up, the shape UM-1686 reported does not add up, and a counter-less acknowledgement still counts as zero.
- `npx eslint` over all 18 changed files is clean.
- The full `vitest` suite and `npm run test:collector-runtime` cannot run in this server worktree: the native `better_sqlite3` module fails to self-register through the symlinked `node_modules`, and the collector-runtime gate wants Node 24 while the host runs Node 22 (the known UM-1681 limitation).  Both fail identically on the clean baseline, and the `node --test` collector suites fail on the same 16 files before and after the change, so CI on Node 24 is the authoritative gate here.
- Kody reviewed the branch: two findings (the deepseek reducer's missing counters and the fleet totals' missing zero defaults) were answered and fixed in `7b660f4e`, and both threads are resolved.

## Follow-ups, deliberately not in this change

The opencode collector advances its checkpoint one interval per run while its
backlog runs from June to November, so it re-posts about 36,605 already-stored
events every 15 minutes.  Every one of those acknowledgements is a pure
duplicate, and the run logs 1,582 error-ish lines including HTTP 500 retries. 
No data is lost and no cost is double counted, but the noise hides real
failures, so it wants its own change rather than a ride along here.

The Sentry leg of this audit was verified from the telemetry hub's durable
records (the delivered-batch offset, the sent receipts, the empty quarantine and
the clean journal) rather than by querying Sentry, because Sentry's own API is
not readable from this host: the available token lacks `org:read` and gets a
403.
