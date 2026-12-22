#!/usr/bin/env node
/**
 * Tests for the weekly R2 archive and its SigV4 signer.
 *
 * Runs standalone (no vitest) to match the other deploy-critical script tests
 * in this repo, and uses an in-memory S3 stub so the whole upload → verify →
 * prune flow is exercised without touching a real bucket or a credential.
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  existsSync,
  readFileSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { DatabaseSync } from "node:sqlite";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { awsUriEncode, signS3Request, s3Request } from "./lib/s3-sigv4.mjs";
import {
  archiveKeyFor,
  archiveKeyTimeMs,
  buildInfisicalReexec,
  classifyFailure,
  holdArchiveLock,
  INFISICAL_REEXEC_GUARD,
  infisicalBootstrapPresent,
  isManagedArchiveKey,
  lockPathFor,
  needsInfisicalReexec,
  ownerStatus,
  parseStartTicks,
  probeArchiveLock,
  probeLockFile,
  readBootId,
  readProcStat,
  reclaimStaleWorkDirs,
  requireArchiveLock,
  resolveArchiveConfig,
  runArchive,
  selectVerifiedRetention,
  uploadMultipart,
  validateOwnerRecord,
} from "./ops/r2-weekly-archive.mjs";

const DAY_MS = 24 * 60 * 60 * 1000;
let failures = 0;
let passes = 0;

async function test(name, fn) {
  try {
    await fn();
    passes += 1;
    console.log(`  ok  ${name}`);
  } catch (error) {
    failures += 1;
    console.error(`  FAIL ${name}`);
    console.error(`       ${error.message}`);
  }
}

// ---------------------------------------------------------------- signer ----

await test("awsUriEncode escapes what encodeURIComponent leaves behind", () => {
  // These five are the classic SigV4 footgun: encodeURIComponent passes them
  // through, AWS requires them escaped, and the result is a signature mismatch
  // that looks exactly like a bad credential.
  assert.equal(awsUriEncode("!'()*"), "%21%27%28%29%2A");
  assert.equal(awsUriEncode("abcXYZ019-_.~"), "abcXYZ019-_.~");
  assert.equal(awsUriEncode("a/b"), "a%2Fb");
  assert.equal(awsUriEncode("a/b", false), "a/b");
  assert.equal(awsUriEncode("é"), "%C3%A9");
  assert.equal(awsUriEncode("a b"), "a%20b");
});

await test("signS3Request builds a deterministic, correctly ordered signature", () => {
  const creds = {
    endpoint: "https://acct.r2.cloudflarestorage.com",
    region: "auto",
    accessKeyId: "AKIDEXAMPLE",
    secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
  };
  const now = new Date("2026-08-12T09:48:45.000Z");
  const first = signS3Request({
    method: "PUT",
    creds,
    bucket: "b",
    key: "weekly/prod.db.gz",
    body: Buffer.from("payload"),
    headers: { "content-type": "application/gzip", "x-amz-meta-sha256": "abc" },
    now,
  });
  const second = signS3Request({
    method: "PUT",
    creds,
    bucket: "b",
    key: "weekly/prod.db.gz",
    body: Buffer.from("payload"),
    headers: { "content-type": "application/gzip", "x-amz-meta-sha256": "abc" },
    now,
  });

  assert.equal(first.headers.authorization, second.headers.authorization, "signing must be deterministic");
  assert.match(first.headers.authorization, /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\//);
  // region "auto" is not a real SigV4 region; R2 expects us-east-1 in the scope.
  assert.match(first.headers.authorization, /\/20260812\/us-east-1\/s3\/aws4_request/);
  // Signed headers must be lexically sorted or the server recomputes a different hash.
  assert.match(
    first.headers.authorization,
    /SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date;x-amz-meta-sha256/
  );
  assert.equal(first.url, "https://acct.r2.cloudflarestorage.com/b/weekly/prod.db.gz");
  // Real payload hash, never UNSIGNED-PAYLOAD — a truncated body must fail server-side.
  assert.notEqual(first.headers["x-amz-content-sha256"], "UNSIGNED-PAYLOAD");
  assert.match(first.headers["x-amz-content-sha256"], /^[0-9a-f]{64}$/);
});

await test("signS3Request changes signature when the body changes", () => {
  const creds = {
    endpoint: "https://acct.r2.cloudflarestorage.com",
    region: "auto",
    accessKeyId: "AKID",
    secretAccessKey: "secret",
  };
  const now = new Date("2026-08-12T00:00:00.000Z");
  const a = signS3Request({ method: "PUT", creds, bucket: "b", key: "k", body: "one", now });
  const b = signS3Request({ method: "PUT", creds, bucket: "b", key: "k", body: "two", now });
  assert.notEqual(a.headers.authorization, b.headers.authorization);
});

await test("signS3Request sorts query parameters canonically", () => {
  const creds = {
    endpoint: "https://acct.r2.cloudflarestorage.com",
    region: "auto",
    accessKeyId: "AKID",
    secretAccessKey: "secret",
  };
  const { url } = signS3Request({
    method: "GET",
    creds,
    bucket: "b",
    query: { prefix: "weekly/", "list-type": "2" },
    now: new Date("2026-08-12T00:00:00.000Z"),
  });
  assert.equal(url, "https://acct.r2.cloudflarestorage.com/b?list-type=2&prefix=weekly%2F");
});

// ------------------------------------------------------------ retention ----

await test("archiveKeyFor sorts lexically in chronological order", () => {
  const older = archiveKeyFor("weekly/", new Date("2026-08-05T00:00:00.000Z"));
  const newer = archiveKeyFor("weekly/", new Date("2026-08-12T00:00:00.000Z"));
  assert.ok(older < newer, `${older} should sort before ${newer}`);
  assert.match(newer, /^weekly\/prod-2026-08-12T00-00-00Z\.db\.gz$/);
});

await test("unverified uploads never displace a verified generation", () => {
  const [aged, verified, unverified, fresh, future] = ["07-22", "08-05", "08-11", "08-12", "08-13"]
    .map((x) => `weekly/prod-2026-${x}T00-00-00Z.db.gz`);
  const decision = Date.parse("2026-08-12T00:00:00Z");
  const items = [aged, verified, unverified, fresh, future, "weekly/../history/db.ltx"]
    .map((key) => ({ key }));
  assert.deepEqual(selectVerifiedRetention(items, fresh, new Set([aged, verified, fresh]), 2, "weekly/", 14, decision), {
    keep: [fresh, verified], prune: [unverified, aged], deferred: false,
  });
  assert.deepEqual(selectVerifiedRetention(items, fresh, new Set([aged, fresh]), 2, "weekly/", 14, decision), {
    keep: [fresh], prune: [], deferred: true,
  });
  assert.deepEqual(selectVerifiedRetention(items.filter((x) => x.key !== fresh), fresh,
    new Set([verified, fresh]), 1, "weekly/", 14, decision), { keep: [verified], prune: [], deferred: true });
});

await test("14-day eligibility uses the key timestamp and never counts an expired proof", () => {
  const fresh = "weekly/prod-2026-08-12T00-00-01Z.db.gz";
  const accepted = "weekly/prod-2026-07-29T00-00-01Z.db.gz";
  const expired = "weekly/prod-2026-07-29T00-00-00Z.db.gz";
  assert.equal(archiveKeyTimeMs(fresh), Date.parse("2026-08-12T00:00:01Z"));
  assert.ok(Number.isNaN(archiveKeyTimeMs("weekly/README.txt")));
  assert.deepEqual(selectVerifiedRetention([fresh, accepted, expired].map((key) => ({key})), fresh,
    new Set([fresh, accepted, expired]), 2, "weekly/", 14, archiveKeyTimeMs(fresh)), { keep: [fresh, accepted], prune: [expired], deferred: false });
  assert.equal(isManagedArchiveKey("weekly/../../etc/passwd", "weekly/"), false);
});

// ------------------------------------------------------------ failures ----

await test("classifyFailure never lets remote error text reach the status file", () => {
  assert.equal(
    classifyFailure(new Error("missing R2 archive credentials: R2_ARCHIVE_ENDPOINT")),
    "credentials_missing"
  );
  assert.equal(classifyFailure(new Error("uploaded object hash mismatch: local a vs remote b")), "verify_hash_mismatch");
  assert.equal(classifyFailure(new Error("restored size mismatch: 1 vs 2")), "verify_size_mismatch");
  assert.equal(
    classifyFailure(new Error('S3 PUT b/k failed: HTTP 401 <?xml?><Error><Code>Unauthorized</Code></Error>')),
    "upload_failed"
  );
  assert.equal(classifyFailure(new Error("something nobody anticipated")), "archive_failed");

  // Every code must be a bare snake_case token — the app validates the shape
  // before rendering it, so anything else would be discarded as unlabelled.
  for (const error of [
    new Error("S3 GET x failed: HTTP 500 <html>boom</html>"),
    new Error("S3 DELETE x failed: HTTP 403"),
    new Error("PRAGMA integrity_check returned garbage"),
    new Error("kill switch is engaged"),
    new Error("database not found at /data/prod.db"),
  ]) {
    assert.match(classifyFailure(error), /^[a-z_]{1,40}$/);
  }
});

await test("S3 transport failures retain operation and bounded nested cause codes", async () => {
  for (const [method, reason] of [["PUT", "upload_failed"], ["GET", "download_failed"], ["DELETE", "prune_failed"]]) {
    let calls = 0;
    await assert.rejects(s3Request({
      method,
      creds: { endpoint: "https://fixture.invalid", accessKeyId: "fixture", secretAccessKey: "fixture" },
      bucket: "fixture",
      fetchImpl: async () => {
        calls++;
        throw new TypeError("fetch failed", { cause: Object.assign(new Error("private socket detail"), { code: "ECONNRESET" }) });
      },
    }), (error) => {
      assert.equal(error.message, `S3 ${method} transport failed (ECONNRESET)`);
      assert.equal(classifyFailure(error), reason);
      assert.equal(error.cause, undefined);
      return true;
    });
    assert.equal(calls, 1, "diagnostics must not retry the request");
  }
});

await test("S3 transport diagnostics exclude arbitrary messages, codes and credentials", async () => {
  const privateDetail = "private-secret https://private.invalid/?token=private-secret";
  const hostile = Object.assign(new Error(privateDetail), { code: privateDetail });
  hostile.cause = hostile;
  await assert.rejects(s3Request({
    method: "PUT",
    creds: { endpoint: "https://fixture.invalid", accessKeyId: "private-key", secretAccessKey: "private-secret" },
    bucket: "private-bucket",
    key: "private-object",
    fetchImpl: async () => { throw hostile; },
  }), (error) => {
    assert.equal(error.message, "S3 PUT transport failed (unknown)");
    assert.doesNotMatch(error.stack, /private-|token=/);
    assert.equal(error.cause, undefined);
    return true;
  });
});

// ------------------------------------------------------------ multipart ----

const STUB_CREDS = {
  endpoint: "https://acct.r2.cloudflarestorage.com",
  region: "auto",
  accessKeyId: "test-key",
  secretAccessKey: "test-secret",
};

await test("uploadMultipart assembles sequential parts into one object", async () => {
  const dir = mkdtempSync(join(tmpdir(), "r2-archive-test-"));
  try {
    const filePath = join(dir, "payload.bin");
    const payload = Buffer.alloc(2500);
    for (let i = 0; i < payload.length; i += 1) payload[i] = i % 251;
    writeFileSync(filePath, payload);
    const s3 = makeS3Stub();

    const { partCount } = await uploadMultipart({
      creds: STUB_CREDS,
      bucket: "usage-monitor-prod-v3",
      key: "weekly/test.db.gz",
      filePath,
      fileBytes: payload.length,
      fetchImpl: s3.fetchImpl,
      partBytes: 1000,
    });

    assert.equal(partCount, 3, "2500 bytes at 1000-byte parts is 3 parts");
    assert.deepEqual(s3.store.get("weekly/test.db.gz"), payload);
    assert.deepEqual(
      s3.calls.map((c) => c.method),
      ["POST", "PUT", "PUT", "PUT", "POST"],
      "create, three parts, complete"
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await test("uploadMultipart retries a part whose connection drops, then completes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "r2-archive-test-"));
  try {
    const filePath = join(dir, "payload.bin");
    const payload = Buffer.from("one part, dropped once");
    writeFileSync(filePath, payload);
    const s3 = makeS3Stub();
    let putAttempts = 0;

    const result = await uploadMultipart({
      creds: STUB_CREDS,
      bucket: "usage-monitor-prod-v3",
      key: "weekly/test.db.gz",
      filePath,
      fileBytes: payload.length,
      fetchImpl: async (url, init) => {
        if (init.method === "PUT") {
          putAttempts += 1;
          if (putAttempts === 1) {
            // The 2026-11-07 live failure: the socket dies mid-transfer.
            throw new TypeError("fetch failed", { cause: { code: "UND_ERR_SOCKET" } });
          }
        }
        return s3.fetchImpl(url, init);
      },
    });

    assert.equal(result.partCount, 1);
    assert.equal(putAttempts, 2, "the dropped part is retried, not the whole upload");
    assert.deepEqual(s3.store.get("weekly/test.db.gz"), payload);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await test("uploadMultipart aborts and preserves the signer error when a part never lands", async () => {
  const dir = mkdtempSync(join(tmpdir(), "r2-archive-test-"));
  try {
    const filePath = join(dir, "payload.bin");
    writeFileSync(filePath, Buffer.from("never lands"));
    const s3 = makeS3Stub();

    await assert.rejects(
      uploadMultipart({
        creds: STUB_CREDS,
        bucket: "usage-monitor-prod-v3",
        key: "weekly/test.db.gz",
        filePath,
        fileBytes: 11,
        fetchImpl: async (url, init) => {
          if (init.method === "PUT") {
            throw new TypeError("fetch failed", { cause: { code: "ECONNRESET" } });
          }
          return s3.fetchImpl(url, init);
        },
      }),
      (error) => {
        assert.equal(error.message, "S3 PUT transport failed (ECONNRESET)");
        assert.equal(classifyFailure(error), "upload_failed");
        return true;
      }
    );
    assert.equal(s3.uploads.size, 0, "abort removes the in-flight upload");
    assert.equal(s3.store.size, 0, "no object is created from a failed upload");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await test("uploadMultipart rejects non-positive part geometry before any S3 call", async () => {
  const s3 = makeS3Stub();
  await assert.rejects(
    uploadMultipart({
      creds: STUB_CREDS,
      bucket: "usage-monitor-prod-v3",
      key: "weekly/test.db.gz",
      filePath: "/nonexistent",
      fileBytes: 10,
      fetchImpl: s3.fetchImpl,
      partBytes: 0,
    }),
    /partBytes must be a positive integer/
  );
  await assert.rejects(
    uploadMultipart({
      creds: STUB_CREDS,
      bucket: "usage-monitor-prod-v3",
      key: "weekly/test.db.gz",
      filePath: "/nonexistent",
      fileBytes: -1,
      fetchImpl: s3.fetchImpl,
    }),
    /fileBytes must be a non-negative integer/
  );
  assert.equal(s3.calls.length, 0, "validation happens before CreateMultipartUpload");
});

// --------------------------------------------------------------- config ----

await test("resolveArchiveConfig refuses to fall back to the B2 litestream keys", () => {
  const config = resolveArchiveConfig({
    LITESTREAM_S3_ENDPOINT: "https://s3.eu-central-003.backblazeb2.com",
    LITESTREAM_S3_ACCESS_KEY_ID: "b2-key",
    LITESTREAM_S3_SECRET_ACCESS_KEY: "b2-secret",
  });
  assert.deepEqual(config.missing, [
    "R2_ARCHIVE_ENDPOINT",
    "R2_ARCHIVE_ACCESS_KEY_ID",
    "R2_ARCHIVE_SECRET_ACCESS_KEY",
  ]);
  assert.equal(config.creds.accessKeyId, "", "B2 credentials must never leak into an R2 request");
});

await test("resolveArchiveConfig anchors work dir on the data volume beside the DB", () => {
  const config = resolveArchiveConfig({
    R2_ARCHIVE_ENDPOINT: "https://acct.r2.cloudflarestorage.com",
    R2_ARCHIVE_ACCESS_KEY_ID: "k",
    R2_ARCHIVE_SECRET_ACCESS_KEY: "s",
    R2_ARCHIVE_DB_PATH: "/data/prod.db",
  });
  assert.equal(config.workDirBase, "/data/.r2-archive-work");
  const overridden = resolveArchiveConfig(
    {
      R2_ARCHIVE_ENDPOINT: "https://acct.r2.cloudflarestorage.com",
      R2_ARCHIVE_ACCESS_KEY_ID: "k",
      R2_ARCHIVE_SECRET_ACCESS_KEY: "s",
      R2_ARCHIVE_DB_PATH: "/data/prod.db",
      R2_ARCHIVE_WORK_DIR: "/opt/r2-work",
    }
  );
  assert.equal(overridden.workDirBase, "/opt/r2-work");
});

await test("resolveArchiveConfig normalizes prefix and detects the kill switch", () => {
  const config = resolveArchiveConfig({
    R2_ARCHIVE_ENDPOINT: "https://acct.r2.cloudflarestorage.com",
    R2_ARCHIVE_ACCESS_KEY_ID: "k",
    R2_ARCHIVE_SECRET_ACCESS_KEY: "s",
    R2_ARCHIVE_PREFIX: "archives",
    R2_WRITES_DISABLED: "true",
  });
  assert.deepEqual(config.missing, []);
  assert.equal(config.prefix, "archives/");
  assert.equal(config.killSwitchEngaged, true);
  assert.equal(config.ignoreKillSwitch, false);
  assert.equal(config.keepGenerations, 2);
});

// -------------------------------------------------- credential bootstrap ----
// A `docker exec` into the app container gets the container-config env, not the
// Infisical-injected app env, so the weekly job saw no R2_ARCHIVE_* while the
// app was correctly configured (2026-11-20: receipt `credentials_missing`).

const ARCHIVE_CREDS = {
  R2_ARCHIVE_ENDPOINT: "https://acct.r2.cloudflarestorage.com",
  R2_ARCHIVE_ACCESS_KEY_ID: "k",
  R2_ARCHIVE_SECRET_ACCESS_KEY: "s",
};

await test("needsInfisicalReexec is false when the archive keys are present", () => {
  assert.equal(
    needsInfisicalReexec({ ...ARCHIVE_CREDS, INFISICAL_TOKEN: "token" }),
    false
  );
});

await test("needsInfisicalReexec is true when only a scoped read token is present", () => {
  assert.equal(
    needsInfisicalReexec({ INFISICAL_TOKEN: "token" }),
    true,
    "this is the exact docker-exec shape that broke the weekly archive"
  );
  assert.equal(needsInfisicalReexec({ INFISICAL_UM_READ_TOKEN: "token" }), true);
});

await test("a machine identity is not a bootstrap route", () => {
  assert.equal(
    needsInfisicalReexec({ INFISICAL_CLIENT_ID: "id", INFISICAL_CLIENT_SECRET: "sec" }),
    false,
    "machine identities are retired fleet-wide (UM-1701)"
  );
  assert.equal(
    infisicalBootstrapPresent({ INFISICAL_CLIENT_ID: "id", INFISICAL_CLIENT_SECRET: "sec" }),
    false
  );
});

await test("needsInfisicalReexec is false without any bootstrap identity", () => {
  assert.equal(needsInfisicalReexec({}), false, "a cron with no identity must fail honestly");
  assert.equal(needsInfisicalReexec({ INFISICAL_TOKEN: "" }), false, "an empty token is not auth");
  assert.equal(infisicalBootstrapPresent({ INFISICAL_TOKEN: "" }), false);
});

await test("the re-exec guard prevents a hand-off loop", () => {
  assert.equal(
    needsInfisicalReexec({
      INFISICAL_TOKEN: "token",
      [INFISICAL_REEXEC_GUARD]: "1",
    }),
    false
  );
});

await test("the re-exec can be disabled explicitly for an operator run", () => {
  assert.equal(
    needsInfisicalReexec({
      INFISICAL_TOKEN: "token",
      R2_ARCHIVE_INFISICAL_REEXEC_DISABLE: "1",
    }),
    false
  );
});

await test("buildInfisicalReexec forwards the injector, this script and its argv", () => {
  const plan = buildInfisicalReexec({
    env: { INFISICAL_TOKEN: "token" },
    argv: ["--keep", "3"],
    scriptPath: "/app/scripts/ops/r2-weekly-archive.mjs",
    execPath: "/usr/bin/node",
  });
  assert.equal(plan.command, "/usr/bin/node");
  assert.deepEqual(plan.args, [
    "/app/scripts/infisical-run.mjs",
    "--",
    "/usr/bin/node",
    "/app/scripts/ops/r2-weekly-archive.mjs",
    "--keep",
    "3",
  ]);
  assert.equal(plan.env[INFISICAL_REEXEC_GUARD], "1");
});

await test("a docker-exec-shaped run re-execs through the injector exactly once", () => {
  const dir = mkdtempSync(join(tmpdir(), "r2-archive-reexec-"));
  try {
    const recordPath = join(dir, "reexec.json");
    const stubRunner = join(dir, "stub-infisical-run.mjs");
    writeFileSync(
      stubRunner,
      [
        'import { writeFileSync } from "node:fs";',
        "const argv = process.argv.slice(2);",
        'writeFileSync(process.env.REEXEC_RECORD, JSON.stringify({ argv }));',
        "process.exitCode = 0;",
      ].join("\n")
    );
    const env = {
      PATH: process.env.PATH,
      INFISICAL_TOKEN: "token",
      R2_ARCHIVE_INFISICAL_RUNNER: stubRunner,
      R2_ARCHIVE_STATUS_PATH: join(dir, "status.json"),
      REEXEC_RECORD: recordPath,
    };
    const scriptPath = fileURLToPath(new URL("./ops/r2-weekly-archive.mjs", import.meta.url));
    const child = spawnSync(process.execPath, [scriptPath, "--dry-run"], { env, encoding: "utf8" });
    assert.equal(child.status, 0, `expected the stub injector to exit 0, got ${child.status}`);
    const record = JSON.parse(readFileSync(recordPath, "utf8"));
    assert.deepEqual(record.argv, ["--", process.execPath, scriptPath, "--dry-run"]);
    assert.ok(
      !existsSync(join(dir, "status.json")),
      "a handled hand-off must not write a credential-failure receipt"
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await test("a failed injector writes a failure receipt instead of leaving the last success", () => {
  const dir = mkdtempSync(join(tmpdir(), "r2-archive-injector-fail-"));
  try {
    const statusPath = join(dir, "status.json");
    // The receipt a previous week left behind: the stale green that used to
    // survive a failed injector.
    writeFileSync(
      statusPath,
      JSON.stringify({ ok: true, key: "weekly/prod-old.db.gz", completedAt: "2026-11-15T05:00:00.000Z" })
    );
    const stubRunner = join(dir, "stub-infisical-run.mjs");
    writeFileSync(stubRunner, ["process.exit(2);"].join("\n"));
    const env = {
      PATH: process.env.PATH,
      INFISICAL_TOKEN: "token",
      R2_ARCHIVE_INFISICAL_RUNNER: stubRunner,
      R2_ARCHIVE_STATUS_PATH: statusPath,
    };
    const scriptPath = fileURLToPath(new URL("./ops/r2-weekly-archive.mjs", import.meta.url));
    const child = spawnSync(process.execPath, [scriptPath, "--dry-run"], { env, encoding: "utf8" });
    assert.notEqual(child.status, 0, "a failed injector must not exit zero");
    const receipt = JSON.parse(readFileSync(statusPath, "utf8"));
    assert.equal(receipt.ok, false, "the stale success must not survive a failed injector");
    assert.equal(receipt.reason, "injector_failed");
    assert.ok(receipt.checkedAt, "the failure receipt carries its own timestamp");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await test("a child that writes its own receipt keeps its precise reason", () => {
  const dir = mkdtempSync(join(tmpdir(), "r2-archive-child-receipt-"));
  try {
    const statusPath = join(dir, "status.json");
    const stubRunner = join(dir, "stub-infisical-run.mjs");
    writeFileSync(
      stubRunner,
      [
        'import { writeFileSync } from "node:fs";',
        'writeFileSync(process.env.R2_ARCHIVE_STATUS_PATH, JSON.stringify({ ok: false, reason: "credentials_missing", checkedAt: new Date().toISOString() }));',
        "process.exit(1);",
      ].join("\n")
    );
    const env = {
      PATH: process.env.PATH,
      INFISICAL_TOKEN: "token",
      R2_ARCHIVE_INFISICAL_RUNNER: stubRunner,
      R2_ARCHIVE_STATUS_PATH: statusPath,
    };
    const scriptPath = fileURLToPath(new URL("./ops/r2-weekly-archive.mjs", import.meta.url));
    const child = spawnSync(process.execPath, [scriptPath, "--dry-run"], { env, encoding: "utf8" });
    assert.notEqual(child.status, 0);
    const receipt = JSON.parse(readFileSync(statusPath, "utf8"));
    assert.equal(
      receipt.reason,
      "credentials_missing",
      "the child's own reason is more precise and must survive the hand-off"
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await test("an abandoned work dir is reclaimed even when the credentials are missing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "r2-archive-orphan-"));
  try {
    const workDirBase = join(dir, "work");
    const orphan = join(workDirBase, "run-orphan");
    mkdirSync(orphan, { recursive: true });
    writeFileSync(join(orphan, "snapshot.db"), "the multi-GB snapshot a killed run left behind");
    const threeDaysAgo = new Date(Date.now() - 3 * DAY_MS);
    utimesSync(orphan, threeDaysAgo, threeDaysAgo);

    await assert.rejects(
      () =>
        runArchive({
          env: {
            R2_ARCHIVE_DB_PATH: join(dir, "prod.db"),
            R2_ARCHIVE_WORK_DIR: workDirBase,
            R2_ARCHIVE_STATUS_PATH: join(dir, "status.json"),
          },
          argv: [],
        }),
      /missing R2 archive credentials/
    );
    assert.ok(
      !existsSync(orphan),
      "the abandoned work dir must be reclaimed even on a week that cannot archive"
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --------------------------------------------------- owner-liveness reclaim --

await test("a work dir whose owner is gone is reclaimed even when it is young", async () => {
  // UM-1683: three archive attempts killed by an app-container replacement
  // left 26 GB on the root filesystem, because the age guard meant a
  // same-day attempt could not reclaim them.  The owner record makes the
  // question answerable without waiting a day.
  const dir = mkdtempSync(join(tmpdir(), "r2-archive-dead-owner-"));
  try {
    const workDirBase = join(dir, "work");
    const dead = join(workDirBase, "run-dead");
    mkdirSync(dead, { recursive: true });
    writeFileSync(join(dead, "snapshot.db"), "the multi-GB snapshot a killed run left behind");
    writeFileSync(
      join(dead, "owner.json"),
      JSON.stringify({ pid: 4242, startTicks: "999", bootId: "boot-a", startedAt: "2026-11-30T00:00:00.000Z" })
    );
    // Fresh, not a day old: only the owner check can reclaim this.
    const justNow = new Date();
    utimesSync(dead, justNow, justNow);

    const reclaimed = reclaimStaleWorkDirs(workDirBase, {
      status: () => "dead",
    });
    assert.deepEqual(reclaimed, ["run-dead"]);
    assert.ok(!existsSync(dead), "a dead owner's work dir must be reclaimed at once");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await test("a work dir whose owner is alive is never reclaimed, however old it is", async () => {
  const dir = mkdtempSync(join(tmpdir(), "r2-archive-live-owner-"));
  try {
    const workDirBase = join(dir, "work");
    const live = join(workDirBase, "run-live");
    mkdirSync(live, { recursive: true });
    writeFileSync(join(live, "owner.json"), JSON.stringify({ pid: 7, startTicks: "1", bootId: "boot-a" }));
    const longAgo = new Date(Date.now() - 30 * DAY_MS);
    utimesSync(live, longAgo, longAgo);

    const reclaimed = reclaimStaleWorkDirs(workDirBase, { status: () => "alive" });
    assert.deepEqual(reclaimed, []);
    assert.ok(existsSync(live), "a running invocation's work dir must never be deleted");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await test("a work dir with no owner record still waits for the age guard", async () => {
  // A dir written by a run from before this change has no owner record; the
  // age guard remains the only safe signal for it.
  const dir = mkdtempSync(join(tmpdir(), "r2-archive-no-owner-"));
  try {
    const workDirBase = join(dir, "work");
    const young = join(workDirBase, "run-young");
    mkdirSync(young, { recursive: true });
    const justNow = new Date();
    utimesSync(young, justNow, justNow);

    assert.deepEqual(reclaimStaleWorkDirs(workDirBase, { status: () => "unknown" }), []);
    assert.ok(existsSync(young), "an ownerless young dir must be left alone");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * A /proc/<pid>/stat line whose field 22 (starttime) is `startTime`.  The
 * command name is parenthesised and may contain spaces, so the fields after
 * the LAST ')' are what count.
 */
