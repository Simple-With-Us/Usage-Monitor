# Antigravity grouped quotas on Linux (CC-252)

The existing per-model collector is still the default. This mode deliberately reads the locally authenticated CLI's dedicated `agy usage --json` command (v1.5.22 or newer) only; it does not collect transcripts, send an agent prompt, run a quota-start nudge, or automatically sign in. A failed, incomplete, or ambiguous reading is not published.

1. Confirm both identity boundaries with the rollout owner: an already configured, approved Antigravity quota source that returns the intended entitlement, and an approved scoped Usage Monitor ingest binding. They are separate: an ingest token cannot authenticate `agy` or substitute for an upstream subscription. The collector never configures login, imports credentials, or provisions a binding. If no approved upstream source for this entitlement exists, leave scheduled collection off. Verify the approved source noninteractively under the exact service identity.
2. From a reviewed Usage Monitor checkout, with the same user runtime/D-Bus context that the service will have, run:
   ```sh
   ANTIGRAVITY_CLI_BIN=/usr/local/bin/agy node scripts/antigravity-usage-collector.mjs --grouped-agy --dry-run
   ```
   Expect exactly four observations: Gemini 5h and weekly, Third-Party 5h and weekly. A missing reset can be valid; a missing fraction, window, or pool is not. Dry-run does not resolve an ingest token or contact Usage Monitor.
3. Use the existing scoped Antigravity ingest binding, a distinct Linux producer instance, and one serialized oneshot service if the pilot verifies. Run with no display and no TTY, under the intended user, without changing the existing Mac collector. Use the same service or host lock for manual verification and scheduled runs. Space failed retries; don't loop on OAuth failures.
4. Before relying on the timer, verify an accepted ingest receipt and all four fresh typed readings in CodeCaps All Sources. This does not make the server a source for From Mac. Check that another account or allowance never supplies a fallback for this one. Test a same-host authentication change from allowance A to B and a control with verified A on both hosts. Machine IDs are not allowance proof; if the allowance cannot be established, keep those sources separate.

The opt-in read bounds runtime and output, suppresses browser helpers, and strips ingest credentials from the subprocess environment. The collector logs only a reason on reader failure, not its raw auth response.
