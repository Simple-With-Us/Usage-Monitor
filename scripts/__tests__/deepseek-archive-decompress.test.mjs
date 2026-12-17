import { afterEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decompress } from "../deepseek-usage-collector.mjs";

// One real DSH session archive decompresses past the old 128 MB execFile
// cap; the collector must still read it, because a single oversize archive
// used to mark every future scan incomplete and freeze the checkpoint.
const OVERSIZE_BYTES = 129 * 1024 * 1024;
const WORK_PREFIX = "deepseek-archive-";

const cleanup = [];
const savedZstdBin = process.env.ZSTD_BIN;
afterEach(() => {
  while (cleanup.length) rmSync(cleanup.pop(), { recursive: true, force: true });
  if (savedZstdBin === undefined) delete process.env.ZSTD_BIN;
  else process.env.ZSTD_BIN = savedZstdBin;
});

function fakeZstd(behavior) {
  const dir = mkdtempSync(join(tmpdir(), "deepseek-decompress-"));
  cleanup.push(dir);
  const payload = join(dir, "payload.jsonl");
  const script = join(dir, "fake-zstd.sh");
  if (behavior === "oversize") {
    execFileSync("/bin/sh", ["-c", `node -e "process.stdout.write('x'.repeat(${OVERSIZE_BYTES}))" > '${payload}'`]);
  } else {
    writeFileSync(payload, "small payload\n");
  }
  if (behavior === "fail") {
    writeFileSync(script, "#!/bin/sh\necho simulated zstd failure >&2\nexit 1\n");
  } else {
    writeFileSync(script, `#!/bin/sh\ncat '${payload}'\n`);
  }
  chmodSync(script, 0o755);
  const archive = join(dir, "session.v3.jsonl.zstd");
  writeFileSync(archive, "anything");
  return { archive, script };
}

const workDirs = () => readdirSync(tmpdir()).filter((name) => name.startsWith(WORK_PREFIX));

describe("deepseek archive decompress", () => {
  it("decompresses an archive larger than the old execFile stdout cap", () => {
    const { archive, script } = fakeZstd("oversize");
    process.env.ZSTD_BIN = script;
    return decompress(archive).then((text) => {
      expect(text.length).toBeGreaterThan(128 * 1024 * 1024);
    });
  }, 120_000);

  it("surfaces a failing zstd child instead of returning partial output", () => {
    const { archive, script } = fakeZstd("fail");
    process.env.ZSTD_BIN = script;
    return expect(decompress(archive)).rejects.toThrow();
  });

  it("leaves no work directory behind on success or failure", async () => {
    const { archive, script } = fakeZstd("small");
    process.env.ZSTD_BIN = script;
    await decompress(archive);
    expect(workDirs()).toEqual([]);
    const dir = mkdtempSync(join(tmpdir(), "deepseek-decompress-"));
    cleanup.push(dir);
    const missing = join(dir, "missing-zstd");
    writeFileSync(missing, "#!/bin/sh\nexit 127\n");
    chmodSync(missing, 0o755);
    process.env.ZSTD_BIN = missing;
    await expect(decompress(archive)).rejects.toThrow();
    expect(workDirs()).toEqual([]);
  });
});