function fakeProcStat(startTime) {
  const fields = ["S", ...Array.from({ length: 18 }, (_, i) => String(i + 1)), startTime, "21"];
  return `4242 (node) ${fields.join(" ")}`;
}

await test("ownerStatus reads a dead owner as dead and a live one as alive", async () => {
  const self = { pid: process.pid, startTicks: parseStartTicks(readProcStat(process.pid) ?? "") };
  assert.equal(ownerStatus(self, { readProc: () => readProcStat(process.pid) ?? null }), "alive");
  assert.equal(
    ownerStatus({ pid: 999999, startTicks: "1" }, { readProc: () => null }),
    "dead",
    "a pid that no longer exists means the run is gone"
  );
  assert.equal(
    ownerStatus({ pid: 4242, startTicks: "111" }, { readProc: () => fakeProcStat("222") }),
    "dead",
    "a reused pid is not the original run"
  );
  assert.equal(
    ownerStatus({ pid: 4242, startTicks: "111", bootId: "old-boot" }, { bootId: "new-boot" }),
    "dead",
    "a record from before a reboot cannot describe a live run"
  );
  assert.equal(
    ownerStatus({ pid: 4242 }, { readProc: () => undefined }),
    "unknown",
    "a platform that cannot answer must not be read as dead"
  );
});

