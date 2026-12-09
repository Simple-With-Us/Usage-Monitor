import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkedGroupedAntigravityEnvelope, readGroupedAntigravityQuota } from "./lib/antigravity-grouped-read.mjs";

const envelope = {
  status: "SUCCESS",
  response: "discard raw output",
  command: { name: "usage", data: { groups: [
    { name: "Gemini Models", buckets: [
      { id: "gemini-5h", window: "5h", remaining_fraction: 0, reset_time: "2026-12-09T04:43:47Z" },
      { id: "gemini-weekly", window: "weekly", remaining_fraction: .41 },
    ] },
    { name: "Claude and GPT models", buckets: [
      { id: "3p-5h", window: "5h", remaining_fraction: 0 },
      { id: "3p-weekly", window: "weekly", remaining_fraction: .48 },
    ] },
  ] } },
};
const clean = checkedGroupedAntigravityEnvelope(envelope);
assert.equal(clean.response, undefined);
assert.equal(clean.command.data.groups[0].buckets[0].remaining_fraction, 0);
assert.equal(clean.command.data.groups[1].buckets[0].reset_time, null);
for (const modify of [
  (x) => { x.status = "ERROR"; },
  (x) => { x.command.data.groups.pop(); },
  (x) => { x.command.data.groups.push({ name: "unexpected", buckets: [] }); },
  (x) => { x.command.data.groups[0].buckets.push({ id: "new-model-weekly", window: "weekly", remaining_fraction: .5 }); },
  (x) => { x.command.data.groups[0].buckets[0].reset_time = "not a date"; },
  (x) => { x.command.data.groups[0].buckets[0].window = "weekly"; },
  (x) => { x.command.data.groups[0].buckets.push(x.command.data.groups[0].buckets[0]); },
  (x) => { x.command.data.groups[1].buckets[0].remaining_fraction = null; },
  (x) => { x.command.data.groups[1].name = "Another plan pool"; },
]) {
  const broken = structuredClone(envelope);
  modify(broken);
  assert.throws(() => checkedGroupedAntigravityEnvelope(broken));
}

if (process.platform === "linux") {
  const dir = mkdtempSync(join(tmpdir(), "agy-test-"));
  const bin = join(dir, "agy");
  const originalToken = process.env.USAGE_INGEST_TOKEN;
  try {
    process.env.USAGE_INGEST_TOKEN = String(process.pid); // Non-secret marker only.
    const fake = [
      "#!/bin/sh", "set -e",
      'test "$*" = "-p /usage --output-format json"',
      'test -z "$USAGE_INGEST_TOKEN"',
      'test "$BROWSER" = "/usr/bin/true"',
      'test "$XDG_OPEN" = "/usr/bin/true"',
      'case "$(command -v xdg-open)" in */agy-quota-*/xdg-open) ;; *) exit 1;; esac',
      'xdg-open invalid-test-target',
      "cat <<'ENVELOPE'", JSON.stringify(envelope), "ENVELOPE", "",
    ].join("\n");
    writeFileSync(bin, fake, { mode: 0o700 });
    assert.deepEqual(readGroupedAntigravityQuota(bin), clean);
    writeFileSync(bin, "#!/bin/sh\necho do-not-report-this-value >&2\nexit 1\n", { mode: 0o700 });
    assert.throws(() => readGroupedAntigravityQuota(bin), (err) =>
      /no observations sent/.test(err.message) && !err.message.includes("do-not-report-this-value"));
  } finally {
    if (originalToken === undefined) delete process.env.USAGE_INGEST_TOKEN;
    else process.env.USAGE_INGEST_TOKEN = originalToken;
    rmSync(dir, { recursive: true, force: true });
  }
}
console.log("Antigravity grouped-read mode checks passed");
