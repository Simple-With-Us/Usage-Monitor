import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { STATUSLINE_TOKEN_ENV_NAMES } from "../antigravity-session-collector.mjs";
import { fleetIngestJobs, fleetTokenEnvNames } from "../fleet-usage-collector.mjs";

describe("fleet collector scoped tokens", () => {
  it("resolves a producer-specific token before the unscoped fallback for every job", () => {
    const event = { eventId: "e1" };
    const jobs = fleetIngestJobs({
      quotaEvents: [event],
      sessionResults: {
        antigravity: [event],
        claude: [event],
        codex: [event],
        grok: [event],
        copilot: [event],
        deepseek: [event],
      },
    });
    expect(jobs).toHaveLength(7);
    for (const job of jobs) {
      const names = fleetTokenEnvNames(job.producerId);
      expect(names.length).toBeGreaterThan(1);
      expect(names.at(-1)).toBe("USAGE_INGEST_TOKEN");
    }
    expect(fleetTokenEnvNames("openai-codex")[0]).toBe("USAGE_INGEST_CODEX");
    expect(fleetTokenEnvNames("claude-code")[0]).toBe("USAGE_INGEST_CLAUDE_CODE");
  });

  it("gives distinct producers distinct first-choice token names", () => {
    const producers = [
      "antigravity-cli",
      "antigravity-statusline",
      "claude-code",
      "openai-codex",
      "grok-build",
      "github-copilot",
      "deepseek-dsh",
    ];
    const first = producers.map((p) => fleetTokenEnvNames(p)[0]);
    expect(new Set(first).size).toBe(producers.length);
  });

  it("pins the status-line token in the checked-in plist template under the name the collector reads", () => {
    const plist = readFileSync(new URL("../com.jays.antigravity-session-collector.plist.example", import.meta.url), "utf8");
    expect(plist).toContain("<key>USAGE_INGEST_ANTIGRAVITY_STATUSLINE</key>");
    expect(plist).not.toContain("<key>USAGE_INGEST_ANTIGRAVITY</key>");
    expect(plist).not.toContain("REPLACE_WITH_SCOPED_STATUSLINE_TOKEN");
    expect(plist).toContain("<string></string>");
  });

  it("never offers the antigravity-cli token to the status-line collector", () => {
    expect(STATUSLINE_TOKEN_ENV_NAMES).toEqual(["USAGE_INGEST_ANTIGRAVITY_STATUSLINE", "USAGE_INGEST_TOKEN"]);
    expect(fleetTokenEnvNames("antigravity-statusline")).not.toContain("USAGE_INGEST_ANTIGRAVITY");
  });
});
