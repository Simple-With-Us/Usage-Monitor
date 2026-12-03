# The collector's Sentry receipt cache was never pruned

**Date:** 2026-12-03 **Seat:** ZC **Session:** `sess_6ab61beb-b36e-4e27-b44f-5bf2948f67d3`
**Files:** `scripts/lib/collector-sentry-bridge.mjs`, `scripts/prune-collector-sentry-outboxes.mjs`,
`scripts/test-collector-sentry-outboxes.mjs`, `package.json`, `.github/workflows/ci.yml`
**Rows:** UM-1684

## What was wrong

Three things, all measured on the server.

**The outbox is never pruned.**  The receipts are idempotency records that say which
telemetry events have already been handed to Sentry, so a re-spooled event is not sent
twice, and `pruneCollectorSentryReceipts` already knows how to delete them safely: it
needs the producer's verified checkpoint and refuses to remove a receipt the collector
might still need to replay.  Nothing ever called it, so the `metadata` table of every
outbox was empty, there was no `receipt_prune_boundary` key anywhere, and the receipts
accumulated for as long as the collectors ran.  At the observed rate of roughly 12,800
events a day the 180-day window would hold several gigabytes.

**Two outboxes are dead weight from collector instances that no longer exist.**  The
outbox directory name is a hash of the producer id, the producer instance id, the
destination and the endpoint, so every instance gets its own directory and nothing can
tell a dead instance's directory from a live one by name.  Two of them had stopped
growing on 2026-11-23 and 2026-11-24, at the moment the fleet's collector instances were
replaced, and nothing has written to them since.

**The outbox root was on the root filesystem.**  `COLLECTOR_SENTRY_STATE_DIR` was unset,
so the cache landed in `~/.cache/usage-monitor/sentry-outbox` on the disk that is
already the tightest.

## The fix

The bridge now records which producer an outbox belongs to, in an identity row written
next to the receipts.  The outbox directory is named by a hash of the identity, so that
row is the only way to map a directory back to the producer whose checkpoint governs its
receipts, and it is written on every pass, so an outbox learns its own producer without
anyone naming it.

`scripts/prune-collector-sentry-outboxes.mjs` is the sweep that finally runs the prune.
It reads the producer from the identity row, or from the platform a receipt's own
payload names for an outbox written before the row existed; it reads the producer's
checkpoint, and without one it prunes nothing, because there is no way to prove a
receipt is no longer needed; and it prunes in batches until it stops removing anything.

The sweep also answers which instances are still alive.  The evidence it trusts is the
last delivery the outbox made, because a prune removes receipts but never rewrites
`sent_at`, while the database file's own timestamp moves every time the sweep opens it.
An outbox that has neither delivered nor been written for the orphan window, and that
holds no receipts left, is reclaimed; one that still holds receipts is reported, so an
operator can see it without the sweep guessing.

## The host

`COLLECTOR_SENTRY_STATE_DIR` now points at the fleet volume, and the cache was moved
there with a per-file SHA-256 verification of every byte.  The root filesystem's copy is
gone and the 278 MB of receipts now live on the volume that has the room.

## The host wrapper

`scripts/ops/um-collector-outbox-prune.sh` runs the sweep on the host.  It takes the
state root and the checkpoint root as arguments and never reads the collector environment
file, because that file holds credentials the sweep has no use for and must not hold.  It
refuses to run without the paths it needs, so a misconfigured cron entry fails loudly
instead of sweeping the wrong tree.

## Verification

`scripts/test-collector-sentry-outboxes.mjs` passes 18 assertions, covering the
identity row, the prune of what a checkpoint makes prunable, the receipt the collector
might still replay, the receipt that was never sent, the outbox with no known producer,
the producer with no checkpoint, a corrupt checkpoint, an outbox whose producer only its
receipts name, the orphan that is reported rather than removed, the empty orphan that is
reclaimed, the live outbox that is never touched, the dry run that removes nothing, the
prune that writes nothing when it removes nothing, the orphan that is still reported
after a second sweep, the outbox whose receipts cannot be read, the outbox that fails
without stopping the others, and the malformed payload that names no producer.{g}Each of
the five new ones was run against the code before the change and fails there.

