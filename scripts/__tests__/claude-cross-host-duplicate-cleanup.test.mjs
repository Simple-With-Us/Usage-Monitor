import test from "node:test";
import assert from "node:assert/strict";
import {
  groupRows,
  isCopyOfKeeper,
  planGroups,
  rowProof,
} from "../plan-claude-cross-host-duplicate-cleanup.mjs";
import {
  buildStoredClaudeDuplicatePlan,
  sameGroupKeys,
} from "../lib/claude-duplicate-stored-plan.mjs";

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
