# UM-1689: one Claude Code call, one event id, on every host that reads it

**Date:** 2026-12-02 **Seat:** MM **Session:** `mvs_a255082786034a6ebcb6fbcb898ae99f`
**Files:** `scripts/lib/session-token-collectors.mjs`, `scripts/claude-usage-collector.mjs`, `scripts/fleet-usage-collector.mjs`, `scripts/test-session-token-collectors.mjs`, `scripts/__tests__/session-token-collectors.test.mjs`, `scripts/collector-sentry-bridge.node-test.mjs`
**Rows:** [UM-1689](https://linear.app/simple-with-us/issue/UM-1689/claude-code-token-events-are-stored-twice)

## Symptom

The same Claude Code call was stored twice.  The Mac runs a transcript
collector and so does the server, both read the same sessions, and both posted
the same usage under two different event ids, so the ledger counted the call
twice.

## What the evidence actually showed

The duplicate was not a collector bug in the usual sense: both collectors were
working as written.  The fault was in the event id.

An event's id is a hash of the producer, the session key, the call's identity
inside the session, the model, the token type and the quantity.  Two of those
terms were derived from where the transcript happened to sit:

- the session key was the transcript's path relative to the collector's home,
  so this server's copy of a session (`projects/-mnt-fleet-extra-Code-Socratic-Trade/39fed919....jsonl`)
  and the Mac's copy of the same session (`projects/ssh-39fed919-.../39fed919....jsonl`)
  hashed to different ids;
- the call's identity inside the session was the line number.

The receiver therefore saw two different events for one call and stored both.
Measured in the production ledger, the cross-instance duplicate groups were
11,151 rows on Nov 29, 18,276 rows on Nov 30 and 12,024 rows on Dec 2, each
group equal to the smaller host's row count for that session.

The Mac holds 82 project folders: 49 `ssh-<session-uuid>` shadows of sessions
that ran on this server, and 33 folders of sessions that ran on the Mac
itself.  Seventeen of the shadows are sessions this server still holds, and 32
exist only on the Mac, so a rule that skipped every `ssh-` folder on the Mac
would have thrown away real usage.

## The fix

An event's id now names the CALL, not the place the transcript sits.

- The session key is the transcript's own `sessionId`, the string the session
  carries on every line, which is the same in every copy of that session on
  every host.  A transcript with no `sessionId` of its own falls back to the
  file's own name, which is the same in every copy of that file.
- The call's identity inside the session is the call's own `message.id`, which
  is the same in every copy of the transcript and does not move when the
  message grows new blocks.  A line with no message id falls back to the line
  number, as before.
- The collector no longer stamps `host.name` on a transcript row.  The batch's
  `producerInstanceId` already records which machine sent the event, and the
  receiver already ignores that label when it compares a replay with the row it
  stored.  A second host label would have made the same call, posted by this
  host and by the Mac, compare as an idempotency CONFLICT rather than as a
  duplicate, because the two posts would have differed only in that label.

The session key needed one more property than "the same on every host": it has
to name the session rather than the file.  Every subagent transcript carries
its PARENT session's id, so a key of the session id alone would give two
subagents of one session the same key; measured over the server's 463 subagent
transcripts, that scheme produced 6 key collisions.  The call's own message id
separates them, and the key the collector derives is the session id plus, for
a file that is not the session's own transcript, the file's own name.

## Verification

- The real data settles it.  For the session `39fed919-b9a5-4ec5-b4bb-16bc76432fb4`,
  which both hosts hold, this server's copy yields 2,153 events and the Mac's
  copy 2,145: **all 2,145 of the Mac's event ids are identical to the
  server's**, and the server's 8 extra events are the calls the session made
  after the Mac took its copy.  A subagent transcript of the same session,
  nested under `subagents/` on the server and flat beside the session on the
  Mac, gives 32 events with 32 identical ids.
- Over the server's whole transcript tree (547 files, 114,141 usage lines) the
  new key produces 51,450 keys with **no** collision.  Every one of those
  lines carries a `message.id`, so the line-number fallback is not used in
  practice; over both hosts, the 100 `journal.jsonl` files carry no usage rows
  at all, so their shared file name never becomes an event id.
- `npm run test:session-token-collectors` passes, including new assertions for
  the same call on two hosts, a call copied into another file of the session, a
  transcript with no `sessionId`, two calls in one session staying separate,
  and the collector not stamping a host label.
- `npx vitest run --config scripts/vitest.collectors.config.mjs` passes: 122
  tests over 4 files, including two new cross-host cases and the collector
  suite's own cleanup tests.
- `npx eslint` over the changed files is clean.

## The re-key, and what the cleanup has to do about it

An id that names the call cannot also be the id the old path-derived scheme
sent, so every Claude event re-keyed once, when the collector's next pass
re-posted its 60-minute overlap window.  The rows already stored keep their old
ids; the re-posted window is stored a second time under the new id.

That is a one-time cost, bounded by one overlap window, and it lands in the
window where the collector re-posts what the receiver already has.  The
duplicate cleanup therefore has to keep the NEWEST row of each (call id, label,
occurrence) group and drop the older ones: the oldest rows of a group are the
ones the collector will never post again, while the newest is the one the
current scheme will keep re-posting as a duplicate.  Keeping the oldest row
instead would let the duplicate come back on the next pass.

## The size of the re-key, measured

The re-post after this change is one hour wide, and that is what decides how
the cleanup reads the ledger.

The collector resumes from its checkpoint minus a sixty minute replay
overlap, and the checkpoint is the last pass's watermark, so the first pass
after the change re-posts the last hour of calls under the new ids and
nothing older.  The live state file on this host carries the checkpoint, and
the last pass logged that it parsed its events over a sixty minute window,
which is the overlap and not the lookback.

So a (call id, label, occurrence) group holds two old rows and one new row
only for the calls inside that hour.  Every older duplicated call keeps two
old rows and no new row, and there the keeper is one of the two old rows,
because the collector will never post those calls again.  An old row can only
be kept safely once the Mac's collector is retired, because until then its
next pass writes the same old-id rows back.

The stored `session.id` and `call.id` metadata are unchanged by this change:
the session id was already the transcript's own session id and the call id
was already the message id.  The group key is therefore the same in both id
generations, and the two old rows and the new row of one call land in one
group.

## The ledger, measured live from inside the app container

Over the twenty-four hours to Dec 2, the claude-code producer held 47,809
rows in 23,508 call groups, and 23,505 of those groups were duplicated across
the two hosts: the Mac's collector wrote 23,535 rows and this server wrote
23,508 rows for the same calls.  The whole claude-code ledger holds 1,302,926
rows.  That is the live cost of the defect, and it is what the cleanup has to
remove.

## The fallback session key, and the third id generation

A transcript line that carries no `sessionId` of its own falls back to the file's name as the session key.  The name alone is not an identity: two different transcripts can carry the same name - a session resumed into a file that kept an old name, a transcript copied into a flat folder - and the two collapse into one key, so one of their calls is dropped as a duplicate of the other.  The transcript's own first line is the discriminator: it is the same bytes in every copy of the file on every host, and it does not move when the transcript grows, because Claude Code appends to the end of the file.

That adds a third id generation, and it is a small one.  Over the seven days to Dec 2, 60 of the 108,928 claude-code rows carried no `session.id` at all, and all 60 were written by the Mac's collector.  The other 108,868 rows name their session, and their ids are the ones the second generation covers.

The rows without a session id carry no `call.id` either, so they do not share the (call id, label, occurrence) group of the rows that do.  The cleanup's keeper for them is their own fallback key: the file's name and the file's first-line digest.

## Follow-ups, deliberately not in this change

- **The server has to collect for both hosts.**  This change makes one call
  carry one id, so a second collector reading the same transcript can no longer
  double-store it, but the owner asked for the server to be the only Claude
  Code collector for both machines.  That needs the Mac's transcript tree on
  the server (it has no outbound SSH key, so the server pulls it over the
  tailnet) and the Mac's own Claude collector retired afterwards.
- **The rows already stored still have to be cleaned.**  The rows the two
  hosts stored under their own ids are still in the ledger and still count
  twice.
- The Mac's installed collector copy is still on the old code, so it keeps
  posting the old ids until it is refreshed; the duplicate only stops for the
  calls both hosts read once both collectors run the new code.
