# The ledger counted every cross-host Claude Code call twice

**Date:** 2026-12-03 **Seat:** ZC **Session:** `sess_6ab61beb-b36e-4e27-b44f-5bf2948f67d3`
**Files:** `scripts/plan-claude-cross-host-duplicate-cleanup.mjs`,
`scripts/lib/claude-duplicate-stored-plan.mjs`,
`scripts/__tests__/claude-cross-host-duplicate-cleanup.test.mjs`, `.github/workflows/ci.yml`
**Rows:** UM-1689 (the stored-row cleanup half)

## What happened

Two collector instances can each hold a copy of the same Claude Code transcript, and each
posts the same call.  Before the identity fix landed, the event id hashed the transcript's
path relative to the collector's home, so this server's copy of a session and the Mac's
`ssh-<session-uuid>` shadow of it hashed differently, and the receiver stored both.

So the ledger holds one call twice, and the token and cost totals count it twice.

## What was measured

Grouping the ledger's `claude-code` rows on the transcript's own session id, the message id
inside it, and the label, with a non-null message id, gives 447,209 groups over 996,186
rows, and 448,977 of those rows are beyond the first row of their group.

- 444,970 groups span both hosts, and every one of those pairs agrees on the model, the
  quantity and the occurrence, so they are two copies of one call and not two calls.
- 1,770 groups hold three rows: the server's old copy, the Mac's old copy, and the row the
  collector wrote after the identity fix, which re-posts its overlap window under one event
  id per call.
- 98,914 groups are a single row on one host, and those are the server's own rows.  They
  are not touched.

The duplicated rows run from 2026-10-30 to 2026-12-02, which is the whole period the two
collectors both held the Mac's transcripts.  The fix closed it: the rows written after it
carry the new event id and a single host.

The double counting is worth 42,816,971,749 cache-read tokens, 796,940,781 cache-creation
tokens, 90,771,388 output tokens and 223,088 input tokens.

Every one of those rows is still raw.  The daily rollups stop at 2026-10-24, so the
duplicated period has not been rolled up yet and correcting the raw rows corrects the
totals the owner sees.

## The trap that is worth writing down

The group key has to require a non-null message id.

- 133,443 rows carry a session id and no message id.
- 180,250 rows carry no session id at all.

A key that falls back to the session alone collapses a whole session into one group, and
the largest such group holds 20,508 rows.  A cleanup built on that key would delete a
session's events on the strength of a coincidence.

## The fix

`scripts/plan-claude-cross-host-duplicate-cleanup.mjs` finds the groups and writes a proof
manifest: for every row that is a copy, it names the row that is the keeper.  It mutates
nothing.

The keeper is the NEWEST row of the group.  That is the row the collector will post again:
the current scheme re-posts its overlap window under one event id per call, so the newest
row is the one a future post dedupes against, and the older rows are the ones the collector
will never post again.  Keeping an older row instead would let the duplicate come back on
the next pass.

A group is only cleaned when the copies really are copies.  The rows must agree on the
label, the model, the quantity and the occurrence, they must differ in the host dimension,
which is what names the instance that stored a row, and they must agree on the project: two
calls that share a session and a message id but not a project are two different calls, and
they are left alone.

The stored plan library gained the host dimension, so a cross-host pair is a candidate and a
pair from one instance is not.  A within-transcript pair still has to agree on every key,
exactly as before.

## Verification

`scripts/__tests__/claude-cross-host-duplicate-cleanup.test.mjs` passes 17 assertions, and the
existing cleanup suites still pass 30, for 47 in total.  They cover two copies held by two
instances, a pair that differs in any part of the call, a pair that disagrees on the
project, a pair from one instance, the keeper as the newest row and the keeper not
depending on the order the rows arrive in, a row that is not a copy of the keeper, two
labels in one session, and the stored plan accepting a cross-host pair while refusing a
same-host one and a pair that disagrees on the project.  Five of them run the plan
against a real SQLite ledger, which is the only way to see what the query does: the
group whose newest row was written after the window ended, the group whose newest row
has a shape the library refuses, the two rows of one instance, the run without a window,
and the agreement between the plan's query and the library's matcher.

The plan was run against the production ledger, read-only: 447,209 groups, 448,977
candidates, 447,209 keepers, and 2 rows that were not proven copies and were left alone.

## What the review changed

Four findings came back on the first review, and every one of them changed what the
plan may do.

**The keeper could be an older row than the group really holds.**  The window was applied
inside the query that numbered the groups, so a group whose newest row was written after
the window ended had its newest in-window row nominated instead.  That row and the
group's real newest row would both survive, and the pair could never be cleaned by any
later run.  The numbering now runs over every row of the shape, and the window applies to
the candidate side only: the keeper is the group's newest row, whichever side of the
window it was written on.

**A row the cleanup library would refuse could be nominated as the keeper.**  The plan's
query filtered on the source, the metric type and the unit, and the shape the library
checks - the provider, the service, the collector, the billing mode, the confidence and
the fields a poll or a verification would have filled in - was never applied to the
plan's side.  A group whose newest row failed those checks had that row nominated, the
library refused the pair, and the plan's count of removable rows was higher than the
cleanup would remove.  The shape now lives in the library, once, and both the plan's
query and the library's matcher read it from there.

**The plan kept its own copies of the metadata key lists.**  The keys that name the
host and the project are the ones that decide whether two rows are two copies, and a
copy of the list in the plan could drift from the library's without anything failing:
the plan would count the candidates and the library would refuse them one by one.  The
plan imports the library's lists now.

**The plan held the whole ledger in memory.**  The window was optional, so a run
without one materialized every matching row at once, and the manifest could grow past
the size the cleanup reads.  The window is required now, the rows are streamed out of
the database one at a time rather than collected, and the manifests are written as the
rows pass.

The plan also carried two raw NUL bytes, where the group key is built.  Git read the
file as binary, so the plan could not be reviewed as text and its history could not be
read; the separator is written as its escape now, which is the same value at runtime.
