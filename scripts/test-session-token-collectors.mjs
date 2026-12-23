#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { UsageTelemetryV2BatchSchema } from "@jaywedgeworth22/congress-trading-shared";
import { fleetIngestJobs, postFleetJobs } from "./fleet-usage-collector.mjs";
import { quotaEventsFromMiniMax } from "./minimax-usage-collector.mjs";
import {
  ANTIGRAVITY_PRODUCER_ID,
  CLAUDE_PRODUCER_ID,
  CODEX_PRODUCER_ID,
  COPILOT_PRODUCER_ID,
  DEEPSEEK_PRODUCER_ID,
  DSH_LEGACY_EVENT_CUTOFF_MS,
  FX_PRODUCER_ID,
  GROK_COST_USD_TICKS,
  GROK_PRODUCER_ID,
  OPENCODE_PRODUCER_ID,
  chunkEvents,
  postUsageBatches,
  isCompleteUsageIngestAck,
  parseAntigravityStatuslineJsonl,
  claudeTranscriptFileKey,
  parseClaudeSessionJsonl,
  parseCodexJsonl,
  parseCopilotEventsJsonl,
  parseDeepSeekSessionJsonl,
  parseFxUsageJsonl,
  parseGrokUpdatesJsonl,
  parseOpencodeMessageRows,
  splitInclusiveCache,
  usageIngestAckAddsUp,
} from "./lib/session-token-collectors.mjs";
import { collectDeepSeekEvents } from "./deepseek-usage-collector.mjs";
import { collectCodexEvents } from "./codex-usage-collector.mjs";
import { collectFxEvents } from "./fx-usage-collector.mjs";
import { collectOpencodeEvents } from "./opencode-usage-collector.mjs";
import { collectClaudeEvents } from "./claude-usage-collector.mjs";
import {
  DEFAULT_COLLECTOR_LOOKBACK_DAYS,
  COLLECTOR_STATE_OVERLAP_MINUTES,
  botFleetChildExclusionEnabled,
  canAdvanceCollectorCheckpoint,
  codexSessionCwd,
  codexSessionId,
  codexSessionKeyFor,
  isBotFleetManagedCodexSession,
  isBotFleetSessionPath,
  parseCollectorArgs,
  readIfFresh,
  recordCollectorSuccess,
  resolveCollectorArgs,
  sessionKeyFor,
  walkFiles,
  warnWhenBotFleetExclusionUnset,
} from "./lib/run-session-token-collector.mjs";
import {
  observedPlanEvent,
  planTypeFromCodexAuth,
} from "./lib/codex-observed-plan.mjs";

function assert(cond, message) {
  if (!cond) {
    console.error(`FAIL ${message}`);
    process.exit(1);
  }
}

assert(
  isCompleteUsageIngestAck(
    { received: 4, persisted: 0, duplicates: 4, pruned: 0, rejected: 0 },
    4,
  ),
  "complete duplicate acknowledgements are accepted",
);
assert(
  !isCompleteUsageIngestAck({ received: 4, persisted: 4, rejected: 0 }, 4),
  "partial 2xx acknowledgement bodies are never assumed delivered",
);

const split = splitInclusiveCache({
  input: 30297,
  output: 386,
  cacheRead: 9984,
  cacheCreation: 0,
});
assert(split.input === 30297 - 9984, "codex uncached input");
assert(split.cacheRead === 9984, "codex cache read");
assert(split.output === 386, "codex output");

const antigravityStatusEvents = parseAntigravityStatuslineJsonl(
  JSON.stringify({
    type: "antigravity.statusline.usage",
    occurredAt: "2026-09-13T12:00:00.000Z",
    sessionHash: "a".repeat(64),
    signature: "b".repeat(64),
    model: "Gemini 3.8 Flash (High)",
    breakdownComplete: true,
    usage: { input: 63_382, output: 346, cacheRead: 20_857, cacheCreation: 0 },
  }),
);
assert(antigravityStatusEvents.length === 3, "Antigravity status line emits exact token splits");
assert(
  antigravityStatusEvents.find((event) => event.label === "token:input")?.quantity === 63_382,
  "Antigravity status line preserves exclusive input tokens",
);
assert(
  antigravityStatusEvents.every((event) => event.confidence === "actual"),
  "Antigravity status line counts are provider-reported",
);
assert(
  !JSON.stringify(antigravityStatusEvents).includes("transcript"),
  "Antigravity events omit transcript content and paths",
);

const statuslineStateRoot = await mkdtemp(join(tmpdir(), "ag-statusline-"));
try {
  const sink = join(dirname(fileURLToPath(import.meta.url)), "antigravity-statusline-telemetry.mjs");
  const runStatusline = (contextWindow, agentState) => execFileSync(
    process.execPath,
    [sink],
    {
      env: { ANTIGRAVITY_TELEMETRY_STATE_DIR: statuslineStateRoot },
      input: JSON.stringify({
        conversation_id: "private-session-id",
        cwd: "/private/workspace",
        model: { id: "gemini-3.8-flash" },
        agent_state: agentState,
        context_window: contextWindow,
      }),
    },
  );
  runStatusline({
    total_input_tokens: 500,
    total_output_tokens: 100,
    current_usage: {
      input_tokens: 80,
      output_tokens: 20,
      cache_read_input_tokens: 20,
      cache_creation_input_tokens: 0,
    },
  }, "tool_use");
  runStatusline({
    total_input_tokens: 650,
    total_output_tokens: 130,
    current_usage: {
      input_tokens: 100,
      output_tokens: 30,
      cache_read_input_tokens: 40,
      cache_creation_input_tokens: 10,
    },
  }, "idle");
  runStatusline({
    total_input_tokens: 800,
    total_output_tokens: 160,
    current_usage: {
      input_tokens: 10,
      output_tokens: 10,
      cache_read_input_tokens: 5,
      cache_creation_input_tokens: 0,
    },
  }, "idle");
  runStatusline({
    total_input_tokens: 50,
    total_output_tokens: 5,
    current_usage: {
      input_tokens: 50,
      output_tokens: 5,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
    },
  }, "tool_use");
  const captured = await readFile(join(statuslineStateRoot, "usage.jsonl"), "utf8");
  const capturedRows = captured.trim().split("\n").map((line) => JSON.parse(line));
  assert(capturedRows.length === 4, "status line captures each cumulative-token change and reset");
  assert(capturedRows[0].breakdownComplete === false, "first install does not assign mixed history to the current request");
  assert(capturedRows[1].breakdownComplete === true, "matching current usage preserves exact cache split");
  assert(capturedRows[2].breakdownComplete === false, "missed requests retain exact total deltas without inventing cache split");
  assert(
    capturedRows[2].usage.input === 150 && capturedRows[2].usage.output === 30,
    "unreconciled status update uses cumulative input and output deltas",
  );
  assert(
    capturedRows[3].counterGeneration === 1 &&
      capturedRows[3].inputDelta === 50 && capturedRows[3].outputDelta === 5,
    "counter reset starts a new generation without waiting for the old high-water mark",
  );
  await rm(join(statuslineStateRoot, "capture-state.json"), { force: true });
  runStatusline({
    total_input_tokens: 50,
    total_output_tokens: 5,
    current_usage: {
      input_tokens: 50,
      output_tokens: 5,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
    },
  }, "tool_use");
  const replayedRows = (await readFile(join(statuslineStateRoot, "usage.jsonl"), "utf8"))
    .trim().split("\n").map((line) => JSON.parse(line));
  assert(
    replayedRows.length === 4,
    "status-line state loss recovers from the durable snapshot without appending a conflicting retry",
  );
  assert(!captured.includes("private-session-id"), "status line hashes the private session id");
  assert(!captured.includes("/private/workspace"), "status line omits workspace paths");
  const capturedEvents = parseAntigravityStatuslineJsonl(captured);
  const firstCaptureEvents = capturedEvents.filter((event) =>
    event.producerKeyRef === "unknown-antigravity-model" &&
    (event.quantity === 500 || event.quantity === 100)
  );
  assert(
    firstCaptureEvents.length === 2 && firstCaptureEvents.every((event) =>
      event.producerKeyRef === "unknown-antigravity-model" &&
      event.metadata.modelAttributionComplete === false
    ),
    "first-install mixed history keeps exact totals but unknown model attribution",
  );
  assert(
    capturedEvents.some((event) =>
      event.label === "token:inputUnsplit" && event.metadata.tokenBreakdownComplete === false
    ),
    "unreconciled input remains exact total usage with incomplete cost provenance",
  );
} finally {
  await rm(statuslineStateRoot, { recursive: true, force: true });
}

const minimaxQuotaEvents = quotaEventsFromMiniMax(
  {
    model_remains: [
      {
        model_name: "MiniMax-M3",
        end_time: 1789293600000,
        current_interval_remaining_percent: 88,
        weekly_end_time: 1789344000000,
        current_weekly_remaining_percent: 93,
      },
    ],
  },
  new Date("2026-09-13T12:00:00.000Z"),
);
assert(minimaxQuotaEvents.length === 2, "MiniMax emits rolling and weekly quota windows");
assert(minimaxQuotaEvents[0].credits === 88, "MiniMax remaining percent preserved");
assert(minimaxQuotaEvents[0].producerKeyRef === "MiniMax-M3", "MiniMax model preserved");
const sameMiniMaxObservation = quotaEventsFromMiniMax(
  { model_remains: [{
    model_name: "MiniMax-M3",
    end_time: 1789293600000,
    current_interval_remaining_percent: 88,
  }] },
  new Date("2026-09-13T12:00:00.000Z"),
);
const laterMiniMaxObservation = quotaEventsFromMiniMax(
  { model_remains: [{
    model_name: "MiniMax-M3",
    end_time: 1789293600000,
    current_interval_remaining_percent: 87,
  }] },
  new Date("2026-09-13T12:01:00.000Z"),
);
assert(
  minimaxQuotaEvents[0].eventId === sameMiniMaxObservation[0].eventId,
  "MiniMax exact observation retries keep the same event id",
);
assert(
  minimaxQuotaEvents[0].eventId !== laterMiniMaxObservation[0].eventId,
  "MiniMax polls in the same quota window use distinct observation ids",
);
assert(
  UsageTelemetryV2BatchSchema.safeParse({
    schemaVersion: 2,
    producerId: "minimax-code",
    producerInstanceId: "test-host",
    events: minimaxQuotaEvents,
  }).success,
  "MiniMax quota batch schema valid",
);

assert(
  isBotFleetSessionPath("/Users/test/.botfleet/workspaces/child/session.jsonl.zstd") &&
    isBotFleetSessionPath("/tmp/.botfleet-workspaces-child/session.jsonl.zstd") &&
    !isBotFleetSessionPath("/Users/test/.dsh/sessions/local/session.jsonl.zstd"),
  "BotFleet child-path detection covers both managed workspace layouts",
);
assert(
  // Claude Code's projects-folder name for cwd /Users/jay/.botfleet/workspaces/<id>.
  isBotFleetSessionPath(
    "/Users/jay/.claude/projects/-Users-jay--botfleet-workspaces-0b6c/4f1e.jsonl",
    {}
  ) &&
    !isBotFleetSessionPath("/Users/jay/.claude/projects/-Users-jay-Code-Usage-Monitor/4f1e.jsonl", {}),
  "BotFleet child-path detection matches Claude's projects-folder encoding",
);
assert(
  !isBotFleetSessionPath("/Users/jay/.claude/projects/-Users-jay-Code-my-botfleet-workspaces-notes/s.jsonl", {}) &&
    !isBotFleetSessionPath("/Users/jay/Code/botfleet-workspaces-tool/x.jsonl", {}),
  "BotFleet child-path detection ignores ordinary folders that merely mention the name",
);
assert(
  isBotFleetSessionPath("/srv/bf/data/workspaces/abc/", {
    BOTFLEET_WORKSPACES_DIRS: "/srv/bf/data/workspaces/",
  }) &&
    !isBotFleetSessionPath("/srv/bf/data/workspaces-old/abc/", {
      BOTFLEET_WORKSPACES_DIRS: "/srv/bf/data/workspaces",
    }),
  "BotFleet child-path detection honours BOTFLEET_WORKSPACES_DIRS on real paths",
);

