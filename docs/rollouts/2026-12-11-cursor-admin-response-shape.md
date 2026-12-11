# Cursor Admin API response shape (2026-12-11)

> **Task:** The Cursor Admin poller refused every response since 2026-11-03, so no billed Cursor usage reached the ledger and [UM-1694](https://linear.app/simple-with-us/issue/UM-1694) stayed open.

## What the API actually returns

The live response was captured on 2026-12-11 from `POST https://api.cursor.com/teams/filtered-usage-events`, using the app's own credential read from the running application process and used in place.  The page still has the documented shape: `totalUsageEventsCount`, `pagination`, `usageEvents` and `period`.  Each usage event carries the documented fields plus two the October docs did not show:

- `usageEventId` — a stable published event id, present and unique on every event
- `product` — the product the usage came from, for example a bot

The zod page and event schemas were strict, so one unknown field on every event refused the whole page.  The poller logged `Cursor Admin API response did not match filtered usage events` once an hour from 2026-11-03 onward.

## What changed

- Known fields are still validated exactly.  Unknown fields are dropped instead of refused, because a field the ledger does not know cannot change a stored number and a new vendor field is not an outage.
- `usageEventId` and `product` are recorded in the event metadata.  The idempotency key still comes from the identity hash, so an event stored before the API published these fields keeps its key and is not written twice.
- The page needs one pagination signal, read from `pagination.hasNextPage` or from a top-level `hasNextPage`.  A page with neither is refused rather than read as the last page, because stopping early would drop billed usage.
- A refused page now names the fields the API sent, by field name only.  No value is included, so the next failure is diagnosable from the log without a second guess.

## Verification

- The patched schema parsed the live response: 100 events, `hasNextPage` true, every event carrying `usageEventId` and `product`.
- `src/lib/__tests__/cursor-admin-poller.test.ts` covers the live shape, the dropped unknown field, the still-refused missing known field, the top-level pagination flag, the metadata, and the key that does not change.
- `tsc --noEmit` is clean and the poller suite passes.

[UM-1694](https://linear.app/simple-with-us/issue/UM-1694)
