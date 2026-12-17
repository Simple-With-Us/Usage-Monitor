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

const cleanup = [];
afterEach(() => {
  while (cleanup.length) rmSync(cleanup.pop(), { recursive: true, force: true });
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
  return { dir, archive, script };
}

describe("deepseek archive decompress", () => {
  it("decompresses an archive larger than the old execFile stdout cap", () => {
    const { archive, script, dir } = fakeZstd("oversize");
    return decompress(archive, { zstdBin: script, tempDir: dir }).then((text) => {
      expect(text.length).toBeGreaterThan(128 * 1024 * 1024);
    });
  }, 120_000);

  it("surfaces a failing zstd child instead of returning partial output", () => {
    const { archive, script } = fakeZstd("fail");
    return expect(decompress(archive, { zstdBin: script })).rejects.toThrow();
  });

  it("leaves no temp file behind", async () => {
    const { archive, script, dir } = fakeZstd("small");
    const before = new Set(readdirSync(dir));
    await decompress(archive, { zstdBin: script, tempDir: dir });
    const after = readdirSync(dir).filter((name) => !before.has(name));
    expect(after).toEqual([]);
  });

  it("leaves no temp file behind when the zstd child fails", async () => {
    const { archive, script, dir } = fakeZstd("fail");
    const before = new Set(readdirSync(dir));
    await expect(decompress(archive, { zstdBin: script, tempDir: dir })).rejects.toThrow();
    const after = readdirSync(dir).filter((name) => !before.has(name));
    expect(after).toEqual([]);
  });
});