const traversalRoot = await mkdtemp(join(tmpdir(), "collector-traversal-"));
try {
  const notDirectory = join(traversalRoot, "not-a-directory");
  await writeFile(notDirectory, "fixture");
  let traversalErrors = 0;
  const traversed = await walkFiles(notDirectory, {
    suffix: ".jsonl",
    onTraversalError: () => { traversalErrors += 1; },
  });
  assert(
    traversed.length === 0 && traversalErrors === 1,
    "directory traversal errors mark a collector scan incomplete",
  );
  traversalErrors = 0;
  await walkFiles(join(traversalRoot, "provider-not-installed"), {
    suffix: ".jsonl",
    onTraversalError: () => { traversalErrors += 1; },
  });
  assert(traversalErrors === 0, "a missing provider root remains a valid empty scan");
  const child = join(traversalRoot, "disappearing-child");
  mkdirSync(child);
  await writeFile(join(child, "usage.jsonl"), "fixture");
  const missingChild = await walkFiles(traversalRoot, {
    suffix: ".jsonl",
    reportMissing: true,
    readDirectory: async (directory, options) => {
      const entries = await readdir(directory, options);
      if (directory === traversalRoot) await rm(child, { recursive: true });
      return entries;
    },
    onTraversalError: (error) => { if (error.code === "ENOENT") traversalErrors += 1; },
  });
  assert(missingChild.length === 0 && traversalErrors === 1, "opted-in scans report a nested directory disappearing after discovery");
} finally {
  await rm(traversalRoot, { recursive: true, force: true });
}

const codexFixture = [
  JSON.stringify({
    type: "turn_context",
    timestamp: "2026-08-01T12:00:00.000Z",
    payload: { model: "gpt-5.6-sol" },
  }),
  JSON.stringify({
    type: "event_msg",
    timestamp: "2026-08-01T12:00:01.000Z",
    payload: {
      type: "token_count",
      info: {
        last_token_usage: {
          input_tokens: 1000,
          output_tokens: 100,
          cached_input_tokens: 200,
          cache_write_input_tokens: 50,
          reasoning_output_tokens: 20,
          total_tokens: 1100,
        },
      },
    },
  }),
].join("\n");

const codexEvents = parseCodexJsonl(codexFixture, { sessionKey: "test/session.jsonl" });
assert(codexEvents.length === 4, `codex event count ${codexEvents.length}`);
assert(
  codexEvents.every((e) => e.producerKeyRef === "gpt-5.6-sol"),
  "codex model from turn_context"
);
assert(
  codexEvents.find((e) => e.label === "token:input")?.quantity === 800,
  "codex uncached input quantity"
);
assert(
  codexEvents.find((e) => e.label === "token:cacheRead")?.quantity === 200,
  "codex cache read quantity"
);
assert(
  codexEvents.find((e) => e.label === "token:cacheCreation")?.quantity === 50,
  "codex cache write quantity"
);
assert(
  new Set(codexEvents.map((e) => e.eventId)).size === codexEvents.length,
  "codex eventIds unique"
);

const lastUsage = {
  input_tokens: 1000,
  output_tokens: 100,
  cached_input_tokens: 200,
  cache_write_input_tokens: 50,
  reasoning_output_tokens: 20,
  total_tokens: 1100,
};
const sameTotal = {
  input_tokens: 1000,
  cached_input_tokens: 200,
  output_tokens: 100,
  cache_write_input_tokens: 50,
  reasoning_output_tokens: 20,
  total_tokens: 1100,
};
const nextTotal = {
  input_tokens: 2500,
  cached_input_tokens: 400,
  output_tokens: 180,
  cache_write_input_tokens: 50,
  reasoning_output_tokens: 30,
  total_tokens: 2680,
};
const replayFixture = [
  JSON.stringify({
    type: "turn_context",
    timestamp: "2026-08-01T12:00:00.000Z",
    payload: { model: "gpt-5.6-sol" },
  }),
  JSON.stringify({
    type: "event_msg",
    timestamp: "2026-08-01T12:00:01.000Z",
    payload: {
      type: "token_count",
      info: { last_token_usage: lastUsage, total_token_usage: sameTotal },
    },
  }),
  JSON.stringify({
    type: "event_msg",
    timestamp: "2026-08-01T12:00:02.000Z",
    payload: {
      type: "token_count",
      info: { last_token_usage: lastUsage, total_token_usage: sameTotal },
    },
  }),
  JSON.stringify({
    type: "event_msg",
    timestamp: "2026-08-01T12:00:03.000Z",
    payload: {
      type: "token_count",
      info: {
        last_token_usage: {
          input_tokens: 1500,
          output_tokens: 80,
          cached_input_tokens: 200,
          cache_write_input_tokens: 0,
          total_tokens: 1580,
        },
        total_token_usage: nextTotal,
      },
    },
  }),
].join("\n");
const replayEvents = parseCodexJsonl(replayFixture, { sessionKey: "test/replay.jsonl" });
assert(
  replayEvents.length === 7,
  `codex replay skip ${replayEvents.length}`
);
assert(
  replayEvents.filter((e) => e.label === "token:input").reduce((sum, e) => sum + e.quantity, 0) ===
    800 + 1300,
  "codex replay does not double last_token_usage"
);

function fakeJwt(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `eyJhbGciOiJub25lIn0.${body}.sig`;
}
const observedPlus = planTypeFromCodexAuth({
  tokens: {
    id_token: fakeJwt({
      "https://api.openai.com/auth": { chatgpt_plan_type: "plus" },
    }),
  },
});
assert(observedPlus === "plus", `codex observed plan ${observedPlus}`);
assert(planTypeFromCodexAuth({ tokens: {} }) === null, "missing id_token is not a plan");
const planEvent = observedPlanEvent({
  planType: "plus",
  occurredAtIso: "2026-09-03T12:00:00.000Z",
});
assert(planEvent.label === "observed-plan", "observed-plan label");
assert(planEvent.producerKeyRef === "plus", "observed-plan key");
assert(planEvent.metricType === "quota_sync", "observed-plan metric");
assert(
  !JSON.stringify(planEvent).includes("eyJ"),
  "observed-plan event must not include a JWT"
);
UsageTelemetryV2BatchSchema.parse({
  schemaVersion: 2,
  producerId: CODEX_PRODUCER_ID,
  producerInstanceId: "test-host",
  events: [planEvent],
});

assert(DEFAULT_COLLECTOR_LOOKBACK_DAYS === 180, "default collector lookback days");
const defaultArgs = parseCollectorArgs(["node", "codex-usage-collector.mjs"]);
const defaultAgeMs = Date.now() - defaultArgs.since.getTime();
const dayMs = 86_400_000;
assert(
  defaultAgeMs > 170 * dayMs && defaultAgeMs < 190 * dayMs,
  `default since is ~180d, not UTC month start (${defaultArgs.since.toISOString()})`
);
const sevenDayArgs = parseCollectorArgs(["node", "x", "--days", "7"]);
assert(
  Math.abs(Date.now() - sevenDayArgs.since.getTime() - 7 * dayMs) < 5_000,
  "--days 7"
);
const sinceArgs = parseCollectorArgs(["node", "x", "--since", "2026-06-15T00:00:00.000Z"]);
assert(sinceArgs.since.toISOString() === "2026-06-15T00:00:00.000Z", "--since ISO");
assert(sinceArgs.explicitSince === true, "--since marks explicit backfill");

const stateRoot = await mkdtemp(join(tmpdir(), "usage-collector-state-"));
try {
  const successfulThrough = new Date("2026-09-13T12:00:00.000Z");
  await recordCollectorSuccess(CODEX_PRODUCER_ID, successfulThrough, { stateRoot });
  const resumed = await resolveCollectorArgs(
    ["node", "codex-usage-collector.mjs"],
    CODEX_PRODUCER_ID,
    { stateRoot, now: new Date("2026-09-13T13:00:00.000Z") },
  );
  assert(resumed.resumedFromState === true, "collector resumes from durable success state");
  assert(
    resumed.since.toISOString() ===
      new Date(successfulThrough.getTime() - COLLECTOR_STATE_OVERLAP_MINUTES * 60_000).toISOString(),
    "collector replays the bounded overlap",
  );
  const explicit = await resolveCollectorArgs(
    ["node", "codex-usage-collector.mjs", "--days", "7"],
    CODEX_PRODUCER_ID,
    { stateRoot, now: new Date("2026-09-13T13:00:00.000Z") },
  );
  assert(explicit.resumedFromState === false, "explicit backfill bypasses collector state");
  assert(
    !canAdvanceCollectorCheckpoint(explicit),
    "explicit backfill cannot advance the recurring checkpoint",
  );
  const persistedState = JSON.parse(
    await readFile(join(stateRoot, `${CODEX_PRODUCER_ID}.json`), "utf8"),
  );
  assert(
    persistedState.successfulThrough === successfulThrough.toISOString(),
    "collector success state persists atomically",
  );
  await writeFile(
    join(stateRoot, `${CODEX_PRODUCER_ID}.json`),
    `${JSON.stringify({
      version: 1,
      producerId: CODEX_PRODUCER_ID,
      successfulThrough: "2026-09-14T13:00:00.000Z",
    })}\n`,
  );
  const futureState = await resolveCollectorArgs(
    ["node", "codex-usage-collector.mjs"],
    CODEX_PRODUCER_ID,
    { stateRoot, now: new Date("2026-09-13T13:00:00.000Z") },
  );
  assert(!futureState.resumedFromState, "future collector checkpoint is rejected");
  let readFailed = false;
  await readIfFresh(join(stateRoot, "missing.jsonl"), {
    onReadError: () => { readFailed = true; },
  });
  assert(readFailed, "unreadable scan inputs are surfaced to the collector");
  assert(
    !canAdvanceCollectorCheckpoint(defaultArgs, { scanComplete: false }),
    "incomplete scans cannot advance the recurring checkpoint",
  );
} finally {
  await rm(stateRoot, { recursive: true, force: true });
}

