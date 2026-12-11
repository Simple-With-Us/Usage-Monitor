# The Infisical scope listing was bigger than the client's own ceiling

**Date:** Dec 11 2026  
**Board:** [UM-1695](https://linear.app/simple-with-us/issue/UM-1695)  
**Shipped in:** `src/lib/infisical-auth.ts`, `src/lib/infisical-provider-sync.ts`

## What the symptom was

The provider credential sync logged one number every tick:

```
[infisical-provider-sync] retained last-known-good credentials for 25 failed mapping(s)
```

Nothing in that line said which mapping failed or why, so the same number appeared
for two completely different faults: a scope whose credential could not
authenticate at all, and a mapping whose key had simply moved to another
project.  The count dropped from 25 to 9 when the dead scope credentials were
replaced with read-only service tokens, and the remaining 9 never moved again.

## The two faults behind the number

**1. Dead scope credentials (fixed earlier the same day).**  The `st`, `ct` and
`shared` machine identities in the app environment answered HTTP 401
"Invalid credentials" at universal-auth login.  A scope that cannot
authenticate fails every mapping that reads from it, so all 25 mappings failed
until the scopes were re-provisioned with read-only, no-expiry, `prod:/`
service tokens.

**2. The st scope was too big to read (fixed here).**  After the credentials
were fixed, 9 mappings still failed — exactly the 9 `st` mappings.  The `st`
scope read failed with `response_too_large`, and the reason was the client's
own ceiling:

| scope | project | secrets | listing response |
| --- | --- | --- | --- |
| st | Socratic Trade | 293 | 165,935 bytes |
| ct | Congress Trade | 188 | 106,074 bytes |
| shared | Shared | 113 | 65,047 bytes |

The sync buffered a JSON body and refused it above **128 KB**
(`MAX_RESPONSE_BYTES` in `src/lib/infisical-provider-sync.ts`).  The `ct` and
`shared` listings fit under that line; the `st` listing did not.  One project
outgrowing a hard-coded byte ceiling made the whole scope unreadable, which
failed every mapping that reads from it on every tick and stopped rotated keys
from ever reaching the app.

## The fix

- The **scope listing** now has its own ceiling of **4 MiB**
  (`MAX_SCOPE_LISTING_BYTES`).  That is an order of magnitude of headroom over
  the largest real listing while still bounding what one response can buffer.
  A login, a token metadata response and a single secret keep the 128 KB
  ceiling, so only the one response that actually grows with the project was
  widened.  The ceiling stays a hard bound: a response over it is still
  cancelled mid-stream rather than buffered.
- The sync now **names every mapping that failed**.  `InfisicalCredentialSyncResult`
  gained a `failures` array carrying the provider, the scope it belongs to,
  the reason (`scope_unreadable`, `secret_read_failed`, `mapping_error`,
  `apply_failed`), the underlying error code and the names the attempt needed.
  The sync logs it as one structured line next to the old counter, so a
  scope-wide read failure can no longer be mistaken for one missing key.
  Names, scopes and error codes only — never a secret value, a token or a
  project path.

## What it changes in production

With the `st` scope readable again, the sync creates the provider rows its
mappings always described but which could never be created while the scope was
unreadable.  Four rows appear under the `SocraticTrade.com` scope:

| provider | credential | note |
| --- | --- | --- |
| hetzner | `HETZNER_API_TOKEN` | only in the `st` project |
| pinecone | `PINECONE_API_KEY` | only in the `st` project |
| sentry | `SENTRY_AUTH_TOKEN` + `SENTRY_ORG` | a different Sentry account from the `ct` scope |
| resend | `RESEND_API_KEY` | the **same** Resend account the `ct` scope already tracks |

The Resend credential is byte-identical in `st`, `ct` and `shared`, so the new
row is the same account the `Congress.Trade` row already polls.  The billing
path groups rows by account identity (`src/lib/provider-billing-account.ts`,
`shared_credential` evidence), so one account is still counted once.

The `st` mappings whose keys exist in no project — `GEMINI_API_KEY`,
`DEEPSEEK_API_KEY`, `OPENROUTER_API_KEY`, `ANTHROPIC_ADMIN_KEY`, `XAI_API_KEY`
— stay `missing`.  That is the honest state: the credential is not in any
scope the monitor reads, so there is nothing to rotate from.  Their provider
rows keep their last-known-good credentials.

## Verification

- Live scope read through the patched module: `st` `synced` (5 available, 7
  missing), `ct` `synced`, `shared` `synced`, `um` `synced`, **failed 0**,
  created 4, unchanged 15.
- `src/lib/__tests__/infisical-provider-sync-scope.test.ts` gained two tests:
  a scope listing larger than the old ceiling still syncs, and a failed
  mapping is named with its scope and error code.
- The shared `src/lib/__tests__/infisical-provider-sync.test.ts` is unchanged:
  the general ceiling did not move, so its oversized-response fixtures still
  describe the same bound.
