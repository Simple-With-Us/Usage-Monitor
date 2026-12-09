import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";

const expected = new Map([
  ["gemini-5h", "5h"],
  ["gemini-weekly", "weekly"],
  ["3p-5h", "5h"],
  ["3p-weekly", "weekly"],
]);

export function checkedGroupedAntigravityEnvelope(payload) {
  const groups = payload?.command?.data?.groups;
  if (payload?.status !== "SUCCESS" || payload.command?.name !== "usage" || !Array.isArray(groups)) {
    throw new Error("No successful structured Antigravity quota reading.");
  }
  const seen = new Set();
  const clean = [];
  for (const group of groups) {
    if (!["Gemini Models", "Claude and GPT models"].includes(group?.name) ||
        !Array.isArray(group.buckets) || group.buckets.length === 0) {
      throw new Error("Invalid or unexpected Antigravity quota group.");
    }
    const buckets = [];
    for (const bucket of group.buckets) {
      if (!expected.has(bucket?.id)) {
        throw new Error("Unexpected Antigravity quota bucket.");
      }
      const value = bucket.remaining_fraction;
      if (seen.has(bucket.id) || bucket.window !== expected.get(bucket.id) ||
          typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) {
        throw new Error("Invalid or duplicate grouped Antigravity quota bucket.");
      }
      const family = bucket.id.startsWith("gemini-") ? "Gemini Models" : "Claude and GPT models";
      if (group.name !== family) {
        throw new Error("Unexpected Antigravity quota family.");
      }
      if (bucket.reset_time != null &&
          (typeof bucket.reset_time !== "string" || !Number.isFinite(Date.parse(bucket.reset_time)))) {
        throw new Error("Invalid Antigravity quota reset time.");
      }
      seen.add(bucket.id);
      buckets.push({
        id: bucket.id,
        window: bucket.window,
        remaining_fraction: value,
        reset_time: bucket.reset_time ?? null,
      });
    }
    if (buckets.length > 0) clean.push({ name: group.name, buckets });
  }
  if (seen.size !== expected.size) throw new Error("Incomplete Antigravity quota reading; nothing sent.");
  return { status: "SUCCESS", command: { name: "usage", data: { groups: clean } } };
}

// This opt-in is for a single Linux service under the same user with a cached
// OAuth login.  Never try to authenticate on failure or retry within a tick.
export function readGroupedAntigravityQuota(bin) {
  if (process.platform !== "linux" || !isAbsolute(bin) || !existsSync(bin)) {
    throw new Error("Grouped Antigravity mode requires an installed absolute Linux agy path.");
  }
  const guard = mkdtempSync(join(tmpdir(), "agy-quota-"));
  try {
    for (const name of ["open", "xdg-open", "sensible-browser", "gio"]) {
      writeFileSync(join(guard, name), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    }
    const env = {};
    // Pass only the cached login context, never the ingest token or a display.
    for (const key of ["HOME", "USER", "LOGNAME", "LANG", "LC_ALL", "TZ",
      "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_RUNTIME_DIR",
      "DBUS_SESSION_BUS_ADDRESS", "SSL_CERT_FILE", "SSL_CERT_DIR"]) {
      if (process.env[key] != null) env[key] = process.env[key];
    }
    let raw;
    try {
      raw = execFileSync(bin, ["-p", "/usage", "--output-format", "json"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 15_000,
        killSignal: "SIGKILL",
        maxBuffer: 1_048_576,
        env: {
          ...env,
          BROWSER: "/usr/bin/true",
          XDG_OPEN: "/usr/bin/true",
          PATH: guard + ":" + (process.env.PATH || "/usr/bin:/bin"),
          NO_COLOR: "1",
          FORCE_COLOR: "",
        },
      });
    } catch {
      // A failed auth check can print a transient OAuth URL. Don't log it.
      throw new Error("Antigravity quota command failed; no observations sent.");
    }
    let payload;
    try { payload = JSON.parse(raw); }
    catch { throw new Error("Antigravity returned non-JSON quota output."); }
    return checkedGroupedAntigravityEnvelope(payload);
  } finally {
    rmSync(guard, { recursive: true, force: true });
  }
}