const botFleetSessionMeta = JSON.stringify({
  type: "session_meta",
  payload: {
    originator: "botfleet",
    cwd: "/Users/jay/.botfleet/workspaces/test",
  },
});
assert(
  isBotFleetManagedCodexSession(botFleetSessionMeta),
  "BotFleet Codex child sessions are identified before standalone ingest",
);
assert(
  codexSessionId(botFleetSessionMeta) === undefined &&
    codexSessionId(
      [
        botFleetSessionMeta,
        JSON.stringify({ type: "session_meta", payload: { id: " 019a-thread " } }),
      ].join("\n"),
    ) === "019a-thread",
  "Codex session id skips a session_meta row that has no id",
);
assert(
  !botFleetChildExclusionEnabled({}),
  "BotFleet child exclusion stays gated until durable BotFleet delivery is active",
);
assert(
  botFleetChildExclusionEnabled({ USAGE_MONITOR_EXCLUDE_BOTFLEET_CHILDREN: "1" }),
  "BotFleet child exclusion requires the explicit activation flag",
);
assert(
  !isBotFleetManagedCodexSession(
    JSON.stringify({ type: "session_meta", payload: { originator: "codex_cli_rs", cwd: "/tmp/test" } }),
  ),
  "standalone Codex sessions remain eligible",
);