await test("ownerStatus never calls a foreign pid namespace dead", async () => {
  // The archive runs INSIDE the app container, so a record written by a
  // previous container always names another pid namespace.  Its pid means
  // nothing here, so reading "the pid is gone" as "the run is dead" would be
  // a guess — and the guess is wrong exactly when it matters: while the old
  // container is still running the archive, the new one would delete a LIVE
  // run's work dir out from under it.
  assert.equal(
    ownerStatus(
      { pid: 4242, startTicks: "111", pidNamespace: "pid:[4026532628]" },
      { readProc: () => null, pidNamespace: "pid:[4026531836]" }
    ),
    "unknown",
    "a pid from another namespace must not be read as a dead owner"
  );
  assert.equal(
    ownerStatus(
      { pid: 4242, startTicks: "111", pidNamespace: "pid:[4026532628]" },
      { readProc: () => null, pidNamespace: "pid:[4026532628]" }
    ),
    "dead",
    "a pid from the SAME namespace is comparable and may be read as dead"
  );
});

await test("a malformed owner record is ignored rather than trusted", async () => {
  // The record decides whether a work dir may be DELETED, so a record that
  // does not match the shape exactly must never be half-trusted: it has to
  // send the dir to the age guard, not to the delete path.
  for (const bad of [
    null,
    "not an object",
    42,
    [],
    { pid: 0 },
    { pid: -1 },
    { pid: 1.5 },
    { pid: "7" },
    { pid: 7, startTicks: "not-a-number" },
    { pid: 7, startTicks: 111 },
    { pid: 7, bootId: 123 },
    { pid: 7, pidNamespace: 123 },
    { pid: 7, startedAt: 123 },
  ]) {
    assert.equal(
      validateOwnerRecord(bad),
      null,
      `a malformed owner record must be rejected: ${JSON.stringify(bad)}`
    );
  }
  const good = validateOwnerRecord({
    pid: 7,
    startTicks: "111",
    bootId: "boot-a",
    pidNamespace: "pid:[4026532628]",
    startedAt: "2026-11-30T00:00:00.000Z",
  });
  assert.equal(good.pid, 7);
  assert.equal(good.startTicks, "111");
  assert.equal(good.pidNamespace, "pid:[4026532628]");
  // A record without the optional fields is still a valid record.
  assert.equal(validateOwnerRecord({ pid: 7 }).pid, 7);
});

