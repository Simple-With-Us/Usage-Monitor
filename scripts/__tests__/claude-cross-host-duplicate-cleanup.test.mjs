import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import {
  GROUP_QUERY,
  KEEPERS_INDEX,
  KEEPERS_TABLE,
  WINDOW_INDEX,
  WINDOW_TABLE,
  groupRows,
  isCopyOfKeeper,
  planGroups,
  rowProof,
} from "../plan-claude-cross-host-duplicate-cleanup.mjs";
import {
  buildStoredClaudeDuplicatePlan,
  sameGroupKeys,
  storedRowPredicateSql,
} from "../lib/claude-duplicate-stored-plan.mjs";

const planner = join(dirname(fileURLToPath(import.meta.url)), "..", "plan-claude-cross-host-duplicate-cleanup.mjs");

// A stored row as the ledger holds it: the transcript collector's shape, with
// the host dimension naming the instance that stored it.
const row = (key, {
  host = "Mac.Jays.Services",
  instance = host,
  createdAt = "2026-12-02T18:15:03.410+00:00",
  occurredAt = "2026-12-02T18:09:16.255+00:00",
  label = "token:input",
  model = "claude-opus-5-5",
  quantity = 4,
  sessionId = "session-one",
  callId = "msg_one",
  project = null,
  collector = "transcript",
} = {}) => ({
  idempotencyKey: key,
  label,
  keyRef: model,
  quantity,
  occurredAt,
  createdAt,
  sessionId,
  callId,
  hostName: host,
  instanceId: instance,
  collector,
  model,
  project,
  projectName: null,
  projectNameAlias: null,
});

/** The same row as the library reads it: the metadata inside the row. */
const stored = (key, host, changes = {}) => ({
  id: key,
  idempotencyKey: key,
  metadata: { collector: "transcript", model: "claude-opus-5-5", "host.name": host, _producerInstanceId: host },
  ...changes,
});

test("two copies of one call held by two instances are one candidate", () => {
  const mac = row("mac-copy", { host: "Mac.Jays.Services" });
  const server = row("server-copy", { host: "fleet-hetzner-nbg1", createdAt: "2026-12-02T18:18:23.326+00:00" });
  assert.equal(isCopyOfKeeper(mac, server), true);
  assert.equal(isCopyOfKeeper(server, mac), true);
});

test("two copies that differ in any part of the call are not copies", () => {
  const keeper = row("keeper", { host: "fleet-hetzner-nbg1" });
  for (const change of [
    { label: "token:output" },
    { model: "claude-sonnet-5-5" },
    { quantity: 5 },
    { occurredAt: "2026-12-02T18:09:17.000+00:00" },
    { collector: "native" },
  ]) {
    assert.equal(isCopyOfKeeper(row("candidate", change), keeper), false, JSON.stringify(change));
  }
});

test("two calls that share a session and a message id but not a project are not copies", () => {
  const keeper = row("keeper", { host: "fleet-hetzner-nbg1" });
  const other = row("candidate", { host: "Mac.Jays.Services", project: "some-repo" });
  assert.equal(isCopyOfKeeper(other, keeper), false);
});

test("the same instance's two rows are not a cross-host pair", () => {
  const keeper = row("keeper", { host: "Mac.Jays.Services" });
  const candidate = row("candidate", { host: "Mac.Jays.Services" });
  assert.equal(isCopyOfKeeper(candidate, keeper), false);
  assert.equal(sameGroupKeys(stored("keeper", "Mac.Jays.Services"), stored("candidate", "Mac.Jays.Services"), { crossHost: true }), false);
  assert.equal(sameGroupKeys(stored("keeper", "Mac.Jays.Services"), stored("candidate", "Mac.Jays.Services"), {}), true);
});

test("the host dimension may differ for a cross-host pair and must not for a same-host one", () => {
  const mac = stored("mac", "Mac.Jays.Services");
  const server = stored("server", "fleet-hetzner-nbg1");
  assert.equal(sameGroupKeys(mac, server, { crossHost: true }), true);
  assert.equal(sameGroupKeys(mac, server, {}), false);
  assert.equal(sameGroupKeys(mac, stored("other-mac", "Mac.Jays.Services"), { crossHost: true }), false);
});