{
  const root = await mkdtemp(join(tmpdir(), "codex-workspace-attribution-"));
  try {
    mkdirSync(join(root, "sessions"));
    const metadata = (id, cwd, originator = "codex_cli_rs") => ({ type: "session_meta", payload: { id, cwd, originator } });
    const usage = { type: "event_msg", timestamp: "2026-11-01T12:00:00Z", payload: { type: "token_count", info: { last_token_usage: { input_tokens: 10, output_tokens: 2 } } } };
    for (const [id, cwd] of [
      ["managed", "/srv/botfleet/data/workspaces/child"],
      ["sibling", "/srv/botfleet/data/workspaces-other/child"],
      ["traversal", "/srv/botfleet/data/workspaces/../ordinary"],
      ["ordinary", "/ordinary"],
    ]) {
      await writeFile(join(root, "sessions", `${id}.jsonl`), [metadata(id, cwd), usage,
        metadata("later-hint", "/srv/botfleet/data/workspaces/decoy")].map(JSON.stringify).join("\n"));
    }
    const baseline = await collectCodexEvents({ codexHome: root, env: {} });
    const configuredEnv = { BOTFLEET_WORKSPACES_DIRS: "/srv/botfleet/data/workspaces/" };
    const linked = await collectCodexEvents({ codexHome: root, env: configuredEnv });
    assert(baseline.length === 8 && linked.length === baseline.length, "configured Codex attribution keeps every native token slice");
    const withoutWorkspaceHint = (events) => events.map((event) => {
      const copy = structuredClone(event);
      delete copy.metadata["workspace.botfleetHint"];
      return copy;
    });
    assert(JSON.stringify(withoutWorkspaceHint(linked)) === JSON.stringify(baseline), "Codex workspace hint changes no event id, measurement, session identity or other field");
    assert(linked.filter((event) => event.metadata["session.id"] === "managed").every((event) => event.metadata["workspace.botfleetHint"] === "configured-root"), "configured workspace adds a non-authoritative hint to the exact Codex session");
    assert(linked.every((event) => !event.metadata["agent.launcher"]), "workspace membership never asserts BotFleet launch provenance");
    assert(linked.filter((event) => event.metadata["session.id"] !== "managed").every((event) => !event.metadata["workspace.botfleetHint"]), "siblings, traversal and later metadata hints do not acquire a workspace hint");
    assert(!JSON.stringify(linked).includes("/srv/"), "workspace paths are never emitted");
    const exclusionEnabled = await collectCodexEvents({ codexHome: root, env: { ...configuredEnv, USAGE_MONITOR_EXCLUDE_BOTFLEET_CHILDREN: "1" } });
    assert(JSON.stringify(exclusionEnabled) === JSON.stringify(linked), "new configured-root attribution never expands legacy child exclusion");
    assert(codexSessionCwd([metadata("first", undefined), metadata("later", "/srv/botfleet/data/workspaces/decoy")].map(JSON.stringify).join("\n")) === undefined, "missing authoritative cwd stays unknown");
    assert(codexSessionCwd([metadata(undefined, "/srv/botfleet/data/workspaces/decoy"), metadata("later", "/ordinary")].map(JSON.stringify).join("\n")) === undefined, "a cwd without its own session identity is never joined to a later session");
    await writeFile(join(root, "sessions", "legacy-managed.jsonl"), [metadata("legacy-managed", "/ordinary", "botfleet"), usage].map(JSON.stringify).join("\n"));
    const legacyExcluded = await collectCodexEvents({ codexHome: root, env: { ...configuredEnv, USAGE_MONITOR_EXCLUDE_BOTFLEET_CHILDREN: "1" } });
    assert(JSON.stringify(legacyExcluded) === JSON.stringify(linked), "previously recognized BotFleet children still obey the existing exclusion switch");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const codexHome = "/Users/jay/.codex";
const rolloutName =
  "rollout-2026-08-22T13-02-51-5973b6c0-94b8-487b-a530-2aeb6098ae0e.jsonl";
const liveRollout = join(codexHome, "sessions", "2026", "08", "22", rolloutName);
const flatArchive = join(codexHome, "archived_sessions", rolloutName);
const nestedArchive = join(codexHome, "archived_sessions", "2026", "08", "22", rolloutName);
assert(
  sessionKeyFor(codexHome, liveRollout) !== sessionKeyFor(codexHome, flatArchive),
  "raw relative keys change after Codex flatten-archive"
);
assert(
  codexSessionKeyFor(codexHome, liveRollout) === `sessions/2026/08/22/${rolloutName}`,
  "live Codex sessionKey"
);
assert(
  codexSessionKeyFor(codexHome, flatArchive) === codexSessionKeyFor(codexHome, liveRollout),
  "flattened archive remaps to the live sessions/YYYY/MM/DD key"
);
assert(
  codexSessionKeyFor(codexHome, nestedArchive) === codexSessionKeyFor(codexHome, liveRollout),
  "nested archive remaps to the same live key"
);
const liveParsed = parseCodexJsonl(codexFixture, {
  sessionKey: codexSessionKeyFor(codexHome, liveRollout),
});
const rawArchiveParsed = parseCodexJsonl(codexFixture, {
  sessionKey: sessionKeyFor(codexHome, flatArchive),
});
const remappedArchiveParsed = parseCodexJsonl(codexFixture, {
  sessionKey: codexSessionKeyFor(codexHome, flatArchive),
});
assert(
  liveParsed[0].eventId !== rawArchiveParsed[0].eventId,
  "path-based sessionKey would persist archive as new events"
);
assert(
  liveParsed[0].eventId === remappedArchiveParsed[0].eventId,
  "normalized archive key is idempotent with the live ingest"
);

const grokFixture = JSON.stringify({
  method: "session/update",
  timestamp: "2026-08-01T12:00:00.000Z",
  params: {
    sessionId: "sess-test",
    update: {
      sessionUpdate: "turn_completed",
      usage: {
        inputTokens: 10000,
        outputTokens: 500,
        cachedReadTokens: 2000,
        cacheCreationTokens: 100,
        reasoningTokens: 50,
        totalTokens: 10500,
        costUsdTicks: 2 * GROK_COST_USD_TICKS,
        modelUsage: {
          "grok-4.6-build": {
            inputTokens: 10000,
            outputTokens: 500,
            cachedReadTokens: 2000,
            cacheCreationTokens: 100,
            reasoningTokens: 50,
            totalTokens: 10500,
            costUsdTicks: 2 * GROK_COST_USD_TICKS,
          },
        },
      },
    },
  },
});

const grokEvents = parseGrokUpdatesJsonl(grokFixture, {
  sessionKey: "sessions/cwd/sess/updates.jsonl",
});
const grokTokens = grokEvents.filter((e) => e.metricType === "usage");
const grokCosts = grokEvents.filter((e) => e.metricType === "cost");
assert(grokTokens.length === 4, `grok token events ${grokTokens.length}`);
assert(grokCosts.length === 1, `grok cost events ${grokCosts.length}`);
assert(grokTokens[0].producerKeyRef === "grok-4.6-build", "grok model");
assert(
  grokTokens.find((e) => e.label === "token:input")?.quantity === 8000,
  "grok uncached input"
);
assert(grokCosts[0].costUsd === 2, "grok ticks to usd");
assert(grokEvents.every((e) => e.billingMode === "estimated"), "never cash");

const skipIncomplete = parseGrokUpdatesJsonl(
  JSON.stringify({
    method: "session/update",
    timestamp: "2026-08-01T12:00:00.000Z",
    params: { update: { sessionUpdate: "agent_message_chunk" } },
  }),
  { sessionKey: "x" }
);
assert(skipIncomplete.length === 0, "in-progress grok turns ignored");

const copilotFirst = {
  type: "session.shutdown",
  id: "shut-1",
  timestamp: "2026-08-01T12:00:00.000Z",
  data: {
    modelMetrics: {
      "deepseek-v4-pro": {
        usage: {
          inputTokens: 1000,
          outputTokens: 100,
          cacheReadTokens: 200,
          cacheWriteTokens: 50,
          reasoningTokens: 40,
        },
      },
    },
  },
};
const copilotReplay = {
  ...copilotFirst,
  id: "shut-2",
  timestamp: "2026-08-01T12:05:00.000Z",
};
const copilotNext = {
  type: "session.shutdown",
  id: "shut-3",
  timestamp: "2026-08-01T12:10:00.000Z",
  data: {
    modelMetrics: {
      "deepseek-v4-pro": {
        inputTokens: 2500,
        outputTokens: 180,
        cacheReadTokens: 400,
        cacheWriteTokens: 50,
      },
    },
  },
};
const copilotEvents = parseCopilotEventsJsonl(
  [JSON.stringify(copilotFirst), JSON.stringify(copilotReplay), JSON.stringify(copilotNext)].join(
    "\n"
  ),
  { sessionKey: "session-state/abc/events.jsonl" }
);
assert(copilotEvents.length === 7, `copilot event count ${copilotEvents.length}`);
assert(
  copilotEvents.every((e) => e.producerKeyRef === "deepseek-v4-pro"),
  "copilot model"
);
assert(
  copilotEvents.filter((e) => e.label === "token:input").reduce((sum, e) => sum + e.quantity, 0) ===
    750 + 1300,
  "copilot shutdown deltas, not cumulative double-count"
);
assert(
  copilotEvents.find((e) => e.label === "token:cacheRead")?.quantity === 200,
  "copilot first cache read"
);
const copilotPublished = parseCopilotEventsJsonl(
  JSON.stringify({
    type: "session.shutdown",
    timestamp: "2026-05-07T10:57:19.746Z",
    data: {
      modelMetrics: {
        "claude-opus-4.7": {
          usage: {
            inputTokens: 23399,
            outputTokens: 2994,
            cacheReadTokens: 10069,
            cacheWriteTokens: 13324,
            reasoningTokens: 0,
          },
        },
      },
    },
  }),
  { sessionKey: "ccusage-1174" }
);
const copilotPublishedInput = copilotPublished.find((e) => e.label === "token:input")?.quantity ?? 0;
assert(
  copilotPublishedInput === 6,
  `copilot inputTokens includes cache writes; expected 6 uncached, got ${copilotPublishedInput}`
);
assert(
  copilotPublished.find((e) => e.label === "token:cacheRead")?.quantity === 10069,
  "copilot published cache read"
);
assert(
  copilotPublished.find((e) => e.label === "token:cacheCreation")?.quantity === 13324,
  "copilot published cache write"
);
assert(
  copilotEvents.every((e) => e.billingMode === "estimated" && e.provider === "github-copilot"),
  "copilot never cash"
);
assert(
  parseCopilotEventsJsonl(
    JSON.stringify({
      type: "assistant.message",
      data: { outputTokens: 12, model: "gpt-5.4" },
    }),
    { sessionKey: "x" }
  ).length === 0,
  "copilot per-message output is not ingested (would double-count shutdown totals)"
);

const batch = {
  schemaVersion: 2,
  producerId: CODEX_PRODUCER_ID,
  producerInstanceId: "test-host",
  events: codexEvents,
};
const parsed = UsageTelemetryV2BatchSchema.safeParse(batch);
assert(parsed.success, `codex batch schema ${parsed.success ? "" : JSON.stringify(parsed.error)}`);

const grokBatch = {
  schemaVersion: 2,
  producerId: GROK_PRODUCER_ID,
  producerInstanceId: "test-host",
  events: grokEvents,
};
const grokParsed = UsageTelemetryV2BatchSchema.safeParse(grokBatch);
assert(
  grokParsed.success,
  `grok batch schema ${grokParsed.success ? "" : JSON.stringify(grokParsed.error)}`
);

const copilotBatch = {
  schemaVersion: 2,
  producerId: COPILOT_PRODUCER_ID,
  producerInstanceId: "test-host",
  events: copilotEvents,
};
const copilotParsed = UsageTelemetryV2BatchSchema.safeParse(copilotBatch);
assert(
  copilotParsed.success,
  `copilot batch schema ${copilotParsed.success ? "" : JSON.stringify(copilotParsed.error)}`
);

const chunks = chunkEvents(new Array(250).fill(codexEvents[0]));
assert(chunks.length === 3, `chunk count ${chunks.length}`);
assert(chunks[0].length === 100 && chunks[2].length === 50, "chunk sizes");


// Claude Code Tests
const claudeFixture = [
  JSON.stringify({
    type: "assistant",
    timestamp: "2026-08-20T14:00:00.000Z",
    message: {
      model: "claude-opus-5",
      usage: {
        input_tokens: 1500,
        output_tokens: 450,
        cache_read_input_tokens: 300,
        cache_creation_input_tokens: 200,
        speed: "fast",
        output_tokens_details: { thinking_tokens: 120 },
      },
    },
  }),
].join("\n");

const claudeEvents = parseClaudeSessionJsonl(claudeFixture, { fileKey: "test/claude-session.jsonl" });
// Four token types; the input is split into the row the old parser stored
// (1500 - 300) and the remainder it never counted (300).
assert(claudeEvents.length === 5, `claude event count ${claudeEvents.length}`);
assert(claudeEvents[0].producerKeyRef === "claude-opus-5", "claude model parsed");
// Anthropic's input_tokens already excludes cache reads and writes.
assert(
  claudeEvents.filter((e) => e.label === "token:input").reduce((sum, e) => sum + e.quantity, 0) === 1500,
  "claude uncached input quantity",
);
assert(claudeEvents.find((e) => e.label === "token:cacheRead")?.quantity === 300, "claude cache read quantity");
assert(claudeEvents.find((e) => e.label === "token:cacheCreation")?.quantity === 200, "claude cache write quantity");
assert(claudeEvents.find((e) => e.label === "token:output")?.quantity === 450, "claude output quantity");

// The same session is filed under a different path on every host that can see
// it: this server's cwd-named folder, and the Mac's ssh-<id> shadow of the
// session that ran here.  The event ids have to match, or the receiver stores
// one call twice and the ledger counts the usage twice.
const claudeCrossHostFixture = [
  JSON.stringify({
    type: "assistant",
    timestamp: "2026-12-02T05:53:37.498Z",
    sessionId: "39fed919-b9a5-4ec5-b4bb-16bc76432fb4",
    message: {
      id: "msg_011ChcNzGYdFFEt6JQLXyknD",
      model: "claude-opus-5-5",
      usage: {
        input_tokens: 2,
        output_tokens: 1196,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 751447,
      },
    },
  }),
].join("\n");
const claudeServerHost = parseClaudeSessionJsonl(claudeCrossHostFixture, {
  fileKey: claudeTranscriptFileKey(
    "/home/test-user/.claude/projects/-mnt-fleet-extra-Code-Socratic-Trade/39fed919-b9a5-4ec5-b4bb-16bc76432fb4.jsonl"
  ),
});
const claudeMacHost = parseClaudeSessionJsonl(claudeCrossHostFixture, {
  fileKey: claudeTranscriptFileKey(
    "/Users/test-user/.claude/projects/ssh-39fed919-b9a5-4ec5-b4bb-16bc76432fb4/39fed919-b9a5-4ec5-b4bb-16bc76432fb4.jsonl"
  ),
});
assert(
  claudeServerHost.length === claudeMacHost.length &&
    claudeServerHost.every((event, index) => event.eventId === claudeMacHost[index].eventId),
  "the same session seen on two hosts produces the same event ids"
);
// The file key itself is host-independent: the same session file under two
// different roots is the same key.
assert(
  claudeTranscriptFileKey(
    "/home/test-user/.claude/projects/-mnt-fleet-extra-Code-Socratic-Trade/39fed919-b9a5-4ec5-b4bb-16bc76432fb4.jsonl"
  ) ===
    claudeTranscriptFileKey(
      "/Users/test-user/.claude/projects/ssh-39fed919-b9a5-4ec5-b4bb-16bc76432fb4/39fed919-b9a5-4ec5-b4bb-16bc76432fb4.jsonl"
    ),
  "the transcript file key does not carry the host's path"
);
// A resumed session is filed under a new name but keeps the transcript's own
// sessionId on its lines, so the copy carries the original's identity.
const claudeResumedCopy = parseClaudeSessionJsonl(claudeCrossHostFixture, {
  fileKey: claudeTranscriptFileKey(
    "/home/test-user/.claude/projects/-mnt-fleet-extra-Code-Socratic-Trade/resumed-3f1c9a.jsonl"
  ),
});
assert(
  claudeResumedCopy.length === claudeServerHost.length &&
    claudeResumedCopy.every((event, index) => event.eventId === claudeServerHost[index].eventId),
  "a resumed copy of a session keeps the session's own identity"
);
// A call copied into another file of the same session - a subagent transcript
// on this server, a flat shadow copy on the Mac - keeps the same id, because
// the id names the call and not the place the transcript happens to sit.
const claudeCopiedIntoAnotherFile = parseClaudeSessionJsonl(claudeCrossHostFixture, {
  fileKey: claudeTranscriptFileKey(
    "/home/test-user/.claude/projects/-mnt-fleet-extra-Code-Socratic-Trade/39fed919-b9a5-4ec5-b4bb-16bc76432fb4/subagents/agent-aa9b9aa96be01dd4f.jsonl"
  ),
});
assert(
  claudeCopiedIntoAnotherFile.length === claudeServerHost.length &&
    claudeCopiedIntoAnotherFile.every((event, index) => event.eventId === claudeServerHost[index].eventId),
  "a call copied into another file of the session keeps its event id"
);
// Two different calls of one session are different calls: the parent turn and
// the subagent's own turn must not collapse into one row.
const claudeSecondCallFixture = [
  claudeCrossHostFixture,
  JSON.stringify({
    type: "assistant",
    timestamp: "2026-12-02T05:54:01.000Z",
    sessionId: "39fed919-b9a5-4ec5-b4bb-16bc76432fb4",
    message: {
      id: "msg_011ChcNzGYdFFEt6JQLXyknE",
      model: "claude-opus-5-5",
      usage: { input_tokens: 3, output_tokens: 7, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    },
  }),
].join("\n");
const claudeTwoCalls = parseClaudeSessionJsonl(claudeSecondCallFixture, {
  fileKey: claudeTranscriptFileKey(
    "/home/test-user/.claude/projects/-mnt-fleet-extra-Code-Socratic-Trade/39fed919-b9a5-4ec5-b4bb-16bc76432fb4.jsonl"
  ),
});
const claudeTwoCallIds = new Set(claudeTwoCalls.map((event) => event.eventId));
assert(
  claudeTwoCalls.length > claudeServerHost.length && claudeTwoCallIds.size === claudeTwoCalls.length,
  "two calls in one session keep separate event ids"
);
// A transcript line with no sessionId of its own falls back to the file's own
// name, which is the same in every copy of that file.
const claudeNoSessionFixture = [
  JSON.stringify({
    type: "assistant",
    timestamp: "2026-12-02T05:53:37.498Z",
    message: {
      id: "msg_011ChcNzGYdFFEt6JQLXyknF",
      model: "claude-opus-5-5",
      usage: { input_tokens: 2, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    },
  }),
].join("\n");
const claudeNoSessionServer = parseClaudeSessionJsonl(claudeNoSessionFixture, {
  fileKey: claudeTranscriptFileKey(
    "/home/test-user/.claude/projects/-mnt-fleet-extra-Code-Socratic-Trade/d12acb3f-99af-5fe5-a096-fed5af294f23.jsonl"
  ),
});
const claudeNoSessionMac = parseClaudeSessionJsonl(claudeNoSessionFixture, {
  fileKey: claudeTranscriptFileKey(
    "/Users/test-user/.claude/projects/ssh-d12acb3f-99af-5fe5-a096-fed5af294f23/d12acb3f-99af-5fe5-a096-fed5af294f23.jsonl"
  ),
});
assert(
  claudeNoSessionServer.length > 0 &&
    claudeNoSessionServer.length === claudeNoSessionMac.length &&
    claudeNoSessionServer.every((event, index) => event.eventId === claudeNoSessionMac[index].eventId),
  "a transcript without its own sessionId still gets one event id on both hosts"
);

// Two DIFFERENT transcripts can carry the same file name: a session resumed
// into a file that kept an old name, a transcript copied into a flat folder.
// The name alone would collapse them into one key, and one of the two calls
// would be dropped as a duplicate of the other.  The transcript's own first
// line tells them apart, and that line is the same in every copy of the file.
//
// Both transcripts below carry the same usage and no session id and no message
// id of their own, so before the fix their event ids were identical and the
// second transcript's call was silently dropped.
const claudeSameNameFixture = [
  JSON.stringify({
    type: "assistant",
    timestamp: "2026-12-02T05:53:37.498Z",
    message: {
      model: "claude-opus-5-5",
      usage: { input_tokens: 2, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    },
  }),
].join("\n");
const claudeSameNameOtherFixture = [
  JSON.stringify({
    type: "assistant",
    timestamp: "2026-12-01T11:02:03.004Z",
    message: {
      model: "claude-opus-5-5",
      usage: { input_tokens: 2, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    },
  }),
].join("\n");
const claudeSameNameServer = parseClaudeSessionJsonl(claudeSameNameFixture, {
  fileKey: claudeTranscriptFileKey(
    "/home/test-user/.claude/projects/-mnt-fleet-extra-Code-Usage-Monitor/d12acb3f-99af-5fe5-a096-fed5af294f23.jsonl"
  ),
});
const claudeSameNameMac = parseClaudeSessionJsonl(claudeSameNameFixture, {
  fileKey: claudeTranscriptFileKey(
    "/Users/test-user/.claude/projects/ssh-d12acb3f-99af-5fe5-a096-fed5af294f23/d12acb3f-99af-5fe5-a096-fed5af294f23.jsonl"
  ),
});
const claudeSameNameOther = parseClaudeSessionJsonl(claudeSameNameOtherFixture, {
  fileKey: claudeTranscriptFileKey(
    "/home/test-user/.claude/projects/-mnt-fleet-extra-Code-Socratic-Trade/d12acb3f-99af-5fe5-a096-fed5af294f23.jsonl"
  ),
});
assert(
  claudeSameNameServer.length > 0 &&
    claudeSameNameServer.length === claudeSameNameMac.length &&
    claudeSameNameServer.every((event, index) => event.eventId === claudeSameNameMac[index].eventId),
  "a copy of a transcript without its own sessionId keeps the same event id"
);
assert(
  claudeSameNameOther.length > 0 &&
    claudeSameNameServer.every((event, index) => event.eventId !== claudeSameNameOther[index].eventId),
  "two different transcripts with the same file name keep separate event ids"
);

// End to end through the collector itself: the same session under two hosts'
// homes must produce the same event ids, because the collector derives the
// identity from the transcript's own ids and not from the path.
const crossHostRoot = await mkdtemp(join(tmpdir(), "um-claude-crosshost-"));
const crossHostServerHome = join(crossHostRoot, "server", ".claude");
const crossHostMacHome = join(crossHostRoot, "mac", ".claude");
const crossHostSessionName = "39fed919-b9a5-4ec5-b4bb-16bc76432fb4.jsonl";
const crossHostServerDir = join(crossHostServerHome, "projects", "-mnt-fleet-extra-Code-Socratic-Trade");
const crossHostMacDir = join(crossHostMacHome, "projects", "ssh-39fed919-b9a5-4ec5-b4bb-16bc76432fb4");
await mkdir(crossHostServerDir, { recursive: true });
await mkdir(crossHostMacDir, { recursive: true });
await writeFile(join(crossHostServerDir, crossHostSessionName), claudeCrossHostFixture);
await writeFile(join(crossHostMacDir, crossHostSessionName), claudeCrossHostFixture);
const crossHostServerEvents = await collectClaudeEvents({ claudeHome: crossHostServerHome, since: new Date(0) });
const crossHostMacEvents = await collectClaudeEvents({ claudeHome: crossHostMacHome, since: new Date(0) });
assert(
  crossHostServerEvents.length > 0 &&
    crossHostServerEvents.length === crossHostMacEvents.length &&
    crossHostServerEvents.every((event, index) => event.eventId === crossHostMacEvents[index].eventId),
  "the collector gives one session the same event id on both hosts"
);
await rm(crossHostRoot, { recursive: true, force: true });

// The server is the collector for both machines (UM-1689), so it reads its own
// tree and the copy of the Mac's tree it pulls over the tailnet.  A session
// that both trees carry is one call, so the two roots together yield one set
// of event ids and no call twice.
const twoRootsMacOnlyFixture = [
  JSON.stringify({
    type: "assistant",
    timestamp: "2026-12-02T06:10:00.000Z",
    sessionId: "5d2f4c1e-8b3a-4d90-9f21-77c0a1b2c3d4",
    message: {
      id: "msg_011ChcNzGYdFFEt6JQLXyknG",
      model: "claude-opus-5-5",
      usage: { input_tokens: 9, output_tokens: 21, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    },
  }),
].join("\n");
const claudeMacOnlyEvents = parseClaudeSessionJsonl(twoRootsMacOnlyFixture, {
  // A name, not a secret: the file key is the transcript's own file name.
  fileKey: "mac-only-session-file",
});
const twoRootsRoot = await mkdtemp(join(tmpdir(), "um-claude-two-roots-"));
const twoRootsServerHome = join(twoRootsRoot, "server", ".claude");
const twoRootsMacRoot = join(twoRootsRoot, "mac-projects");
await mkdir(join(twoRootsServerHome, "projects", "-mnt-fleet-extra-Code-Socratic-Trade"), { recursive: true });
await mkdir(join(twoRootsMacRoot, "ssh-39fed919-b9a5-4ec5-b4bb-16bc76432fb4"), { recursive: true });
await writeFile(
  join(twoRootsServerHome, "projects", "-mnt-fleet-extra-Code-Socratic-Trade", crossHostSessionName),
  claudeCrossHostFixture
);
await writeFile(
  join(twoRootsMacRoot, "ssh-39fed919-b9a5-4ec5-b4bb-16bc76432fb4", crossHostSessionName),
  claudeCrossHostFixture
);
// A session that only ever ran on the Mac: it exists in the pulled copy and
// nowhere else, so it is only counted when the extra root is really read.
const twoRootsMacOnlyDir = join(twoRootsMacRoot, "-Users-test-user-Code-Agentic-Trading");
await mkdir(twoRootsMacOnlyDir, { recursive: true });
await writeFile(
  join(twoRootsMacOnlyDir, "5d2f4c1e-8b3a-4d90-9f21-77c0a1b2c3d4.jsonl"),
  twoRootsMacOnlyFixture
);
const twoRootsEvents = await collectClaudeEvents({
  claudeHome: twoRootsServerHome,
  extraProjectRoots: [twoRootsMacRoot],
  since: new Date(0),
});
const twoRootsIds = new Set(twoRootsEvents.map((event) => event.eventId));
assert(
  twoRootsEvents.length > 0 && twoRootsIds.size === twoRootsEvents.length,
  "one call in two roots is one event, not two"
);
assert(
  twoRootsEvents.length === claudeServerHost.length + claudeMacOnlyEvents.length,
  "the two roots together carry the session's calls once, plus the Mac's own"
);
assert(
  twoRootsEvents.some((event) => event.metadata["session.id"] === "5d2f4c1e-8b3a-4d90-9f21-77c0a1b2c3d4"),
  "a session that only ran on the Mac is counted from the pulled copy"
);
await rm(twoRootsRoot, { recursive: true, force: true });

// The collector's own rows must not carry a host label: the same call posted
// by this host and by the Mac has to compare as a duplicate, not as an
// idempotency conflict, and the batch's producerInstanceId already records
// which machine sent it.
assert(
  crossHostServerEvents.every((event) => !("host.name" in (event.metadata ?? {}))),
  "the collector does not stamp a host label on a transcript row"
);

const claudeBatch = {
  schemaVersion: 2,
  producerId: CLAUDE_PRODUCER_ID,
  producerInstanceId: "test-host",
  events: claudeEvents,
};
assert(UsageTelemetryV2BatchSchema.safeParse(claudeBatch).success, "claude batch schema valid");

// DeepSeek Tests
const dsFixture = [
  JSON.stringify({
    model: "deepseek-v4-pro",
    timestamp: "2026-08-20T16:00:00.000Z",
    usage: {
      prompt_tokens: 800,
      completion_tokens: 200,
      prompt_cache_hit_tokens: 150,
    },
  }),
].join("\n");

const dsEvents = parseDeepSeekSessionJsonl(dsFixture, { sessionKey: "test/ds-session.jsonl" });
assert(dsEvents.length === 3, `deepseek event count ${dsEvents.length}`);
assert(dsEvents[0].producerKeyRef === "deepseek-v4-pro", "deepseek model parsed");
assert(dsEvents[0].provider === "deepseek", "deepseek provider");

const dshFixture = JSON.stringify({
  type: "assistant/message",
  time: 1789281924151,
  data: {
    message: {
      id: "message-1",
      source: { provider: "deepseek-official", model: "deepseek-v4-flash" },
    },
    usage: {
      inputTokens: 2667,
      outputTokens: 227,
      cacheReadTokens: 7296,
      reasoningTokens: 71,
    },
  },
});
const dshEvents = parseDeepSeekSessionJsonl(dshFixture, { sessionKey: "test/dsh.zstd" });
assert(dshEvents.length === 3, `DSH event count ${dshEvents.length}`);
assert(
  dshEvents.find((event) => event.label === "token:input")?.quantity === 2667,
  "DSH inputTokens is exclusive of cache reads",
);
assert(
  dshEvents.find((event) => event.label === "token:cacheRead")?.quantity === 7296,
  "DSH cache reads remain separate when larger than input",
);
assert(
  dshEvents.find((event) => event.label === "token:output")?.metadata.reasoningTokens === 71,
  "DSH preserves reasoning-token detail without double-counting output",
);
assert(
  dshEvents.every((event) => event.confidence === "actual"),
  "DSH marks provider-reported token counts actual",
);

const dsBatch = {
  schemaVersion: 2,
  producerId: DEEPSEEK_PRODUCER_ID,
  producerInstanceId: "test-host",
  events: dsEvents,
};
assert(UsageTelemetryV2BatchSchema.safeParse(dsBatch).success, "deepseek batch schema valid");

// DSH v3 / Clutch: provider mapping, duration, legacy shape, v1/v3 twins.
const dshV3Lines = [
  JSON.stringify({ type: "session", version: 3, id: "session-a" }),
  JSON.stringify({ type: "step/start", seq: 1, time: 1791774702972, data: { turn: 1, step: 1 } }),
  JSON.stringify({
    type: "assistant/message",
    seq: 2,
    time: 1791774709466,
    data: {
      turn: 1,
      step: 1,
      message: { id: "msg-meta", source: { kind: "model", provider: "meta", model: "muse-spark-1.3-contributor" } },
      usage: { inputTokens: 3029, outputTokens: 284, totalTokens: 24930, cacheReadTokens: 21617 },
    },
  }),
  JSON.stringify({
    type: "assistant/message",
    seq: 3,
    time: 1791774719466,
    data: {
      turn: 1,
      step: 2,
      stream: [{ type: "chunk", time: 1791774717466, chunk: { type: "block-start" } }],
      message: { id: "msg-mm", source: { provider: "minimax", model: "MiniMax-M3" } },
      usage: { inputTokens: 10, outputTokens: 20, reasoningTokens: 5 },
    },
  }),
  JSON.stringify({
    type: "assistant/message",
    seq: 4,
    time: 1791774729466,
    data: {
      turn: 1,
      step: 3,
      message: { id: "msg-ds", source: { provider: "deepseek-official", model: "deepseek-v4-flash" } },
      usage: { inputTokens: 100, outputTokens: 50, cacheReadTokens: 400 },
    },
  }),
].join("\n");
const dshV3Events = parseDeepSeekSessionJsonl(dshV3Lines, {
  sessionKey: "proj/session-a",
  harness: "clutch",
});
const metaInput = dshV3Events.find((e) => e.metadata.model === "muse-spark-1.3-contributor" && e.label === "token:input");
assert(metaInput?.provider === "muse-code", "DSH maps meta to muse-code");
assert(metaInput.metadata.billingMode === "subscription", "DSH meta is subscription");
assert(metaInput.metadata.harness === "clutch", "DSH records the harness");
assert(metaInput.metadata.durationMs === 6494, `DSH step duration ${metaInput.metadata.durationMs}`);
const mmOut = dshV3Events.find((e) => e.metadata.model === "MiniMax-M3" && e.label === "token:output");
assert(mmOut?.provider === "minimax", "DSH maps minimax");
assert(mmOut.metadata.durationMs === 2000, "DSH falls back to stream start for duration");
assert(mmOut.metadata.reasoningTokens === 5, "DSH keeps reasoning detail");
const dsNew = dshV3Events.find((e) => e.metadata.model === "deepseek-v4-flash" && e.label === "token:cacheRead");
assert(dsNew?.provider === "deepseek" && dsNew.metadata.billingMode === "payg", "DSH deepseek is payg");
assert(
  new Set(dshV3Events.map((e) => e.eventId)).size === dshV3Events.length,
  "DSH event ids are distinct per message and token type",
);
const dshV3Again = parseDeepSeekSessionJsonl(dshV3Lines, { sessionKey: "proj/session-a", harness: "clutch" });
assert(
  JSON.stringify(dshV3Again) === JSON.stringify(dshV3Events),
  "DSH events are deterministic across replays",
);
assert(
  UsageTelemetryV2BatchSchema.safeParse({
    schemaVersion: 2,
    producerId: DEEPSEEK_PRODUCER_ID,
    producerInstanceId: "test-host",
    events: dshV3Events,
  }).success,
  "DSH v3 batch schema valid",
);

// A pre-cutoff DeepSeek message keeps the exact pre-v3 shape under the file key.
const legacyLine = JSON.stringify({
  type: "assistant/message",
  time: DSH_LEGACY_EVENT_CUTOFF_MS - 1000,
  data: {
    message: { id: "msg-old", source: { provider: "deepseek-official", model: "deepseek-v4-pro" } },
    usage: { inputTokens: 5, outputTokens: 6, reasoningTokens: 2 },
  },
});
const legacyOpts = { sessionKey: "dir/session-x", legacySessionKey: "dir/session-x/session.jsonl.zstd" };
const legacyEvents = parseDeepSeekSessionJsonl(legacyLine, legacyOpts);
const preV3Events = parseDeepSeekSessionJsonl(legacyLine, { sessionKey: "dir/session-x/session.jsonl.zstd" });
assert(
  legacyEvents.length === 2 &&
    legacyEvents.every((e, i) => e.eventId === preV3Events[i].eventId) &&
    JSON.stringify(legacyEvents.map((e) => e.metadata)) ===
      JSON.stringify([
        { tokenType: "input", model: "deepseek-v4-pro" },
        { tokenType: "output", model: "deepseek-v4-pro", reasoningTokens: 2 },
      ]),
  "pre-cutoff DeepSeek messages keep the legacy event shape and ids",
);
assert(
  legacyEvents.every((e) => e.confidence === "estimated"),
  "pre-cutoff DeepSeek messages keep the stored estimated confidence",
);
const seen = new Set();
const first = parseDeepSeekSessionJsonl(legacyLine, { ...legacyOpts, seenMessageIds: seen });
const twin = parseDeepSeekSessionJsonl(legacyLine, { sessionKey: "dir/session-x", seenMessageIds: seen });
assert(first.length === 2 && twin.length === 0, "v1/v3 twin messages are emitted once");

// opencode parser.
const ocRow = (id, data) => ({ id, session_id: "ses_1", data: JSON.stringify(data) });
const ocRows = [
  ocRow("msg_1", {
    time: { created: 1792198576061, streamed: 1792198591257, completed: 1792198591279 },
    agent: "build",
    model: { id: "muse-spark-1.3-contributor", providerID: "meta", variant: "xhigh" },
    finish: "stop",
    cost: 0.000513474,
    tokens: { input: 436, output: 162, reasoning: 59, cache: { read: 218737, write: 7 } },
  }),
  ocRow("msg_2", {
    time: { created: 1792198500000, completed: 1792198510000 },
    model: { id: "MiniMax-M3", providerID: "minimax-coding-plan" },
    cost: 0,
    tokens: { input: 10, output: 20, reasoning: 30, cache: { read: 0, write: 0 } },
  }),
  ocRow("msg_streaming", {
    time: { created: 1792198500000 },
    model: { id: "MiniMax-M3", providerID: "minimax-coding-plan" },
    tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
  }),
  ocRow("msg_empty", {
    time: { created: 1, completed: 2 },
    model: { id: "x", providerID: "opencode" },
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  }),
  { id: "msg_bad", session_id: "ses_1", data: "{not json" },
];
const ocEvents = parseOpencodeMessageRows(ocRows);
assert(ocEvents.length === 6, `opencode event count ${ocEvents.length}`);
const ocOut1 = ocEvents.find((e) => e.label === "token:output" && e.metadata.model === "muse-spark-1.3-contributor");
assert(ocOut1.quantity === 221, "opencode folds reasoning into output");
assert(
  ocOut1.metadata.reasoningTokens === 59 && ocOut1.metadata.outputTokensExcludingReasoning === 162,
  "opencode keeps the reasoning split in metadata",
);
assert(ocOut1.metadata.durationMs === 15218, "opencode durationMs is completed minus created");
assert(ocOut1.metadata.reportedCostUsd === 0.000513474, "opencode keeps non-zero reported cost in metadata");
assert(ocOut1.provider === "muse-code" && ocOut1.metadata.billingMode === "subscription", "opencode meta provider");
assert(ocOut1.occurredAt === new Date(1792198591279).toISOString(), "opencode occurredAt is completion time");
assert(
  ocEvents.find((e) => e.label === "token:cacheCreation")?.quantity === 7 &&
    ocEvents.find((e) => e.label === "token:cacheRead")?.quantity === 218737 &&
    ocEvents.find((e) => e.label === "token:input")?.quantity === 436,
  "opencode input is uncached and cache rows are separate",
);
const ocMini = ocEvents.filter((e) => e.metadata.model === "MiniMax-M3");
assert(
  ocMini.length === 2 && ocMini.every((e) => e.provider === "minimax" && !("reportedCostUsd" in e.metadata)),
  "opencode minimax rows carry no cost",
);
assert(ocEvents.every((e) => e.costUsd === undefined && e.confidence === "actual"), "opencode sends no costUsd");
assert(new Set(ocEvents.map((e) => e.eventId)).size === ocEvents.length, "opencode ids distinct");
assert(
  JSON.stringify(parseOpencodeMessageRows(ocRows)) === JSON.stringify(ocEvents),
  "opencode events are deterministic across replays",
);
assert(
  UsageTelemetryV2BatchSchema.safeParse({
    schemaVersion: 2,
    producerId: OPENCODE_PRODUCER_ID,
    producerInstanceId: "test-host",
    events: ocEvents,
  }).success,
  "opencode batch schema valid",
);

// fx parser.
const fxText = [
  JSON.stringify({ schema_version: 1, kind: "pending", id: "gen_1", observed_at_ms: 1789227260258 }),
  JSON.stringify({
    schema_version: 1,
    kind: "generation",
    fact: {
      id: "gen_1",
      created_at_ms: 1789227260258,
      model: "grok/grok-4.6",
      input_tokens: 15820,
      output_tokens: 403,
      cache_read_tokens: 128,
      cache_write_tokens: 0,
      reasoning_tokens: 193,
      billable_web_search_calls: 2,
      total_cost: 0,
    },
  }),
  JSON.stringify({
    schema_version: 1,
    kind: "generation",
    fact: { id: "gen_2", created_at_ms: 1789227266992, model: "xai/grok-4.1-fast-reasoning", input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, reasoning_tokens: 0, billable_web_search_calls: 0, total_cost: 0 },
  }),
  JSON.stringify({ schema_version: 1, kind: "incident" }),
  "not json",
].join("\n");
const fxEvents = parseFxUsageJsonl(fxText);
assert(fxEvents.length === 3, `fx event count ${fxEvents.length}`);
assert(
  fxEvents.find((e) => e.label === "token:input")?.quantity === 15692,
  "fx input excludes cache reads",
);
assert(fxEvents.every((e) => e.producerKeyRef === "grok-4.6" && e.provider === "xai"), "fx strips the vendor prefix");
const fxOut = fxEvents.find((e) => e.label === "token:output");
assert(fxOut.quantity === 403 && fxOut.metadata.reasoningTokens === 193, "fx keeps reasoning inside output");
assert(fxOut.metadata.billableWebSearchCalls === 2 && fxOut.metadata.rawModel === "grok/grok-4.6", "fx diagnostic metadata");
assert(fxEvents.every((e) => e.costUsd === undefined), "fx sends no cost");
assert(
  JSON.stringify(parseFxUsageJsonl(fxText)) === JSON.stringify(fxEvents),
  "fx events are deterministic across replays",
);
assert(
  UsageTelemetryV2BatchSchema.safeParse({
    schemaVersion: 2,
    producerId: FX_PRODUCER_ID,
    producerInstanceId: "test-host",
    events: fxEvents,
  }).success,
  "fx batch schema valid",
);

// Collector entry points over real files.
const harnessRoot = await mkdtemp(join(tmpdir(), "harness-collectors-"));
try {
  await writeFile(join(harnessRoot, "usage.jsonl"), fxText);
  const fxCollected = await collectFxEvents({ fxHome: harnessRoot, since: new Date(0) });
  assert(fxCollected.length === 3, "fx collector reads usage.jsonl");
  assert(
    (await collectFxEvents({ fxHome: join(harnessRoot, "missing"), since: new Date(0) })).length === 0,
    "fx collector tolerates a missing home",
  );

  const { DatabaseSync } = await import("node:sqlite");
  const dbPath = join(harnessRoot, "opencode.db");
  const db = new DatabaseSync(dbPath);
  db.exec(
    "CREATE TABLE session_message (id text PRIMARY KEY, session_id text NOT NULL, type text NOT NULL, seq integer NOT NULL, time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL)",
  );
  const insert = db.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)");
  insert.run("msg_1", "ses_1", "assistant", 1, 1792198576061, 1792198591288, ocRows[0].data);
  insert.run("msg_2", "ses_1", "assistant", 2, 1792198500000, 1792198510000, ocRows[1].data);
  insert.run("msg_u", "ses_1", "user", 3, 1792198500000, 1792198510000, JSON.stringify({ time: { created: 1 } }));
  db.close();
  const ocCollected = await collectOpencodeEvents({ dbPath, since: new Date(0) });
  // Six token rows (msg_1 has four token types, msg_2 has two) plus the cost
  // row for msg_1, which reported a real cost, plus one context row per
  // assistant message.  The fixture database has no session_v2 / project / kv
  // tables, so there is no models.dev catalog: the context rows report the
  // used tokens and leave the limit null, and no session or lifecycle rows
  // are produced.
  assert(
    ocCollected.length === 9,
    `opencode collector reads assistant rows (${ocCollected.length})`,
  );
  assert(
    ocCollected.filter((e) => e.label.startsWith("token:")).length === 6 &&
      ocCollected.filter((e) => e.metricType === "cost").length === 1 &&
      ocCollected.filter((e) => e.metricType === "cost")[0]?.costUsd === 0.000513474,
    "opencode collector adds one cost row for the reported cost",
  );
  // The token rows are the rows Usage Monitor ALREADY stored, so their event
  // ids and their content are PINNED here.  The id is the hash of the row's
  // content, so a pinned id pins the content too: a change to either would
  // make the next replay a different row, and Usage Monitor answers HTTP 409
  // for the WHOLE batch when a replayed row differs from the stored one.
  const ocTokenRows = ocCollected.filter((e) => e.label.startsWith("token:"));
  assert(
    JSON.stringify(ocTokenRows.map((e) => [e.eventId, e.label, e.quantity])) ===
      JSON.stringify([
        ["7a6445c704997442634ed0dc547649441c240f7682a67f749359543209e17fbc", "token:input", 10],
        ["3dd2f4bd8550d8f4e113943830c1145fc25ab66157bed8a9bcabc1ae3aa6095e", "token:output", 50],
        ["a1a60b68b999a56a51c9072146262726df9553b717bd2c3a21627710aa8f1163", "token:input", 436],
        ["107e58b954d64fec328e17c77651902b7235815c40d0d9f4bcd33d20bcbb1ff3", "token:output", 221],
        ["798b30fd142c5e6180d167d8b350a09e6cf2a2431397e88da80b19aa1522b0c3", "token:cacheRead", 218737],
        ["d4998bcbd3be45c127fe5a79ba3e843d5617b09a3113760c0607729bfe5e17b5", "token:cacheCreation", 7],
      ]),
    "opencode token rows keep their exact event ids",
  );
  // The pin covers everything except the correlation keys (`session.id`,
  // `agent.launcher`), which Usage Monitor ignores when only one side of a
  // replay carries them (src/lib/telemetry-correlation.ts), so adding them to a
  // stored row cannot answer 409.  Every other byte is still pinned.
  const withoutCorrelation = (event) => {
    const { "session.id": _session, "agent.launcher": _launcher, ...metadata } = event.metadata;
    return { ...event, metadata };
  };
  assert(
    createHash("sha256").update(JSON.stringify(ocTokenRows.map(withoutCorrelation))).digest("hex") ===
      "e3c1af265367a5ca714b717422e7d5207d258c27a85be58c9045a89149ece2cf",
    "opencode token rows keep their exact content",
  );
  assert(
    ocTokenRows.every((e) => e.metadata["session.id"] === "ses_1" && !("agent.launcher" in e.metadata)),
    "opencode token rows name their session as a correlation key",
  );
  assert(
    ocCollected.every((e) => e.metadata["session.id"] === "ses_1" && !("agent.launcher" in e.metadata)),
    "opencode cost and context rows also carry session correlation",
  );
  const fleetDb = new DatabaseSync(dbPath);
  fleetDb.exec(
    "CREATE TABLE session_v2 (id text PRIMARY KEY, project_id text, parent_id text, directory text, title text, " +
      "cost real, tokens_input integer, tokens_output integer, tokens_reasoning integer, tokens_cache_read integer, " +
      "tokens_cache_write integer, summary_additions integer, summary_deletions integer, summary_files integer, " +
      "time_created integer, time_updated integer, time_compacting integer, time_archived integer)",
  );
  fleetDb.prepare("INSERT INTO session_v2 (id, directory) VALUES (?, ?)").run("ses_1", "/home/test/.botfleet/workspaces/child");
  fleetDb.close();
  const fleetCollected = await collectOpencodeEvents({ dbPath, since: new Date(0) });
  assert(
    fleetCollected.every((e) => e.metadata["session.id"] === "ses_1" && e.metadata["agent.launcher"] === "botfleet"),
    "opencode BotFleet correlation covers tokens, cost and context without dropping rows",
  );
  assert(
    ocCollected.every((event) => fleetCollected.some((fleetEvent) => fleetEvent.eventId === event.eventId)),
    "opencode launcher correlation preserves every existing event id",
  );
  const restoreDb = new DatabaseSync(dbPath);
  restoreDb.exec("DROP TABLE session_v2");
  restoreDb.close();
  assert(
    ocCollected.filter((e) => e.label.startsWith("context:")).length === 2 &&
      ocCollected
        .filter((e) => e.label.startsWith("context:"))
        .every((e) => e.metricType === "limit" && e.metadata.contextLimit === null),
    "opencode collector reports the used tokens with a null limit when no catalog exists",
  );
  const ocRecent = await collectOpencodeEvents({ dbPath, since: new Date(1792198590000) });
  assert(
    ocRecent.length === 6 && ocRecent.every((e) => e.metadata.model === "muse-spark-1.3-contributor"),
    "opencode collector honours the since watermark",
  );
  assert(
    (await collectOpencodeEvents({ dbPath: join(harnessRoot, "none.db"), since: new Date(0) })).length === 0,
    "opencode collector tolerates a missing database",
  );

  const zstdBin = process.env.ZSTD_BIN || "/opt/homebrew/bin/zstd";
  if (existsSync(zstdBin)) {
    process.env.ZSTD_BIN = zstdBin;
    const dshHome = join(harnessRoot, "dsh");
    const clutchHome = join(harnessRoot, "clutch");
    for (const [home, name, text] of [
      [dshHome, "sess-1/session.jsonl.zstd", legacyLine],
      [dshHome, "sess-1/session.v3.jsonl.zstd", legacyLine],
      [clutchHome, "sess-2/session.v3.jsonl.zstd", dshV3Lines],
    ]) {
      const dir = join(home, "sessions", name.split("/")[0]);
      mkdirSync(dir, { recursive: true });
      const plain = join(dir, "plain.jsonl");
      await writeFile(plain, text);
      execFileSync(zstdBin, ["-q", "-f", plain, "-o", join(home, "sessions", name)]);
      await rm(plain);
    }
    const dshCollected = await collectDeepSeekEvents({
      homes: [
        { home: dshHome, harness: "dsh" },
        { home: clutchHome, harness: "clutch" },
      ],
      since: new Date(0),
    });
    // 2 legacy rows (v1/v3 twins collapse) plus the Clutch archive's token rows.
    assert(dshCollected.length === 2 + dshV3Events.length, `dsh collector event count ${dshCollected.length}`);
    assert(
      dshCollected.some((e) => e.metadata.harness === "clutch") &&
        new Set(dshCollected.map((e) => e.eventId)).size === dshCollected.length,
      "dsh collector reads the Clutch store with distinct ids",
    );
    assert(
      dshCollected.filter((e) => !e.metadata.harness).length === 2,
      "dsh collector keeps the legacy shape for pre-cutoff v1 messages and drops their v3 twins",
    );
  }
} finally {
  await rm(harnessRoot, { recursive: true, force: true });
}

const quotaEvent = {
  eventId: "agy-quota:gemini-weekly:2026-08-26T00:00:00Z",
  provider: "google-antigravity",
  service: "antigravity-cli",
  label: "Gemini Models (weekly)",
  metricType: "quota",
  billingMode: "actual",
  confidence: "actual",
  limit: 100,
  credits: 93,
  occurredAt: "2026-08-26T00:00:00.000Z",
};
const fleetJobs = fleetIngestJobs({
  quotaEvents: [quotaEvent],
  sessionResults: {
    antigravity: antigravityStatusEvents,
    claude: claudeEvents,
    codex: codexEvents,
    grok: grokEvents,
    copilot: copilotEvents,
    deepseek: dsEvents,
  },
});
assert(
  fleetJobs.every((job) => job.producerId !== "fleet-usage-collector"),
  "fleet collector must not post a synthetic fleet-usage-collector producerId"
);
assert(
  fleetJobs.find((job) => job.producerId === ANTIGRAVITY_PRODUCER_ID)?.events[0] ===
    quotaEvent,
  "Antigravity quota keeps the antigravity-cli producer namespace"
);
assert(
  fleetJobs.find((job) => job.producerId === CLAUDE_PRODUCER_ID)?.events === claudeEvents,
  "Claude batch uses claude-code"
);
assert(
  fleetJobs.find((job) => job.producerId === CODEX_PRODUCER_ID)?.events === codexEvents,
  "Codex batch uses openai-codex"
);
assert(
  fleetJobs.find((job) => job.producerId === GROK_PRODUCER_ID)?.events === grokEvents,
  "Grok batch uses grok-build"
);
assert(
  fleetJobs.find((job) => job.producerId === COPILOT_PRODUCER_ID)?.events ===
    copilotEvents,
  "Copilot batch uses github-copilot"
);
assert(
  fleetJobs.find((job) => job.producerId === DEEPSEEK_PRODUCER_ID)?.events === dsEvents,
  "DeepSeek batch uses deepseek-dsh"
);
for (const job of fleetJobs) {
  assert(
    UsageTelemetryV2BatchSchema.safeParse({
      schemaVersion: 2,
      producerId: job.producerId,
      producerInstanceId: "test-host",
      events: job.events,
    }).success,
    `fleet ${job.producerId} batch schema valid`
  );
}
assert(fleetIngestJobs({ quotaEvents: [], sessionResults: {} }).length === 0, "empty jobs");

// Main-guard idiom audit.  A collector's entrypoint guard decides whether the
// CLI body runs at all, so getting it wrong fails in the worst possible shape:
// silent, exit 0, no output, and a LaunchAgent that reports success forever
// while telemetry quietly stops arriving.
//
// Two forms have bitten this repo already:
//   * `process.argv[1].endsWith("<bare-filename>.mjs")` -- fired while the TEST
//     file was running, because "test-r2-weekly-archive.mjs" ends with
//     "r2-weekly-archive.mjs"; importing the module ran a real archive against
//     the ambient environment (fixed in #1383).
//   * `import.meta.url.endsWith(process.argv[1])` -- `import.meta.url`
//     percent-encodes the path and `process.argv[1]` does not, so it is FALSE
//     for any checkout whose path contains a space, #, ? or %.  This fleet has
//     such paths.
//
// The correct idiom, used by the rest of scripts/, compares resolved URLs:
//   import.meta.url === pathToFileURL(process.argv[1]).href
const scriptsDir = fileURLToPath(new URL(".", import.meta.url));
const guardOffenders = [];
for (const entry of readdirSync(scriptsDir, { recursive: true, withFileTypes: true })) {
  if (!entry.isFile() || !entry.name.endsWith(".mjs")) continue;
  const file = join(entry.parentPath ?? entry.path ?? scriptsDir, entry.name);
  // Skip this file: the patterns below are the audit's own regex literals.
  if (file === fileURLToPath(import.meta.url)) continue;
  for (const [i, line] of readFileSync(file, "utf8").split("\n").entries()) {
    // Skip comments -- the fixes themselves quote the bad idiom to explain it.
    const code = line.trim();
    if (code.startsWith("//") || code.startsWith("*") || code.startsWith("/*")) continue;
    if (/import\.meta\.url\.endsWith\s*\(/.test(code)) {
      guardOffenders.push(`${file}:${i + 1} import.meta.url.endsWith(...)`);
    }
    if (/process\.argv\[1\]\s*\.endsWith\s*\(/.test(code)) {
      guardOffenders.push(`${file}:${i + 1} process.argv[1].endsWith(...)`);
    }
  }
}
assert(
  guardOffenders.length === 0,
  `fragile main guard(s) -- use import.meta.url === pathToFileURL(process.argv[1]).href:\n  ${guardOffenders.join("\n  ")}`
);

// UM-1469: one idempotency_conflict event must not poison the whole batch.
{
  const poisonId = "evt-poison";
  const events = Array.from({ length: 7 }, (_, i) => ({
    eventId: i === 4 ? poisonId : `evt-${i}`,
    metricType: "usage",
    label: "token:input",
  }));
  const realFetch = globalThis.fetch;
  const sent = [];
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    sent.push(body.events.length);
    if (body.events.some((e) => e.eventId === poisonId)) {
      return new Response(
        JSON.stringify({
          ok: false,
          error: { code: "idempotency_conflict", message: 'Idempotency key collision for "abc".' },
        }),
        { status: 409 }
      );
    }
    const n = body.events.length;
    return new Response(
      JSON.stringify({ ok: true, received: n, persisted: n, duplicates: 0, pruned: 0, rejected: 0 }),
      { status: 200 }
    );
  };
  const logs = [];
  try {
    const ack = await postUsageBatches({
      events,
      ingestUrl: "http://localhost/ingest",
      ingestToken: "t",
      producerId: "test",
      log: (m) => logs.push(m),
    });
    assert(ack.received === 7 && ack.persisted === 6 && ack.conflicted === 1 && ack.rejected === 0,
      `conflict isolation ack ${JSON.stringify(ack)}`);
    assert(logs.some((m) => m.includes(poisonId)), "skipped conflicting eventId is logged");
  } finally {
    globalThis.fetch = realFetch;
  }
  // A non-conflict 4xx must still fail the run, with the server message attached.
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ ok: false, error: { code: "unauthorized", message: "bad token" } }), { status: 401 });
  try {
    let message = "";
    try {
      await postUsageBatches({ events, ingestUrl: "http://localhost/ingest", ingestToken: "t", producerId: "test", log: () => {} });
    } catch (e) {
      message = e.message;
    }
    assert(message.includes("HTTP 401") && message.includes("bad token"), `4xx keeps failing loudly: ${message}`);
  } finally {
    globalThis.fetch = realFetch;
  }
}

// UM-1686: the acknowledgement has to add up, and every counter has to reach
// the collector's log line.  The receiver counts a replayed event as a
// duplicate, so a batch whose events are already stored is not a lost batch;
// but the collector used to drop the duplicate and pruned counters before it
// logged them, so the line read "received 63, persisted 0, duplicates 0,
// rejected 0", which is not a state the receiver can be in.
{
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response(
      JSON.stringify({ ok: true, received: 3, persisted: 0, duplicates: 3, pruned: 0, rejected: 0 }),
      { status: 200 }
    );
  const logs = [];
  try {
    const ack = await postUsageBatches({
      events: [
        { eventId: "dup-1", occurredAt: "2026-11-19T01:00:00.000Z" },
        { eventId: "dup-2", occurredAt: "2026-11-19T01:00:01.000Z" },
        { eventId: "dup-3", occurredAt: "2026-11-19T01:00:02.000Z" },
      ],
      ingestUrl: "http://localhost/ingest",
      ingestToken: "t",
      producerId: "test",
      log: (m) => logs.push(m),
    });
    assert(
      ack.received === 3 && ack.persisted === 0 && ack.duplicates === 3 && ack.pruned === 0,
      `the duplicate counter reaches the collector: ${JSON.stringify(ack)}`
    );
    assert(
      !logs.some((m) => m.includes("does not add up")),
      "an acknowledgement that adds up is not warned about"
    );
  } finally {
    globalThis.fetch = realFetch;
  }
  // The invariant itself:  the five counters account for every received event.
  assert(
    usageIngestAckAddsUp({ received: 3, persisted: 0, duplicates: 3, pruned: 0, rejected: 0 }),
    "a fully duplicated batch adds up"
  );
  assert(
    usageIngestAckAddsUp({ received: 4, persisted: 3, duplicates: 0, pruned: 1, rejected: 0, conflicted: 0 }),
    "a pruned batch adds up"
  );
  assert(
    usageIngestAckAddsUp({ received: 2, persisted: 1, duplicates: 0, pruned: 0, rejected: 0, conflicted: 1 }),
    "a batch with an isolated conflict adds up"
  );
  assert(
    !usageIngestAckAddsUp({ received: 63, persisted: 0, duplicates: 0, pruned: 0, rejected: 0 }),
    "the shape UM-1686 reported does not add up"
  );
}

// Ingest retries must ride through a Usage Monitor restart.  The server is
// a single container; a deploy or restart swap makes the edge proxy answer
// 502/503 with no JSON body (so no retry-after) for ~25-45 seconds, and the
// old flat 2-second retry exhausted all 8 attempts inside that window and
// failed the whole tick (2026-12-11 ~21s of fast 503s; 2026-12-22 ticks at
// 05:12Z and 22:26Z against the container's restarts).  Without a
// server-directed delay the retry now backs off exponentially; a server
// that does name a retry delay keeps being honored at that delay.
{
  const realFetch = globalThis.fetch;
  const events = [{ eventId: "restart-1", occurredAt: "2026-12-22T22:26:00.000Z" }];
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    if (calls <= 2) return new Response("Bad Gateway", { status: 502 });
    return new Response(
      JSON.stringify({ ok: true, received: 1, persisted: 1, duplicates: 0, pruned: 0, rejected: 0 }),
      { status: 200 }
    );
  };
  const logs = [];
  try {
    const ack = await postUsageBatches({
      events,
      ingestUrl: "http://localhost/ingest",
      ingestToken: "t",
      producerId: "test",
      log: (m) => logs.push(m),
    });
    assert(ack.received === 1 && ack.persisted === 1, `batch rides through the restart window: ${JSON.stringify(ack)}`);
    assert(calls === 3, `two refused attempts then success: ${calls}`);
    assert(
      logs.some((m) => m.includes("ingest HTTP 502 (attempt 1/8); retry in 2000ms")),
      `first wait is 2s: ${logs.join(" | ")}`
    );
    assert(
      logs.some((m) => m.includes("ingest HTTP 502 (attempt 2/8); retry in 4000ms")),
      `second wait backs off to 4s: ${logs.join(" | ")}`
    );
  } finally {
    globalThis.fetch = realFetch;
  }
  // A server-directed retry delay is still honored over the backoff curve.
  let directedCalls = 0;
  globalThis.fetch = async () => {
    directedCalls += 1;
    if (directedCalls === 1) {
      return new Response(
        JSON.stringify({ ok: false, error: { code: "unavailable", message: "starting", retryAfterSeconds: 1 } }),
        { status: 503 }
      );
    }
    return new Response(
      JSON.stringify({ ok: true, received: 1, persisted: 1, duplicates: 0, pruned: 0, rejected: 0 }),
      { status: 200 }
    );
  };
  const directedLogs = [];
  try {
    const ack = await postUsageBatches({
      events,
      ingestUrl: "http://localhost/ingest",
      ingestToken: "t",
      producerId: "test",
      log: (m) => directedLogs.push(m),
    });
    assert(ack.persisted === 1 && directedCalls === 2, `server-directed retry lands: ${JSON.stringify(ack)}`);
    assert(
      directedLogs.some((m) => m.includes("ingest HTTP 503 (attempt 1/8); retry in 1000ms")),
      `retry-after honored: ${directedLogs.join(" | ")}`
    );
  } finally {
    globalThis.fetch = realFetch;
  }
}

// AFC-667: the claude-code quota batch must present its ingest bearer, and a
// route 401 must surface as the collector's "Unauthorized" failure line.
{
  const realFetch = globalThis.fetch;
  let authorization = "";
  let producerId = "";
  globalThis.fetch = async (_url, init) => {
    authorization = init.headers.authorization;
    producerId = JSON.parse(init.body).producerId;
    return new Response(
      JSON.stringify({
        ok: false,
        schemaVersion: 2,
        error: { code: "unauthorized", message: "Unauthorized", retryable: false },
      }),
      { status: 401 }
    );
  };
  try {
    let message = "";
    try {
      await postUsageBatches({
        events: [{ eventId: "subq-five-hour", occurredAt: "2026-11-12T01:00:00.000Z" }],
        ingestUrl: "https://usage.example/api/ingest/usage",
        ingestToken: "scoped-ingest-token",
        producerId: "claude-code",
        log: () => {},
      });
    } catch (e) {
      message = e.message;
    }
    // scan:allow(a fixed test fixture, not a credential)
    assert(authorization === "Bearer scoped-ingest-token", `ingest bearer: ${authorization}`);
    assert(producerId === "claude-code", `producer id: ${producerId}`);
    assert(
      message === "Ingest rejected the batch (HTTP 401): Unauthorized",
      `401 line: ${message}`
    );
  } finally {
    globalThis.fetch = realFetch;
  }
}

// A failing seat must not abort the remaining seats: earlier persisted seats
// stay counted, later seats still get their first attempt, and the failure is
// surfaced in failedSeats so the caller can fail the pass loudly afterwards.
{
  const attempted = [];
  const ack = { received: 2, persisted: 2, rejected: 0, dryRun: false };
  const post = async ({ producerId }) => {
    attempted.push(producerId);
    if (producerId === "bad-seat") throw new Error("HTTP 500 boom");
    return ack;
  };
  const jobs = [
    { producerId: "seat-a", events: [{}] },
    { producerId: "bad-seat", events: [{}] },
    { producerId: "seat-c", events: [{}] },
  ];
  const result = await postFleetJobs(jobs, { ingestUrl: "http://localhost/ingest", post, log: () => {} });
  assert(
    attempted.join(",") === "seat-a,bad-seat,seat-c",
    `later seats still attempted after a failure: ${attempted.join(",")}`
  );
  assert(result.received === 4 && result.persisted === 4 && result.rejected === 0,
    `only successful seats are tallied: ${JSON.stringify(result)}`);
  assert(result.failedSeats.length === 1 &&
    result.failedSeats[0].producerId === "bad-seat" &&
    result.failedSeats[0].error.includes("HTTP 500 boom"),
    `failedSeats surfaces the failing seat: ${JSON.stringify(result.failedSeats)}`);
  const clean = await postFleetJobs(jobs.slice(0, 1), { ingestUrl: "http://localhost/ingest", post, log: () => {} });
  assert(clean.failedSeats.length === 0 && clean.received === 2, "clean pass has no failedSeats");
  // An injected post that answers without the duplicate, pruned and conflicted
  // counters must not turn the totals into NaN:  the log line would then print
  // NaN where a count belongs.
  assert(
    Number.isFinite(clean.duplicates) && clean.duplicates === 0 &&
      Number.isFinite(clean.pruned) && clean.pruned === 0 &&
      Number.isFinite(clean.conflicted) && clean.conflicted === 0,
    `a counter-less acknowledgement still counts as zero: ${JSON.stringify(clean)}`
  );
}

// UM-1491: the BotFleet-child exclusion is a code-level check, and a
// collector that starts without it has to say so in its first output line, so
// the omission is visible in the launchd and cron logs.
{
  const warnings = [];
  const warned = warnWhenBotFleetExclusionUnset({}, (message) => warnings.push(message));
  assert(warned === true, "a missing switch warns");
  assert(warnings.length === 1, `one warning per pass: ${warnings.length}`);
  assert(
    warnings[0].includes("USAGE_MONITOR_EXCLUDE_BOTFLEET_CHILDREN"),
    `the warning names the switch: ${warnings[0]}`
  );
  const quiet = [];
  const warnedWhenSet = warnWhenBotFleetExclusionUnset(
    { USAGE_MONITOR_EXCLUDE_BOTFLEET_CHILDREN: "1" },
    (message) => quiet.push(message)
  );
  assert(warnedWhenSet === false, "the switch set means no warning");
  assert(quiet.length === 0, "the switch set means silence");
  // The warning is the first line a collector prints, so a run that starts
  // without the switch says so before it does anything else.
  const collector = join(dirname(fileURLToPath(import.meta.url)), "claude-usage-collector.mjs");
  const run = spawnSync(process.execPath, [collector, "--dry-run"], {
    encoding: "utf8",
    env: { ...process.env, USAGE_MONITOR_EXCLUDE_BOTFLEET_CHILDREN: "" },
  });
  const firstLine = `${run.stdout || ""}${run.stderr || ""}`.split("\n").find((line) => line.trim().length > 0) || "";
  assert(
    firstLine.includes("USAGE_MONITOR_EXCLUDE_BOTFLEET_CHILDREN"),
    `the first line of the pass carries the warning: ${firstLine}`
  );
}

console.log("ok session-token-collectors");
