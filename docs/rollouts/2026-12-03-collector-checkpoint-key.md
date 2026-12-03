# One collector's checkpoint was filed under a name its outbox never learned

**Date:** 2026-12-03 **Seat:** ZC **Session:** `sess_6ab61beb-b36e-4e27-b44f-5bf2948f67d3`
**Files:** `scripts/lib/collector-sentry-bridge.mjs`, `scripts/prune-collector-sentry-outboxes.mjs`,
`scripts/minimax-runtime-usage-collector.mjs`, `scripts/test-collector-sentry-outboxes.mjs`
**Rows:** UM-1684 (follow-up)

## What was wrong

The receipt sweep finds a producer's checkpoint by the producer's name, and it checks
that the checkpoint file records that same producer.  That is the right rule, because a
watermark authorizes the deletion of receipts and must belong to the collector whose
receipts it would allow to go.

One collector does not use the same name for both.  The minimax collector checkpoints
under its state key, `minimax-runtime`, while its outbox belongs to the producer
`minimax-code`, so the two names never match.  The sweep reported that outbox as
`no-checkpoint` and left it alone, which is the safe answer and the wrong one: the
receipts in that outbox were never pruned, and it is the largest of the six on this
host.  Its checkpoint was written moments before the sweep ran, so the watermark was
there the whole time.

Every other collector uses one name for both, which is why the sweep found four of the
six outboxes and skipped only this one and the botfleet outbox, which has no checkpoint
because no botfleet collector runs here.

## The fix

The collector is the only side that knows both names, so the collector records the key it
checkpoints under, in the identity row the outbox already carries.  The sweep reads that
key and looks the checkpoint up by it, checking that the file records the key it is named
after.  Without the recorded key the sweep still falls back to the producer's own name,
and an outbox whose checkpoint cannot be found is still skipped.

The fallback matters: a checkpoint from another collector must never authorize the
deletion of these receipts, so the match stays exact.

## Verification

`scripts/test-collector-sentry-outboxes.mjs` passes 25 assertions.  The two new ones
cover the outbox whose checkpoint is filed under the collector's state key, which is now
pruned, and the same outbox without the recorded key, which is still skipped and keeps
its receipts.  The first of the two fails against the code before this change.