test("the keeper is the newest row of the group", () => {
  const groups = groupRows([
    row("oldest", { host: "Mac.Jays.Services", createdAt: "2026-12-02T18:15:03.410+00:00" }),
    row("middle", { host: "fleet-hetzner-nbg1", createdAt: "2026-12-02T18:18:23.326+00:00" }),
    row("newest", { host: null, instance: "fleet-hetzner-nbg1", createdAt: "2026-12-02T19:15:05.389+00:00" }),
  ]);
  const plan = planGroups(groups);
  assert.equal(plan.candidates.length, 2);
  assert.deepEqual(plan.candidates.map((entry) => entry.candidate.idempotencyKey), ["oldest", "middle"]);
  assert.equal(plan.candidates.every((entry) => entry.keeper.idempotencyKey === "newest"), true);
});

test("the keeper does not depend on the order the rows arrive in", () => {
  const rows = [
    row("a", { host: "Mac.Jays.Services", createdAt: "2026-12-02T18:15:03.410+00:00" }),
    row("b", { host: "fleet-hetzner-nbg1", createdAt: "2026-12-02T19:15:05.389+00:00" }),
  ];
  const forward = planGroups(groupRows(rows));
  const backward = planGroups(groupRows([...rows].reverse()));
  assert.equal(forward.candidates[0].keeper.idempotencyKey, backward.candidates[0].keeper.idempotencyKey);
  assert.equal(forward.candidates[0].keeper.idempotencyKey, "b");
});

test("a row that is not a copy of the keeper is left in place", () => {
  const groups = groupRows([
    row("keeper", { host: "fleet-hetzner-nbg1", createdAt: "2026-12-02T19:15:05.389+00:00" }),
    row("different", { host: "Mac.Jays.Services", quantity: 99 }),
  ]);
  const plan = planGroups(groups);
  assert.equal(plan.candidates.length, 0);
  assert.equal(plan.skipped.notACopy, 1);
});

test("different labels are different calls even in one session", () => {
  const groups = groupRows([
    row("input", { label: "token:input" }),
    row("output", { label: "token:output" }),
  ]);
  assert.equal(groups.size, 2);
  assert.equal(planGroups(groups).candidates.length, 0);
});

test("a row proof names the row it examined", () => {
  const first = row("one");
  const second = row("one", { quantity: 5 });
  assert.notEqual(rowProof(first), rowProof(second));
  assert.match(rowProof(first), /^[a-f0-9]{64}$/);
});

test("the stored plan accepts a cross-host pair and refuses a same-host one", async () => {
  const client = (rows) => {
    let records = rows;
    const db = {
      externalUsageEvent: {
        findMany: async ({ where }) =>
          structuredClone(records.filter((row) => where.idempotencyKey.in.includes(row.idempotencyKey))),
        deleteMany: async ({ where }) => {
          const count = records.filter((row) => where.id.in.includes(row.id)).length;
          records = records.filter((row) => !where.id.in.includes(row.id));
          return { count };
        },
      },
      externalUsageEventTombstone: { createMany: async () => {}, findMany: async () => [] },
      $executeRaw: async () => {},
      $transaction: async (fn) => fn(db),
    };
    return db;
  };
  const stored = (key, host, createdAt) => ({
    id: key,
    idempotencyKey: key,
    sourceApp: "claude-code",
    provider: "anthropic",
    service: "claude-code",
    metricType: "usage",
    unit: "token",
    label: "token:input",
    quantity: 4,
    keyRef: "claude-opus-5-5",
    costUsd: null,
    requests: null,
    credits: null,
    limit: null,
    billingMode: "estimated",
    confidence: "estimated",
    projectId: null,
    environment: null,
    occurredAt: "2026-12-02T18:09:16.255+00:00",
    createdAt,
    metadata: { collector: "transcript", model: "claude-opus-5-5", "host.name": host, _producerInstanceId: host },
  });
  const proof = {
    idempotencyKey: "mac-copy",
    keeperIdempotencyKey: "server-copy",
    label: "token:input",
    model: "claude-opus-5-5",
    quantity: 4,
    occurredAt: "2026-12-02T18:09:16.255Z",
    keeperOccurredAt: "2026-12-02T18:09:16.255Z",
    crossHost: true,
    sourceProofHash: "a".repeat(64),
    keeperSourceProofHash: "b".repeat(64),
  };
  const crossHost = await buildStoredClaudeDuplicatePlan(
    client([
      stored("mac-copy", "Mac.Jays.Services", "2026-12-02T18:15:03.410+00:00"),
      stored("server-copy", "fleet-hetzner-nbg1", "2026-12-02T18:18:23.326+00:00"),
    ]),
    [proof],
  );
  assert.equal(crossHost.approved.length, 1, "a cross-host pair is a candidate");
  const sameHost = await buildStoredClaudeDuplicatePlan(
    client([
      stored("mac-copy", "Mac.Jays.Services", "2026-12-02T18:15:03.410+00:00"),
      stored("server-copy", "Mac.Jays.Services", "2026-12-02T18:18:23.326+00:00"),
    ]),
    [proof],
  );
  assert.equal(sameHost.approved.length, 0, "a pair from one instance is not a cross-host duplicate");
  assert.equal(sameHost.skipped.mismatch, 1);
});