// ------------------------------------------------------ cross-container lock --

/**
 * A work dir whose run is still alive must never be reclaimed, and the proof
 * has to hold ACROSS containers: the archive runs inside the app container,
 * so the next container has a different pid namespace and cannot compare
 * pids at all.  The lock file on the shared volume is what crosses that
 * boundary, and the kernel releases it the instant the holder dies.
 */
await test("a locked work dir is never reclaimed, however old it is", async () => {
  const dir = mkdtempSync(join(tmpdir(), "r2-archive-locked-"));
  try {
    const workDirBase = join(dir, "work");
    const live = join(workDirBase, "run-live");
    mkdirSync(live, { recursive: true });
    writeFileSync(join(live, "snapshot.db"), "the snapshot a live run is writing");
    const longAgo = new Date(Date.now() - 30 * DAY_MS);
    utimesSync(live, longAgo, longAgo);

    const lock = await holdArchiveLock(lockPathFor(live));
    try {
      assert.equal(lock.held, true, "the lock must be taken for the run to be safe");
      assert.equal(
        probeArchiveLock(live),
        "locked",
        "a held lock must read as locked, or another container could delete a live dir"
      );
      const reclaimed = reclaimStaleWorkDirs(workDirBase);
      assert.deepEqual(reclaimed, [], "a locked work dir must never be reclaimed");
      assert.ok(existsSync(live), "a running invocation's work dir must never be deleted");
    } finally {
      await lock.release();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await test("a work dir whose lock is free is reclaimed even when it is young", async () => {
  // This is the UM-1683 case: the container that ran the archive was
  // replaced, the kernel dropped the lock with the killed process, and the
  // new container's sweep must reclaim the multi-GB snapshot at once instead
  // of waiting a day for the age guard.
  const dir = mkdtempSync(join(tmpdir(), "r2-archive-free-lock-"));
  try {
    const workDirBase = join(dir, "work");
    const dead = join(workDirBase, "run-dead");
    mkdirSync(dead, { recursive: true });
    writeFileSync(join(dead, "snapshot.db"), "the multi-GB snapshot a killed run left behind");
    // A lock file that exists but is held by nobody: the run is gone.
    writeFileSync(lockPathFor(dead), "");
    const justNow = new Date();
    utimesSync(dead, justNow, justNow);

    assert.equal(probeArchiveLock(dead), "free", "an unheld lock must read as free");
    const reclaimed = reclaimStaleWorkDirs(workDirBase);
    assert.deepEqual(reclaimed, ["run-dead"]);
    assert.ok(!existsSync(dead), "a dead run's work dir must be reclaimed at once");
    assert.ok(
      !existsSync(lockPathFor(dead)),
      "the lock file must be cleaned up with the work dir"
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await test("a work dir with no lock file is not assumed dead", async () => {
  // No lock file means no lock-aware run ever claimed this dir, so its
  // absence is NOT evidence of death — the owner record and the age guard
  // still decide.
  const dir = mkdtempSync(join(tmpdir(), "r2-archive-no-lock-"));
  try {
    const workDirBase = join(dir, "work");
    const young = join(workDirBase, "run-young");
    mkdirSync(young, { recursive: true });
    const justNow = new Date();
    utimesSync(young, justNow, justNow);

    assert.equal(probeArchiveLock(young), "unknown", "a missing lock file proves nothing");
    assert.deepEqual(reclaimStaleWorkDirs(workDirBase), []);
    assert.ok(existsSync(young), "a young dir with no lock must be left alone");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await test("releasing the lock frees it for the next container", async () => {
  const dir = mkdtempSync(join(tmpdir(), "r2-archive-release-"));
  try {
    const work = join(dir, "run-x");
    mkdirSync(work, { recursive: true });
    const lock = await holdArchiveLock(lockPathFor(work));
    assert.equal(probeArchiveLock(work), "locked");
    await lock.release();
    assert.equal(
      probeArchiveLock(work),
      "free",
      "a finished run must leave the lock free, or the dir would never be reclaimed"
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await test("an orphan lock file with no work dir is reclaimed once it is free", async () => {
  // A run killed between removing its work dir and releasing its lock leaves
  // the lock file behind.  It cannot be deleted on sight, because a run
  // takes the lock BEFORE it creates its dir, so a lock file with no dir may
  // belong to a run that is starting right now.
  const dir = mkdtempSync(join(tmpdir(), "r2-archive-orphan-lock-"));
  try {
    const workDirBase = join(dir, "work");
    mkdirSync(workDirBase, { recursive: true });
    const orphan = join(workDirBase, "run-orphan.lock");
    writeFileSync(orphan, "");

    assert.equal(probeLockFile(orphan), "free", "an unheld lock file must read as free");
    reclaimStaleWorkDirs(workDirBase);
    assert.ok(
      !existsSync(orphan),
      "an orphan lock file nobody holds must be reclaimed, or the volume collects them"
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await test("a held lock file with no work dir is left alone", async () => {
  // The same shape, but a run holds the lock: it has taken the lock and has
  // not created its dir yet, so the sweep must not touch it.
  const dir = mkdtempSync(join(tmpdir(), "r2-archive-held-orphan-lock-"));
  try {
    const workDirBase = join(dir, "work");
    mkdirSync(workDirBase, { recursive: true });
    const work = join(workDirBase, "run-starting");
    const lock = await holdArchiveLock(lockPathFor(work));
    assert.equal(lock.held, true);
    try {
      assert.equal(
        probeLockFile(lockPathFor(work)),
        "locked",
        "a held lock must read as locked, or a starting run would lose its lock file"
      );
      reclaimStaleWorkDirs(workDirBase);
      assert.ok(
        existsSync(lockPathFor(work)),
        "a held lock file must survive the sweep, even with no work dir beside it"
      );
    } finally {
      await lock.release();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await test("the path an orphan lock file used stays usable for the next run", async () => {
  // The orphan sweep unlinks the lock file WHILE holding the lock, so a run
  // blocked on the same path can only acquire the lock after the path is
  // gone.  What must survive that is the PATH: the next run has to be able
  // to take a fresh lock there, and a later sweep has to read "unknown"
  // (no lock file) rather than "free" (nobody holds it).
  const dir = mkdtempSync(join(tmpdir(), "r2-archive-orphan-reuse-"));
  try {
    const workDirBase = join(dir, "work");
    mkdirSync(workDirBase, { recursive: true });
    const orphan = join(workDirBase, "run-orphan.lock");
    writeFileSync(orphan, "");

    reclaimStaleWorkDirs(workDirBase);
    assert.ok(!existsSync(orphan), "the orphan lock file must be gone");

    const work = join(workDirBase, "run-next");
    const lock = await holdArchiveLock(lockPathFor(work));
    try {
      assert.equal(lock.held, true, "the next run must be able to take a lock on that path");
      assert.equal(
        probeLockFile(lockPathFor(work)),
        "locked",
        "the next run's lock must read as held, or another run could start beside it"
      );
    } finally {
      await lock.release();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await test("a run whose lock was never confirmed refuses to start", async () => {
  // An unconfirmed lock is an UNPROTECTED run: the lock file exists but
  // nobody holds it, so another container's sweep reads it as "free" and
  // deletes this run's multi-GB snapshot while it is still writing it.  The
  // run must not start, and the lock file must not survive to mislead the
  // next sweep.
  const dir = mkdtempSync(join(tmpdir(), "r2-archive-unconfirmed-"));
  try {
    const lockPath = join(dir, "run-x.lock");
    writeFileSync(lockPath, "");
    let released = false;
    const lock = {
      lockPath,
      held: false,
      async release() {
        released = true;
      },
    };
    let error = null;
    try {
      await requireArchiveLock(lock);
    } catch (thrown) {
      error = thrown;
    }
    assert.ok(error, "a run without a confirmed lock must fail");
    assert.match(
      error.message,
      /could not take the archive lock/,
      "the failure must say the lock could not be taken"
    );
    assert.ok(released, "the failed lock attempt must be released");
    assert.ok(
      !existsSync(lockPath),
      "the lock file must be removed, or the sweep reads 'free' and deletes a live dir"
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await test("a confirmed lock is accepted and left in place", async () => {
  const dir = mkdtempSync(join(tmpdir(), "r2-archive-confirmed-"));
  try {
    const lockPath = join(dir, "run-x.lock");
    writeFileSync(lockPath, "");
    const lock = { lockPath, held: true, async release() {} };
    const accepted = await requireArchiveLock(lock);
    assert.equal(accepted, lock, "a confirmed lock must be returned unchanged");
    assert.ok(
      existsSync(lockPath),
      "a confirmed lock must keep its file: the sweep reads it to know the run is live"
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await test("the reclaim-only mode sweeps abandoned dirs without a credential", async () => {  const dir = mkdtempSync(join(tmpdir(), "r2-archive-reclaim-only-"));
  try {
    const workDirBase = join(dir, "work");
    const dead = join(workDirBase, "run-dead");
    mkdirSync(dead, { recursive: true });
    writeFileSync(join(dead, "owner.json"), JSON.stringify({ pid: 999999, startTicks: "1" }));
    const scriptPath = fileURLToPath(new URL("./ops/r2-weekly-archive.mjs", import.meta.url));
    const child = spawnSync(process.execPath, [scriptPath, "--reclaim-only"], {
      env: {
        R2_ARCHIVE_WORK_DIR: workDirBase,
        R2_ARCHIVE_DB_PATH: join(dir, "prod.db"),
        R2_ARCHIVE_STATUS_PATH: join(dir, "status.json"),
      },
      encoding: "utf8",
    });
    assert.equal(child.status, 0, `reclaim-only must succeed: ${child.stderr}`);
    assert.ok(!existsSync(dead), "the dead owner's work dir must be gone");
    assert.ok(
      !existsSync(join(dir, "status.json")),
      "a sweep must not write an archive receipt; it did not archive"
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------ end to end ----

function makeDatabase(path) {
  const db = new DatabaseSync(path);
  db.exec("CREATE TABLE budget (id INTEGER PRIMARY KEY, provider TEXT, cents INTEGER)");
  const insert = db.prepare("INSERT INTO budget (provider, cents) VALUES (?, ?)");
  for (let i = 0; i < 500; i += 1) insert.run(`provider-${i}`, i * 7);
  db.close();
}

/** Tiny in-memory S3 so the full flow runs with no network and no credential. */
function makeS3Stub({ corruptOnGet = false } = {}) {
  const store = new Map();
  const uploads = new Map();
  const metadata = new Map();
  const calls = [];
  let uploadSeq = 0;
  const respond = (status, textBody, headers = {}) => ({
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => headers[String(name).toLowerCase()] ?? null },
    async text() { return textBody; },
  });
  const fetchImpl = async (url, init) => {
    const method = init.method;
    const parsed = new URL(url);
    const [, , ...keyParts] = parsed.pathname.split("/");
    const key = keyParts.join("/");
    calls.push({ method, key: key || "(list)" });

    // CreateMultipartUpload — POST with ?uploads and no uploadId yet.
    if (method === "POST" && parsed.searchParams.has("uploads")) {
      uploadSeq += 1;
      const uploadId = `stub-upload-${uploadSeq}`;
      uploads.set(uploadId, { key, parts: new Map(), headers: init.headers });
      return respond(
        200,
        `<?xml version="1.0"?><InitiateMultipartUploadResult><Bucket>stub</Bucket>` +
          `<Key>${key}</Key><UploadId>${uploadId}</UploadId></InitiateMultipartUploadResult>`
      );
    }
    // CompleteMultipartUpload — assemble the parts in part-number order.
    if (method === "POST" && parsed.searchParams.get("uploadId")) {
      const uploadId = parsed.searchParams.get("uploadId");
      const upload = uploads.get(uploadId);
      if (!upload) return respond(404, "<Error><Code>NoSuchUpload</Code></Error>");
      const assembled = Buffer.concat(
        [...upload.parts.entries()].sort((a, b) => a[0] - b[0]).map(([, body]) => body)
      );
      store.set(upload.key, assembled);
      metadata.set(upload.key, upload.headers);
      uploads.delete(uploadId);
      return respond(
        200,
        `<?xml version="1.0"?><CompleteMultipartUploadResult><Key>${upload.key}</Key></CompleteMultipartUploadResult>`
      );
    }
    if (method === "PUT") {
      const partNumber = parsed.searchParams.get("partNumber");
      if (partNumber !== null) {
        const upload = uploads.get(parsed.searchParams.get("uploadId"));
        if (!upload) return respond(404, "<Error><Code>NoSuchUpload</Code></Error>");
        upload.parts.set(Number(partNumber), Buffer.from(init.body));
        return respond(200, "", { etag: `"stub-etag-${partNumber}"` });
      }
      store.set(key, Buffer.from(init.body));
      return respond(200, "", { etag: '"stub-etag"' });
    }
    if (method === "GET" && parsed.searchParams.get("list-type") === "2") {
      const prefix = parsed.searchParams.get("prefix") ?? "";
      const contents = [...store.entries()]
        .filter(([k]) => k.startsWith(prefix))
        .map(
          ([k, v]) =>
            `<Contents><Key>${k}</Key><Size>${v.length}</Size>` +
            `<LastModified>2026-08-12T00:00:00.000Z</LastModified></Contents>`
        )
        .join("");
      const xml = `<?xml version="1.0"?><ListBucketResult>${contents}<IsTruncated>false</IsTruncated></ListBucketResult>`;
      return respond(200, xml);
    }
    if (method === "HEAD") {
      const stored = store.get(key);
      if (!stored) return respond(404, "");
      return respond(200, "", { ...metadata.get(key), "content-length": String(stored.length) });
    }
    if (method === "GET") {
      const stored = store.get(key);
      if (!stored) return respond(404, "<Error/>");
      const body = corruptOnGet ? Buffer.concat([stored, Buffer.from("x")]) : stored;
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        // Real fetch exposes a web ReadableStream; the archiver streams it.
        body: new Response(body).body,
        async arrayBuffer() { return body.buffer.slice(body.byteOffset, body.byteOffset + body.length); },
        async text() { return ""; },
      };
    }
    if (method === "DELETE") {
      const uploadId = parsed.searchParams.get("uploadId");
      if (uploadId) {
        // AbortMultipartUpload — the parts vanish, no object is created.
        uploads.delete(uploadId);
        return respond(204, "");
      }
      store.delete(key);
      metadata.delete(key);
      return respond(204, "");
    }
    throw new Error(`unexpected ${method}`);
  };
  return { fetchImpl, store, calls, uploads, metadata };
}

function baseEnv(dir, dbPath) {
  return {
    R2_ARCHIVE_ENDPOINT: "https://acct.r2.cloudflarestorage.com",
    R2_ARCHIVE_ACCESS_KEY_ID: "test-key",
    R2_ARCHIVE_SECRET_ACCESS_KEY: "test-secret",
    R2_ARCHIVE_BUCKET: "usage-monitor-prod-v3",
    R2_ARCHIVE_DB_PATH: dbPath,
    R2_ARCHIVE_STATUS_PATH: join(dir, "status.json"),
  };
}

await test("runArchive uploads a verifiable, restorable snapshot", async () => {
  const dir = mkdtempSync(join(tmpdir(), "r2-archive-test-"));
  try {
    const dbPath = join(dir, "prod.db");
    makeDatabase(dbPath);
    const s3 = makeS3Stub();

    const result = await runArchive({ env: baseEnv(dir, dbPath), argv: [], fetchImpl: s3.fetchImpl });

    assert.equal(result.ok, false, "one verified copy is not complete retention");
    assert.equal(result.reason, "retention_deferred");
    assert.match(result.key, /^weekly\/prod-.*\.db\.gz$/);
    assert.equal(s3.store.size, 1);

    // The stored bytes really are a gzipped, openable SQLite database.
    const restored = join(dir, "restored.db");
    writeFileSync(restored, gunzipSync(s3.store.get(result.key)));
    const db = new DatabaseSync(restored, { readOnly: true });
    const row = db.prepare("SELECT COUNT(*) AS n FROM budget").get();
    db.close();
    assert.equal(row.n, 500, "restored archive must contain the source rows");

    const status = JSON.parse(readFileSync(join(dir, "status.json"), "utf8"));
    assert.equal(status.ok, false);
    assert.equal(status.reason, "retention_deferred");
    assert.equal(status.key, result.key);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function fixtureReceipt(s3, key, data = Buffer.from("fixture archive"), snapshotBytes = 123) {
  const sha256 = createHash("sha256").update(data).digest("hex");
  s3.store.set(key, data);
  s3.metadata.set(key, { "x-amz-meta-sha256": sha256, "x-amz-meta-source-bytes": String(snapshotBytes) });
  return { ok: true, key, sha256, snapshotBytes, compressedBytes: data.length };
}

await test("migration adopts only the matching legacy success; newer unverified cannot displace it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "r2-archive-test-"));
  try {
    const dbPath = join(dir, "prod.db");
    makeDatabase(dbPath);
    const s3 = makeS3Stub();
    const old1 = archiveKeyFor("weekly/", new Date(Date.now() - 9 * DAY_MS));
    const legacy = archiveKeyFor("weekly/", new Date(Date.now() - 8 * DAY_MS));
    const failed = archiveKeyFor("weekly/", new Date(Date.now() - 7 * DAY_MS));
    const photo = "api-usage-monitor/prod.db/0001/0000.ltx";
    s3.store.set(old1, Buffer.from("unverified older"));
    const receipt = fixtureReceipt(s3, legacy);
    fixtureReceipt(s3, failed); // Even valid uploader-supplied metadata is not proof.
    s3.store.set(photo, Buffer.from("litestream"));
    writeFileSync(join(dir, "status.json"), JSON.stringify(receipt));
    const result = await runArchive({ env: baseEnv(dir, dbPath), argv: [], fetchImpl: s3.fetchImpl });
    assert.deepEqual(result.pruned, [failed, old1]);
    assert.equal(result.retentionDeferred, false);
    assert.equal(result.verifiedRetainedCount, 2);
    assert.ok(s3.store.has(result.key) && s3.store.has(legacy) && s3.store.has(photo));
    assert.ok(s3.calls.findIndex((c) => c.method === "DELETE") >
      s3.calls.findIndex((c) => c.method === "GET" && c.key === result.key));
    const ledger = JSON.parse(readFileSync(join(dir, "status.json.verified-v1.json"), "utf8"));
    assert.deepEqual(ledger.records.map((x) => x.key), [legacy, result.key]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await test("legacy proof candidate survives a 503 and is verified on a later run", async () => {
  const dir = mkdtempSync(join(tmpdir(), "r2-archive-migration-retry-"));
  try {
    const dbPath = join(dir, "prod.db");
    const statusPath = join(dir, "status.json");
    makeDatabase(dbPath);
    const s3 = makeS3Stub();
    let clock = Date.parse("2026-08-12T00:00:00Z");
    const legacy = archiveKeyFor("weekly/", new Date(clock - 7 * DAY_MS));
    const receipt = fixtureReceipt(s3, legacy);
    writeFileSync(statusPath, JSON.stringify(receipt));
    const options = { env: baseEnv(dir, dbPath), now: () => new Date(clock) };
    const unavailable = async (url, init) =>
      init.method === "GET" && new URL(url).pathname.endsWith(legacy)
        ? new Response("temporary failure", { status: 503 }) : s3.fetchImpl(url, init);
    await assert.rejects(runArchive({ ...options, fetchImpl: unavailable }), /S3 GET.*503/);
    assert.equal(JSON.parse(readFileSync(statusPath, "utf8")).ok, false);
    assert.ok(!existsSync(`${statusPath}.verified-v1.json`));
    assert.ok(s3.store.has(legacy));
    assert.ok(!s3.calls.some(({ method }) => method === "DELETE"));
    const candidate = JSON.parse(readFileSync(`${statusPath}.migration-v1.json`, "utf8"));
    assert.deepEqual(candidate.records.map((v) => v.key), [legacy]);
    clock += 2000;
    const result = await runArchive({ ...options, fetchImpl: s3.fetchImpl });
    assert.equal(result.ok, true);
    assert.equal(result.verifiedRetainedCount, 2);
    assert.ok(s3.calls.some(({ method, key }) => method === "GET" && key === legacy));
    assert.ok(s3.store.has(result.key) && s3.store.has(legacy));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await test("migration preserves all pre-existing objects when legacy verification is missing or stale", async () => {
  for (const state of ["missing", "failed", "different-bytes", "same-length-replacement", "expired"]) {
    const dir = mkdtempSync(join(tmpdir(), "r2-archive-test-"));
    try {
      const dbPath = join(dir, "prod.db");
      makeDatabase(dbPath);
      const s3 = makeS3Stub();
      const prev = archiveKeyFor("weekly/", new Date(Date.now() - (state === "expired" ? 20 : 7) * DAY_MS));
      const other = archiveKeyFor("weekly/", new Date(Date.now() - 8 * DAY_MS));
      const old = fixtureReceipt(s3, prev);
      fixtureReceipt(s3, other);
      if (state !== "missing") writeFileSync(join(dir, "status.json"), JSON.stringify({ ...old, ok: state !== "failed" }));
      if (state === "different-bytes") fixtureReceipt(s3, prev, Buffer.from("replacement"));
      if (state === "same-length-replacement") s3.store.set(prev, Buffer.alloc(old.compressedBytes, 0x61));
      const result = await runArchive({ env: baseEnv(dir, dbPath), argv: [], fetchImpl: s3.fetchImpl });
      assert.equal(result.retentionDeferred, true, state);
      assert.equal(result.ok, false, state);
      assert.equal(result.reason, "retention_deferred", state);
      assert.deepEqual(result.pruned, [], state);
      assert.ok(s3.store.has(prev) && s3.store.has(other) && s3.store.has(result.key), state);
      assert.ok(!s3.calls.some(({method}) => method === "DELETE"), state);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

await test("a proof crossing 14 days during verification defers with an unhealthy receipt", async () => {
  const dir = mkdtempSync(join(tmpdir(), "r2-archive-cutoff-"));
  try {
    const dbPath = join(dir, "prod.db");
    makeDatabase(dbPath);
    const s3 = makeS3Stub();
    let clock = Date.parse("2026-08-12T00:00:00.000Z");
    const old = archiveKeyFor("weekly/", new Date(clock - 14 * DAY_MS + 1000));
    const initial = fixtureReceipt(s3, old);
    writeFileSync(join(dir, "status.json"), JSON.stringify(initial));
    const fetchImpl = async (target, opts) => {
      const response = await s3.fetchImpl(target, opts);
      if (opts.method === "GET" && new URL(target).pathname.endsWith(old)) clock += 2000;
      return response;
    };
    const result = await runArchive({ env: baseEnv(dir, dbPath), fetchImpl, now: () => new Date(clock) });
    const status = JSON.parse(readFileSync(join(dir, "status.json"), "utf8"));
    assert.equal(result.verifiedRetainedCount, 1);
    assert.equal(status.ok, false);
    assert.equal(status.reason, "retention_deferred");
    assert.ok(s3.store.has(old) && s3.store.has(result.key));
    assert.ok(!s3.calls.some(({ method }) => method === "DELETE"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await test("a contending CLI runner cannot overwrite the winning runner's legacy receipt", async () => {
  const dir = mkdtempSync(join(tmpdir(), "r2-archive-contended-"));
  const path = join(dir, "status.json");
  const lock = await holdArchiveLock(`${path}.publish.lock`);
  try {
    assert.equal(lock.held, true);
    const s3 = makeS3Stub();
    const key = archiveKeyFor("weekly/", new Date(Date.now() - DAY_MS));
    const receipt = JSON.stringify(fixtureReceipt(s3, key));
    writeFileSync(path, receipt);
    const script = fileURLToPath(new URL("./ops/r2-weekly-archive.mjs", import.meta.url));
    const result = spawnSync(process.execPath, [script], {
      env: { ...baseEnv(dir, join(dir, "unused.db")), R2_ARCHIVE_WORK_DIR: join(dir, "work") },
      encoding: "utf8", timeout: 18_000,
    });
    assert.equal(result.status, 75, `${result.stdout} ${result.stderr}`);
    assert.equal(readFileSync(path, "utf8"), receipt);
  } finally {
    await lock.release();
    rmSync(dir, { recursive: true, force: true });
  }
});

await test("a failed later status does not erase durable verification history", async () => {
  const dir = mkdtempSync(join(tmpdir(), "r2-archive-test-"));
  try {
    const dbPath = join(dir, "prod.db");
    makeDatabase(dbPath);
    const s3 = makeS3Stub();
    const previous = archiveKeyFor("weekly/", new Date(Date.now() - 7 * DAY_MS));
    const bad = archiveKeyFor("weekly/", new Date(Date.now() - DAY_MS));
    const stored = fixtureReceipt(s3, previous);
    fixtureReceipt(s3, bad);
    writeFileSync(join(dir, "status.json"), JSON.stringify({ ok: false, reason: "download_failed" }));
    writeFileSync(join(dir, "status.json.verified-v1.json"), JSON.stringify({ version: 1,
      bucket: "usage-monitor-prod-v3", prefix: "weekly/", records: [stored] }));
    const result = await runArchive({ env: baseEnv(dir, dbPath), argv: [], fetchImpl: s3.fetchImpl });
    assert.deepEqual(result.pruned, [bad]);
    assert.ok(s3.store.has(previous) && s3.store.has(result.key));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await test("an invalid or wrong-bucket ledger cannot trigger deletes or be overwritten", async () => {
  const dir = mkdtempSync(join(tmpdir(), "r2-archive-test-"));
  try {
    const dbPath = join(dir, "prod.db");
    makeDatabase(dbPath);
    const s3 = makeS3Stub();
    const key = archiveKeyFor("weekly/", new Date(Date.now() - DAY_MS));
    fixtureReceipt(s3, key);
    const ledger = join(dir, "status.json.verified-v1.json");
    const invalidLedgers = [null, { version: 1, bucket: "different-bucket", prefix: "weekly/", records: [] },
      { version: 1, bucket: "usage-monitor-prod-v3", prefix: "weekly/", records: [{ key, sha256: 42 }] }];
    for (const value of invalidLedgers) {
      const invalid = JSON.stringify(value);
      writeFileSync(ledger, invalid);
      await assert.rejects(runArchive({ env: baseEnv(dir, dbPath), argv: [], fetchImpl: s3.fetchImpl }),
        /ledger is unreadable; refusing to prune/);
      assert.equal(readFileSync(ledger, "utf8"), invalid);
      assert.ok(s3.store.has(key));
      assert.ok(!s3.calls.some(({method}) => method === "DELETE"));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await test("an upload transport rejection reports its phase and never verifies or prunes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "r2-archive-test-"));
  try {
    const dbPath = join(dir, "prod.db");
    makeDatabase(dbPath);
    const s3 = makeS3Stub();
    const oldKey = archiveKeyFor("weekly/", new Date(Date.now() - 20 * DAY_MS));
    s3.store.set(oldKey, Buffer.from("old-archive"));
    const methods = [];
    await assert.rejects(runArchive({
      env: baseEnv(dir, dbPath),
      argv: [],
      fetchImpl: async (url, init) => {
        methods.push(init.method);
        if (init.method === "PUT") {
          throw new TypeError("fetch failed", { cause: { code: "UND_ERR_HEADERS_TIMEOUT" } });
        }
        return s3.fetchImpl(url, init);
      },
    }), (error) => {
      assert.equal(error.message, "S3 PUT transport failed (UND_ERR_HEADERS_TIMEOUT)");
      assert.equal(classifyFailure(error), "upload_failed");
      return true;
    });
    // Create, the part's three attempts (the per-part retry budget), then the
    // abort — and nothing else: a failed upload never verifies or prunes.
    assert.deepEqual(methods, ["POST", "PUT", "PUT", "PUT", "DELETE"]);
    assert.equal(s3.uploads.size, 0, "the aborted upload leaves nothing behind");
    assert.deepEqual([...s3.store.keys()], [oldKey]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await test("a corrupted upload aborts the run and deletes nothing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "r2-archive-test-"));
  try {
    const dbPath = join(dir, "prod.db");
    makeDatabase(dbPath);
    const s3 = makeS3Stub({ corruptOnGet: true });
    s3.store.set("weekly/prod-2026-08-05T00-00-00Z.db.gz", Buffer.from("precious-old-backup"));

    await assert.rejects(
      runArchive({ env: baseEnv(dir, dbPath), argv: ["--keep", "1"], fetchImpl: s3.fetchImpl }),
      /hash mismatch/
    );

    assert.ok(
      s3.store.has("weekly/prod-2026-08-05T00-00-00Z.db.gz"),
      "the previous archive survives a failed verification"
    );
    assert.equal(s3.calls.filter((c) => c.method === "DELETE").length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await test("missing credentials fail closed with actionable guidance", async () => {
  const dir = mkdtempSync(join(tmpdir(), "r2-archive-test-"));
  try {
    const dbPath = join(dir, "prod.db");
    makeDatabase(dbPath);
    await assert.rejects(
      runArchive({ env: { R2_ARCHIVE_DB_PATH: dbPath, R2_ARCHIVE_STATUS_PATH: join(dir, "status.json") }, argv: [] }),
      /missing R2 archive credentials.*R2_ARCHIVE_ENDPOINT/s
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await test("the R2 kill switch blocks the archive unless explicitly overridden", async () => {
  const dir = mkdtempSync(join(tmpdir(), "r2-archive-test-"));
  try {
    const dbPath = join(dir, "prod.db");
    makeDatabase(dbPath);
    const env = { ...baseEnv(dir, dbPath), R2_WRITES_DISABLED: "true" };
    await assert.rejects(runArchive({ env, argv: [] }), /kill switch is engaged/);

    const s3 = makeS3Stub();
    const result = await runArchive({
      env: { ...env, R2_ARCHIVE_IGNORE_KILL_SWITCH: "true" },
      argv: [],
      fetchImpl: s3.fetchImpl,
    });
    assert.equal(result.retentionDeferred, true);
    assert.ok(s3.store.has(result.key), "the explicit override ran the archive");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await test("dry run uploads nothing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "r2-archive-test-"));
  try {
    const dbPath = join(dir, "prod.db");
    makeDatabase(dbPath);
    const s3 = makeS3Stub();
    const result = await runArchive({
      env: baseEnv(dir, dbPath),
      argv: ["--dry-run"],
      fetchImpl: s3.fetchImpl,
    });
    assert.equal(result.dryRun, true);
    assert.equal(s3.store.size, 0);
    assert.equal(s3.calls.length, 0);
    assert.ok(!existsSync(join(dir, "status.json")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

console.log(`\n${passes} passed, ${failures} failed`);
if (failures > 0) process.exitCode = 1;
