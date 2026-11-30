// Coverage for the server-side verify runner (UM-1681).
//
// The runner's promise is narrow and must stay true: it runs the same chain as
// `npm run verify`, drops exactly the two steps the fleet server cannot run, and
// prints each dropped step with its reason.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

import { SKIPPED, formatPlan, plan, readChain, stepArgv, stepName } from "./verify-server.mjs";

const ROOT = new URL("..", import.meta.url).pathname;

test("the plan covers the verify chain exactly once, in order", () => {
  const chain = readChain(ROOT);
  const entries = plan(ROOT);
  assert.ok(chain.length > 10, "the verify chain is longer than a handful of steps");
  assert.deepEqual(
    entries.map((entry) => entry.step),
    chain,
  );
});

test("exactly the two documented steps are skipped, each with its reason", () => {
  const skipped = plan(ROOT).filter((entry) => entry.skipped);
  assert.deepEqual(
    skipped.map((entry) => entry.name).sort(),
    ["test:backup-concurrent-startup", "test:collector-runtime"],
  );
  for (const entry of skipped) {
    assert.ok(entry.reason.length > 10, "a skipped step says why");
    assert.match(entry.reason, /UM-1681/);
    assert.ok(SKIPPED[entry.name]);
  }
});

test("nothing is skipped when the skipped steps are asked for", () => {
  const entries = plan(ROOT, { withSkipped: true });
  assert.deepEqual(entries.filter((entry) => entry.skipped), []);
  assert.equal(entries.length, readChain(ROOT).length);
});

test("the plan prints every step and every reason", () => {
  const text = formatPlan(plan(ROOT));
  for (const entry of plan(ROOT)) {
    assert.ok(text.includes(entry.step), `the plan names ${entry.step}`);
  }
  for (const reason of Object.values(SKIPPED)) {
    assert.ok(text.includes(reason), "the plan prints the reason");
  }
});

test("a chain step becomes the npm call that runs it", () => {
  assert.equal(stepName("npm run test:r2-archive"), "test:r2-archive");
  assert.equal(stepName("npm test"), "test");
  assert.equal(stepName("npm run build"), "build");
  assert.deepEqual(stepArgv("npm run test:r2-archive"), ["run", "test:r2-archive"]);
  assert.deepEqual(stepArgv("npm test"), ["test"]);
  assert.deepEqual(stepArgv("npm run build"), ["run", "build"]);
});

test("the runner lists its plan and exits zero", () => {
  const result = spawnSync(process.execPath, ["scripts/verify-server.mjs", "--list"], {
    cwd: ROOT,
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /SKIPPED\s+npm run test:backup-concurrent-startup/);
  assert.match(result.stdout, /SKIPPED\s+npm run test:collector-runtime/);
  assert.match(result.stdout, /UM-1681/);
});

test("an unknown step name is refused rather than ignored", () => {
  const result = spawnSync(process.execPath, ["scripts/verify-server.mjs", "--only", "no-such-step"], {
    cwd: ROOT,
    encoding: "utf8",
  });
  assert.equal(result.status, 2);
});
