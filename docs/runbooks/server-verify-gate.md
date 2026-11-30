# Running the Usage Monitor verify gate on the fleet server

**Why this exists:** `npm run verify` is the full gate, and CI on `ubuntu-latest` runs it.
Two of its steps cannot complete on the fleet server, for reasons that are the host's
shape rather than the change under test.  A seat working on the server therefore had
three bad choices: trust CI alone, skip two steps silently, or watch the gate hang.

The supported answer is a runner that reads the same chain, drops exactly those two
steps by name, says so out loud, and runs everything else in the same order.

## Before you start: the Node runtime

The first step of the chain is `npm run test:node-runtime`, and it asserts the running
interpreter against the pinned floor in `package.json` (`>=24.14.0 <25`).  The fleet
server's default `node` is v22, so on that host the gate stops at step 1 with a runtime
mismatch.  That is the host's shape rather than a product defect (UM-1662), and the fix
is to put the pinned runtime first on `PATH`.  The repo pins `24.22.3` in
`.node-version`, and the gate accepts any `24.x` at or above the `24.14.0` floor, so the
version below is the pin and the floor is what the check enforces:

```bash
export PATH="/mnt/fleet-extra/apps/cli/cursor/current:$PATH"
node --version   # v24.22.3 is the repo pin; any 24.x at or above 24.14.0 passes the gate
```

A dependency tree installed under v22 also fails under Node 24, because a native module
built for the other runtime carries the wrong ABI, so install the dependencies under the
pinned runtime too.  Without the `PATH` line, the first non-zero step of the gate reads
like a broken change instead of a host precondition.

## The two steps the fleet server cannot run

| Step | What happens on the fleet server | Why it is the host, not the code |
| --- | --- | --- |
| `test:backup-concurrent-startup` | Hangs with no output at all and never exits. | The step builds a 30 MB SQLite fixture and runs the pre-migration backup twice; on this server the child never returns and the log stays zero bytes. |
| `test:collector-runtime` | Fails at `scripts/test-local-collector-runtime.mjs` on `Git executable mode validates under a restrictive checkout umask`. | The step sets `umask 0o077` and asserts a checked-out collector file lands at mode `0700`.  The fleet server's filesystem does not give that mode, so the assertion fails even though the lane checkout is clean and the change touches neither file. |

Both pass on `ubuntu-latest`, so both are covered by CI.  The failure is reproducible and
deterministic on this host, and neither is a Usage Monitor defect.

## The supported server-side gate

```bash
npm run verify:server
```

It runs the same steps as `npm run verify`, in the same order, minus the two above.  The
runner:

- reads the chain from `package.json`, so the two lists cannot drift apart;
- prints every step it will run and every step it drops, with the reason and the
  Linear id;
- stops at the first failing step, like the `&&` chain it mirrors;
- changes nothing in the `verify` chain itself.

A green `npm run verify:server` is a server-side pre-flight, never a substitute for CI.
The skipped steps still need a CI run, and the PR is green only when CI is green.

## Useful forms

```bash
node scripts/verify-server.mjs --list         # print the plan and exit
node scripts/verify-server.mjs --only <step>  # run one step of the chain by name
node scripts/verify-server.mjs --with-skipped # also attempt the two skipped steps
```

`--only` is the way to run one step on the server without running the whole gate, and
`--with-skipped` is the way to find out whether a host that is not this one can run the
two steps.

## What is not allowed

- Do not delete or weaken either step's assertion to make the server gate green.  The
  file-mode check is a real security check on collector files, and the concurrent
  startup check is a real race check on the pre-migration backup.
- Do not report a green `npm run verify:server` as a green `npm run verify`.  The two
  skipped steps are still unverified on the server, and CI is what closes them.

**Linear:** UM-1681. **Filed by:** MM, Nov 26 2026, from the lane
`minimax/telemetry-hub-verify`.
