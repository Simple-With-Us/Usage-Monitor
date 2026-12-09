# Antigravity grouped quotas on Linux (CC-252)

The existing per-model collector is still the default. This mode deliberately reads the locally authenticated CLI's `/usage` command only; it does not collect transcripts, send an agent prompt, run a quota-start nudge, or automatically sign in. A failed, incomplete, or ambiguous reading is not published.

1. As the intended Linux collector user, finish the interactive personal OAuth flow if necessary. End that terminal and verify the same user's login can be reused noninteractively. Never copy credentials from another installation.
2. From a reviewed Usage Monitor checkout, with the same user runtime/D-Bus context that the service will have, run:
   ```sh
   ANTIGRAVITY_CLI_BIN=/usr/local/bin/agy node scripts/antigravity-usage-collector.mjs --grouped-agy --dry-run
   ```
   Expect exactly four observations: Gemini 5h and weekly, Third-Party 5h and weekly. A missing reset can be valid; a missing fraction, window, or pool is not. Dry-run does not resolve an ingest token or contact Usage Monitor.
3. Use the existing scoped Antigravity ingest binding, a distinct Linux producer instance, and one serialized oneshot service if the pilot verifies. Run with no display and no TTY, under the intended user, without changing the existing Mac collector. Use the same service or host lock for manual verification and scheduled runs. Space failed retries; don't loop on OAuth failures.
4. Before relying on the timer, verify an accepted ingest receipt and all four fresh typed readings in CodeCaps All Sources. This does not make the server a source for From Mac. Check that another account or allowance never supplies a fallback for this one.

The opt-in read bounds runtime and output, suppresses browser helpers, and strips ingest credentials from the subprocess environment. The collector logs only a reason on reader failure, not its raw auth response.