test("a cross-host pair that disagrees on the project is refused", async () => {
  const client = (rows) => ({
    externalUsageEvent: {
      findMany: async ({ where }) =>
        structuredClone(rows.filter((row) => where.idempotencyKey.in.includes(row.idempotencyKey))),
      deleteMany: async () => ({ count: 0 }),
    },
    externalUsageEventTombstone: { createMany: async () => {}, findMany: async () => [] },
    $executeRaw: async () => {},
    $transaction: async (fn) => fn(client(rows)),
  });
  const stored = (key, host, project) => ({
    id: key,
    idempotencyKey: key,
    sourceApp: "claude-code",
    provider: "anthropic",
    service: "claude-code",
    metricType: "usage",
    unit: "token",
    label: "token:input",
    quantity: 4,
    keyRef: "claude-opus-5-5",
    costUsd: null,
    requests: null,
    credits: null,
    limit: null,
    billingMode: "estimated",
    confidence: "estimated",
    projectId: null,
    environment: null,
    occurredAt: "2026-12-02T18:09:16.255+00:00",
    createdAt: "2026-12-02T18:15:03.410+00:00",
    metadata: {
      collector: "transcript",
      model: "claude-opus-5-5",
      "host.name": host,
      _producerInstanceId: host,
      ...(project ? { project } : {}),
    },
  });
  const plan = await buildStoredClaudeDuplicatePlan(
    client([stored("mac-copy", "Mac.Jays.Services", null), stored("server-copy", "fleet-hetzner-nbg1", "some-repo")]),
    [{
      idempotencyKey: "mac-copy",
      keeperIdempotencyKey: "server-copy",
      label: "token:input",
      model: "claude-opus-5-5",
      quantity: 4,
      occurredAt: "2026-12-02T18:09:16.255Z",
      keeperOccurredAt: "2026-12-02T18:09:16.255Z",
      crossHost: true,
      sourceProofHash: "a".repeat(64),
      keeperSourceProofHash: "b".repeat(64),
    }],
  );
  assert.equal(plan.approved.length, 0);
  assert.equal(plan.skipped.mismatch, 1);
});

/**
 * A ledger with the columns the plan reads, and the shape of a Claude Code
 * transcript row.
 */
function ledger(path) {
  const db = new DatabaseSync(path);
  db.exec(`CREATE TABLE "ExternalUsageEvent" (
    "id" TEXT PRIMARY KEY,
    "idempotencyKey" TEXT NOT NULL,
    "sourceApp" TEXT NOT NULL,
    "environment" TEXT,
    "provider" TEXT NOT NULL,
    "service" TEXT,
    "label" TEXT,
    "keyRef" TEXT,
    "billingMode" TEXT NOT NULL,
    "metricType" TEXT NOT NULL,
    "quantity" REAL,
    "unit" TEXT,
    "costUsd" REAL,
    "requests" INTEGER,
    "credits" REAL,
    "limit" REAL,
    "limitWindow" TEXT,
    "tier" TEXT,
    "confidence" TEXT NOT NULL,
    "windowStart" TEXT,
    "windowEnd" TEXT,
    "occurredAt" TEXT NOT NULL,
    "metadata" TEXT,
    "createdAt" TEXT NOT NULL,
    "providerRequestId" TEXT,
    "verifiedCostUsd" REAL,
    "verifiedAt" TEXT,
    "verificationStatus" TEXT,
    "verifiedSource" TEXT,
    "projectId" TEXT
  )`);
  return db;
}

function insertRow(db, key, {
  host = "Mac.Jays.Services",
  createdAt = "2026-12-02T18:15:03.410+00:00",
  occurredAt = "2026-12-02T18:09:16.255+00:00",
  sessionId = "session-one",
  callId = "msg_one",
  label = "token:input",
  model = "claude-opus-5-5",
  quantity = 4,
  billingMode = "estimated",
  confidence = "estimated",
  costUsd = null,
  collector = "transcript",
} = {}) {
  db.prepare(`INSERT INTO "ExternalUsageEvent" (
    "id", "idempotencyKey", "sourceApp", "environment", "provider", "service", "label", "keyRef",
    "billingMode", "metricType", "quantity", "unit", "costUsd", "requests", "credits", "limit",
    "limitWindow", "tier", "confidence", "windowStart", "windowEnd", "occurredAt", "metadata",
    "createdAt", "providerRequestId", "verifiedCostUsd", "verifiedAt", "verificationStatus",
    "verifiedSource", "projectId"
  ) VALUES (?, ?, 'claude-code', NULL, 'anthropic', 'claude-code', ?, ?, ?, 'usage', ?, 'token',
    ?, NULL, NULL, NULL, NULL, NULL, ?, NULL, NULL, ?, ?, ?, NULL, NULL, NULL, NULL, NULL, NULL)`)
    .run(
      key, key, label, model, billingMode, quantity, costUsd, confidence, occurredAt,
      JSON.stringify({
        collector,
        model,
        "host.name": host,
        _producerInstanceId: host,
        "session.id": sessionId,
        "call.id": callId,
      }),
      createdAt,
    );
}

