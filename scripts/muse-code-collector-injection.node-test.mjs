import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareCollector } from "./collector-injector.mjs";

// CC-218 comparison fixture: the same collector process, the same fake Muse
// CLI, run two ways — direct (the LaunchAgent shape: an ingest token in the
// environment, no injector) and literally injected (prepareCollector's own
// child environment).  Both runs are --dry-run, so nothing posts; the only
// fetches are the injector's, and those go to the fake below.  The point is
// the quota answer cannot depend on which door the collector came through.

const project = "86e35e51-91bc-4dfd-a045-4484726b9c40";
const metadata = {
  workspace: project,
  permissions: ["read"],
  scopes: [{ environment: "prod", secretPath: "/telemetry" }],
  expiresAt: "2999-01-01T00:00:00Z",
};
const collector = new URL("./muse-code-usage-collector.mjs", import.meta.url).pathname;

function fixture(t, usageDocument) {
  const dir = mkdtempSync(join(tmpdir(), "muse-code-injection-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, "home");
  mkdirSync(join(home, ".local", "bin"), { recursive: true });
  writeFileSync(join(home, "fake-muse-usage.json"), JSON.stringify(usageDocument));
  const fakeMuse = join(home, ".local", "bin", "muse");
  writeFileSync(fakeMuse, '#!/bin/sh\ncat "$HOME/fake-muse-usage.json"\n');
  chmodSync(fakeMuse, 0o755);
  const custody = join(dir, "auth.json");
  writeFileSync(custody, JSON.stringify({ token: "st.sentinel" }), { mode: 0o600 });
  return { dir, home, custody };
}

function fakeInfisical() {
  const calls = [];
  const rows = ["MUSE_CODE_ACCESS_TOKEN", "USAGE_INGEST_MUSE_CODE"].map((secretKey) => ({
    secretKey,
    secretValue: `sentinel-${secretKey}`,
  }));
  const fetchImpl = async (url, options) => {
    calls.push({ url: String(url), options });
    return new Response(JSON.stringify(calls.length === 1 ? metadata : { secrets: rows }));
  };
  return { calls, fetchImpl };
}

function runCollector(script, env) {
  const result = spawnSync(process.execPath, [script, "--dry-run"], {
    encoding: "utf8",
    env,
    timeout: 30000,
    killSignal: "SIGKILL",
  });
  assert.ifError(result.error);
  return result;
}

function windowLines(stdout) {
  // A dry run prints the windows twice (the parsed list, then the would-send
  // list), so keep one of each in order.
  const seen = new Set();
  const lines = [];
  for (const m of stdout.matchAll(/- (.+): ([0-9.]+)% remaining/g)) {
    const key = `${m[1]} ${m[2]}`;
    if (seen.has(key)) continue;
    seen.add(key);
    lines.push([m[1], m[2]]);
  }
  return lines;
}

async function directAndInjected(t, usageDocument) {
  const { home, custody } = fixture(t, usageDocument);
  const direct = runCollector(collector, {
    HOME: home,
    PATH: process.env.PATH,
    USAGE_INGEST_MUSE_CODE: "sentinel-direct",
  });
  const fake = fakeInfisical();
  const plan = await prepareCollector({
    profile: "muse-code",
    mode: "service-token",
    path: custody,
    env: { HOME: home, PATH: process.env.PATH },
    fetchImpl: fake.fetchImpl,
  });
  const injected = runCollector(plan.script, plan.env);
  return { direct, injected, plan, calls: fake.calls };
}

test("direct and injected runs report the same windows from the same CLI answer", async (t) => {
  const { direct, injected, plan, calls } = await directAndInjected(t, {
    allowance: {
      window: { usedPercent: 30, resetsAtMs: 1893456000000 },
      weekly: { usedPercent: 12.5, resetsAtMs: 1894060800000 },
    },
  });
  for (const run of [direct, injected]) {
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /parsed 2 quota window\(s\)/);
    assert.equal(run.stdout.includes("sentinel"), false);
    assert.equal(run.stderr.includes("sentinel"), false);
  }
  assert.deepEqual(windowLines(direct.stdout), [["5h window", "70"], ["weekly", "87.5"]]);
  assert.deepEqual(windowLines(injected.stdout), windowLines(direct.stdout));
  // The injector's two reads are the only fetches either run makes: the
  // strict child resolves its token from the delivered environment alone.
  assert.equal(calls.length, 2);
  assert.equal(plan.env.COLLECTOR_STRICT_INJECTED_SECRETS, "1");
  assert.equal(Object.hasOwn(plan.env, "MUSE_CODE_BIN"), false);
});

test("direct and injected runs both skip cleanly when the server sent no usage", async (t) => {
  const { direct, injected } = await directAndInjected(t, {
    allowance: null,
    reason: "server_sent_no_usage",
  });
  for (const run of [direct, injected]) {
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /server_sent_no_usage/);
    assert.match(run.stdout, /skipped \(muse-cli-no-usage\)/);
    assert.deepEqual(windowLines(run.stdout), []);
  }
});
