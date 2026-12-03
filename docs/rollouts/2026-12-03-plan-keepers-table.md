# The plan read 142 GB to join against a window function

**Date:** 2026-12-03 **Seat:** ZC **Session:** `sess_6ab61beb-b36e-4e27-b44f-5bf2948f67d3`
**Files:** `scripts/plan-claude-cross-host-duplicate-cleanup.mjs`,
`scripts/__tests__/claude-cross-host-duplicate-cleanup.test.mjs`
**Rows:** UM-1689 (follow-up)

## What was wrong

The plan finds each group's keeper with a window function over every eligible row, and
then joins each candidate row to its group's keeper.  SQLite cannot look a group up
inside a query that computes `ROW_NUMBER()` over it, because there is no index on that
query's result, so the join became a nested loop that scanned the whole set once for
every row.  On the production ledger - about 900k eligible rows over 551k groups - the
plan read 142 GB and never finished.  The same query with the keepers materialized into
a table with an index on the group read 3.5 GB and finished in minutes.

The plan was correct throughout.  It was the shape of the query that was wrong, and it
was wrong in a way that only shows up at production scale: a ledger of a few thousand rows
answers the same question in the same time.

## The fix

The keepers are materialized into a temporary table with an index on the group, and the
join looks the keeper up in it.  A temporary table lives in SQLite's own temp store, so
a connection opened read-only can still hold one, and the plan's read-only connection
never writes the ledger.

Two details matter inside the query.  The partition keys are compared with `=` and not
with `IS`, because `IS` cannot use an index and the session id and the message id are
never null.  The label may be null, so it is compared with `IS` and the index is used
for the two keys that precede it.

A test reads the query plan and asserts that the keeper is looked up through an index
rather than scanned, so the shape cannot quietly go back to a scan.

## What did not change

The plan's results are the same.  The same 448,977 candidates, the same four manifests,
the same keeper for each group, and the same rows left alone.