The sweep was also run against this host's real outbox, read-only, and matched four of
the six outboxes to their producers and their checkpoints.  The fifth names a platform
the checkpoint file does not use, and the sixth is empty, and both learn their producer
on the next collector pass, because the identity row is written every pass.

That test file was in neither `npm run verify` nor CI, so the rules that decide which
receipts may be deleted were ungated, and it is now `npm run test:collector-outbox-prune`,
in the verify chain and in CI.

## What the review changed

Five findings came back on the first review, and four of them were real defects in
the sweep itself.

**The sweep's own write kept a dead outbox looking alive.**  The prune recorded the
boundary in a transaction it committed even when it removed nothing, and that write
moves the outbox's file timestamp, which is the very signal the sweep reads to decide
whether an instance is still alive.  So a dead outbox holding receipts was reported
once and then never again, and the file the sweep measures as "last written" was the
sweep's own last write.  A prune that removes nothing now writes nothing: the delete
is rolled back, and the boundary records the last cutoff at which receipts were
actually removed, which is what it is an audit of.  This was measured rather than
assumed: a read-only open of the outbox leaves the timestamp alone, a delete of no
rows followed by a rollback leaves it alone, and the committed boundary write is the
one that moved it.

**One outbox that could not be swept stopped every other one.**  The loop had no error
handling, so a busy or corrupt database aborted the whole run.  Each outbox is now
swept on its own, and an outbox that failed is reported and the sweep continues.

**A receipt payload was read before it was validated.**  The producer id was taken
from a payload that had been parsed but never checked against the shape the collector
writes, so a malformed payload could decide which producer's checkpoint governs an
outbox, and the checkpoint is what proves a receipt may be removed.  The payload and
the identity row are now parsed through a Zod schema, and a payload that does not
match is not trusted at all.

**An unreadable outbox was reported as an empty one.**  A count that could not be
read returned zero, and zero is the sweep's signal that an outbox holds nothing and
can be reclaimed, so a database that could not be opened was deleted with receipts
nobody had inspected.  The count is now null when it cannot be read, and the sweep
reports such an outbox and leaves it alone.

A second round of findings came back on the same review, and they were about the
sweep's judgement rather than its plumbing.

**A watermark was used without proving whose it was.**  The checkpoint file's own
version and producer id were ignored, so a checkpoint that belonged to another producer
could authorize the deletion of receipts the collector might still replay.  The file
now has to record version 1 and this producer, or it is not a watermark.

**The checkpoint was looked up by the wrong name.**  The checkpoint file is named after
the collector's STATE KEY, which is not always the producer id: the minimax collector
writes `minimax-runtime.json` for the producer `minimax-code`, so the lookup missed and
that outbox was never pruned.  The checkpoint root is scanned now, and the file that
records the producer is the one that answers.  This also removed the collision between
two producer ids that sanitize to the same file name.

**A watermark dated in the future was accepted.**  A host with a skewed clock, or one
whose clock moved backwards, produced a watermark that made the prune throw and took the
rest of the sweep with it.  A future watermark is not a watermark, and the outbox is
skipped instead.

**A threshold that did not make sense disabled the deletion gate.**  `--orphan-after-days`
was parsed and never checked, and a non-numeric or non-positive value compares false, so
every empty outbox would have been deleted however recently it was written.  The
threshold is now checked before the sweep runs, because it decides whether a directory
is deleted, and `--retention-days` is checked at the command line, because it only decides
how much history is kept.

**An outbox with no checkpoint could never be reclaimed.**  The skip for a missing
checkpoint came before the reclaim decision, so an empty outbox whose instance was gone
stayed forever.  A missing checkpoint means no receipt may be deleted, and the reclaim of
an empty, long-idle outbox needs no watermark, so that decision is made either way.

**The prune could block the collector's own write.**  The sweep and the collector share
the outbox, and the collector's lock timeout is short, so a prune that overlapped a
collector pass could make the collector's write fail.  The batch is smaller now, so each
transaction holds the lock for less time, and a busy database is retried instead of
failing the collector's pass.