/** Run the planner over a ledger and read back the manifests it wrote. */
function planLedger(database, { since, until, manifestDir }) {
  const result = execFileSync(process.execPath, [
    planner,
    "--manifest-dir", manifestDir,
    "--since", since,
    "--until", until,
  ], { encoding: "utf8", env: { ...process.env, DATABASE_URL: `file:${database}` } });
  return JSON.parse(result);
}

test("the plan names the group's newest row as the keeper, even when the window ends first", () => {
  const base = mkdtempSync(join(tmpdir(), "cross-host-plan-"));
  try {
    const database = join(base, "ledger.sqlite");
    const manifestDir = join(base, "manifests");
    mkdirSync(manifestDir);
    const db = ledger(database);
    // The group's newest row was written after the window ends.
    insertRow(db, "mac-copy", { host: "Mac.Jays.Services", createdAt: "2026-12-02T18:15:03.410+00:00" });
    insertRow(db, "server-copy", { host: "fleet-hetzner-nbg1", createdAt: "2026-12-02T19:35:44.000+00:00" });
    db.close();
    const summary = planLedger(database, {
      since: "2026-12-01T00:00:00.000Z",
      until: "2026-12-02T19:00:00.000Z",
      manifestDir,
    });
    assert.equal(summary.candidates, 1, "the in-window row is a candidate");
    const manifest = JSON.parse(readFileSync(join(manifestDir, "cross-host-token_input.json"), "utf8"));
    const proof = manifest.candidates[0];
    assert.equal(proof.idempotencyKey, "mac-copy", "the older row is the candidate");
    assert.equal(proof.keeperIdempotencyKey, "server-copy", "the newest row of the group is the keeper, even though the window ended before it");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("a row the cleanup library would refuse is never nominated as a keeper", () => {
  const base = mkdtempSync(join(tmpdir(), "cross-host-plan-"));
  try {
    const database = join(base, "ledger.sqlite");
    const manifestDir = join(base, "manifests");
    mkdirSync(manifestDir);
    const db = ledger(database);
    insertRow(db, "mac-copy", { host: "Mac.Jays.Services", createdAt: "2026-12-02T18:15:03.410+00:00" });
    // The newest row of the group is priced by a poll rather than estimated,
    // so the cleanup library would refuse the pair, and the plan must not
    // nominate it as the keeper or count the pair as removable.
    insertRow(db, "priced-copy", {
      host: "fleet-hetzner-nbg1",
      createdAt: "2026-12-02T18:18:23.326+00:00",
      billingMode: "reported",
    });
    db.close();
    const summary = planLedger(database, {
      since: "2026-12-01T00:00:00.000Z",
      until: "2026-12-03T00:00:00.000Z",
      manifestDir,
    });
    assert.equal(summary.candidates, 0, "a pair the library refuses is not counted as removable");
    const manifest = JSON.parse(readFileSync(join(manifestDir, "cross-host-token_input.json"), "utf8"));
    assert.equal(manifest.candidates.length, 0, "and no proof names it");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("two rows of one instance are not a cross-host pair", () => {
  const base = mkdtempSync(join(tmpdir(), "cross-host-plan-"));
  try {
    const database = join(base, "ledger.sqlite");
    const manifestDir = join(base, "manifests");
    mkdirSync(manifestDir);
    const db = ledger(database);
    insertRow(db, "first", { host: "Mac.Jays.Services", createdAt: "2026-12-02T18:15:03.410+00:00" });
    insertRow(db, "second", { host: "Mac.Jays.Services", createdAt: "2026-12-02T18:18:23.326+00:00" });
    db.close();
    const summary = planLedger(database, {
      since: "2026-12-01T00:00:00.000Z",
      until: "2026-12-03T00:00:00.000Z",
      manifestDir,
    });
    assert.equal(summary.candidates, 0, "one instance's two rows are not a cross-host pair");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("the plan refuses to run without a bounded window", () => {
  const base = mkdtempSync(join(tmpdir(), "cross-host-plan-"));
  try {
    const database = join(base, "ledger.sqlite");
    const manifestDir = join(base, "manifests");
    mkdirSync(manifestDir);
    const db = ledger(database);
    insertRow(db, "mac-copy", { host: "Mac.Jays.Services" });
    db.close();
    assert.throws(
      () => execFileSync(process.execPath, [planner, "--manifest-dir", manifestDir], {
        encoding: "utf8",
        env: { ...process.env, DATABASE_URL: `file:${database}` },
      }),
      /--since and --until are required/,
    );
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("the plan's query looks the keeper up rather than scanning for it", () => {
  // A join against a query that computes ROW_NUMBER() has nothing to look the
  // group up by, so SQLite scans it once for every row of the ledger: on the
  // production ledger that read 142 GB and never finished.  The keepers live in
  // an indexed table for that reason, and the plan says so.
  const base = mkdtempSync(join(tmpdir(), "cross-host-plan-"));
  try {
    const db = ledger(join(base, "ledger.sqlite"));
    db.exec(KEEPERS_TABLE);
    db.exec(KEEPERS_INDEX);
    db.exec(WINDOW_TABLE);
    db.exec(WINDOW_INDEX);
    const steps = db.prepare("EXPLAIN QUERY PLAN " + GROUP_QUERY).all();
    const detail = steps.map((row) => row.detail).join(" | ");
    assert.match(detail, /SEARCH k USING/, "the keeper is looked up through an index");
    assert.doesNotMatch(detail, /SCAN k\b/, "and not scanned once for every row of the ledger");
    db.close();
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("a label the window does not hold is not a label the plan reports", () => {
  // The labels the manifests are opened for decide two things: how many
  // manifest files a run writes, and whether the run fits the cleanup CLI's
  // bound of eight.  Both belong to the window the plan was asked about, so a
  // ledger that holds more labels than the window does must not stop a narrow
  // run from being planned, and must not leave a manifest behind for a label
  // the run never touched.
  const base = mkdtempSync(join(tmpdir(), "cross-host-plan-"));
  try {
    const database = join(base, "ledger.sqlite");
    const manifestDir = join(base, "manifests");
    mkdirSync(manifestDir);
    const db = ledger(database);
    // Nine labels outside the window, so the whole ledger holds more labels
    // than the cleanup CLI reads.
    for (let index = 0; index < 9; index += 1) {
      insertRow(db, `outside-${index}`, {
        label: `token:outside-${index}`,
        sessionId: `session-outside-${index}`,
        callId: `call-outside-${index}`,
        createdAt: "2026-12-02T18:15:03.410+00:00",
      });
    }
    // One cross-host pair inside the window.
    insertRow(db, "mac-copy", { host: "Mac.Jays.Services", createdAt: "2026-12-01T18:15:03.410+00:00" });
    insertRow(db, "server-copy", { host: "fleet-hetzner-nbg1", createdAt: "2026-12-01T19:35:44.000+00:00" });
    db.close();
    const summary = planLedger(database, {
      since: "2026-12-01T00:00:00.000Z",
      until: "2026-12-02T00:00:00.000Z",
      manifestDir,
    });
    assert.equal(summary.candidates, 1, "the pair in the window is planned");
    assert.deepEqual(summary.manifests.map((entry) => entry.label), ["token:input"], "only the label the window holds is reported");
    assert.deepEqual(readdirSync(manifestDir), ["cross-host-token_input.json"], "and no manifest is left for a label the window does not hold");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("the plan's query and the library agree on the shape of a row", () => {
  // The plan nominates the keeper and counts the candidates; the library is
  // what approves them.  If the two disagree on the shape of a row, the plan
  // counts rows the apply path will refuse, one by one, and the cleanup
  // deletes nothing while the plan says it would.
  const predicate = storedRowPredicateSql();
  for (const fragment of [
    '"sourceApp" = \'claude-code\'',
    '"provider" = \'anthropic\'',
    '"service" = \'claude-code\'',
    '"metricType" = \'usage\'',
    '"unit" = \'token\'',
    '"billingMode" = \'estimated\'',
    '"confidence" = \'estimated\'',
    '"costUsd" IS NULL',
    '"tier" IS NULL',
    '"providerRequestId" IS NULL',
    '"verificationStatus" IS NULL',
    "json_extract(\"metadata\", '$.collector') = 'transcript'",
  ]) {
    assert.ok(predicate.includes(fragment), `the plan's query does not require ${fragment}`);
  }
});
