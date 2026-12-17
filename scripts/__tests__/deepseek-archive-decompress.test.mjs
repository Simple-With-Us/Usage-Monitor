import { afterEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decompress, ZSTD_BINARIES } from "../deepseek-usage-collector.mjs";

// One real DSH session archive decompresses past the old 128 MB execFile
// cap; the collector must still read it, because a single oversize archive
// used to mark every future scan incomplete and freeze the checkpoint.
// The tests drive the real zstd installation, because the collector only
// ever spawns its fixed candidate paths.
const OVERSIZE_BYTES = 129 * 1024 * 1024;
const WORK_PREFIX = "deepseek-archive-";
const zstdBin = ZSTD_BINARIES.find((candidate) => existsSync(candidate));

const cleanup = [];
afterEach(() => {
  while (cleanup.length) rmSync(cleanup.pop(), { recursive: true, force: true });
});

function harnessDir() {
  const dir = mkdtempSync(join(tmpdir(), "deepseek-decompress-"));
  cleanup.push(dir);
  return dir;
}

function compress(inputPath, archivePath) {
  execFileSync(zstdBin, ["-q", "-f", inputPath, "-o", archivePath]);
}

const workDirs = () => readdirSync(tmpdir()).filter((name) => name.startsWith(WORK_PREFIX));

describe("deepseek archive decompress", () => {
  it("decompresses an archive larger than the old execFile stdout cap", () => {
    if (!zstdBin) throw new Error("no zstd installation found for the decompress test");
    const dir = harnessDir();
    const plain = join(dir, "plain.jsonl");
    writeFileSync(plain, "x".repeat(OVERSIZE_BYTES));
    const archive = join(dir, "session.v3.jsonl.zstd");
    compress(plain, archive);
    return decompress(archive).then((text) => {
      expect(text.length).toBe(OVERSIZE_BYTES);
    });
  }, 240_000);

  it("surfaces a failing zstd child instead of returning partial output", () => {
    if (!zstdBin) throw new Error("no zstd installation found for the decompress test");
    const dir = harnessDir();
    const archive = join(dir, "not-really-zstd.jsonl.zstd");
    writeFileSync(archive, "this is not zstd frame data\n");
    return expect(decompress(archive)).rejects.toThrow();
  });

  it("leaves no work directory behind on success or failure", async () => {
    if (!zstdBin) throw new Error("no zstd installation found for the decompress test");
    const dir = harnessDir();
    const plain = join(dir, "plain.jsonl");
    writeFileSync(plain, "small payload\n");
    const archive = join(dir, "session.jsonl.zstd");
    compress(plain, archive);
    await decompress(archive);
    expect(workDirs()).toEqual([]);
    const broken = join(dir, "not-really-zstd.jsonl.zstd");
    writeFileSync(broken, "this is not zstd frame data\n");
    await expect(decompress(broken)).rejects.toThrow();
    expect(workDirs()).toEqual([]);
  });
});
