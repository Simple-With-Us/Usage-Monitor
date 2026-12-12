import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

import { checkCustody } from "../check-collector-custody.mjs";

const SCRIPT = fileURLToPath(new URL("../check-collector-custody.mjs", import.meta.url));

function git(repo, args) {
  return execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", stdio: "pipe" }).trim();
}

/**
 * Fixture history:
 *   commit1: scripts/current.mjs = "current-v1", scripts/changing.mjs =
 *            "old-content", scripts/removed.mjs = "removed-content"
 *   commit2: changing.mjs -> "new-content", removed.mjs deleted
 * Fixture tree (installed copy) then exercises every verdict class.
 */
function fixture({ withBrokenSymlink = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), "collector-custody-"));
  const repo = join(root, "repo");
  const tree = join(root, "installed");
  const launchAgents = join(root, "LaunchAgents");
  mkdirSync(join(repo, "scripts"), { recursive: true });
  mkdirSync(join(tree, "scripts"), { recursive: true });
  mkdirSync(launchAgents, { recursive: true });

  git(repo, ["init", "--quiet", "-b", "main"]);
  git(repo, ["config", "user.name", "Custody Fixture"]);
  git(repo, ["config", "user.email", "custody-fixture@example.invalid"]);
  const write = (base, rel, text) => writeFileSync(join(base, rel), text);
  write(repo, "scripts/current.mjs", "current-v1\n");
  write(repo, "scripts/changing.mjs", "old-content\n");
  write(repo, "scripts/removed.mjs", "removed-content\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "--quiet", "-m", "one"]);
  const commit1 = git(repo, ["rev-parse", "HEAD"]);
  write(repo, "scripts/changing.mjs", "new-content\n");
  rmSync(join(repo, "scripts", "removed.mjs"));
  git(repo, ["add", "."]);
  git(repo, ["commit", "--quiet", "-m", "two"]);

  write(tree, "scripts/current.mjs", "current-v1\n");
  write(tree, "scripts/renamed-copy.mjs", "current-v1\n");
  write(tree, "scripts/changing.mjs", "new-content\n");
  write(tree, "scripts/changing.mjs.bak-1", "old-content\n");
  write(tree, "scripts/removed.mjs", "removed-content\n");
  write(tree, "scripts/extra.mjs", "untracked helper\n");
  write(tree, "scripts/orphan.txt", "nobody names me\n");
  if (withBrokenSymlink) {
    symlinkSync(join(tree, "scripts", "does-not-exist.mjs"), join(tree, "scripts", "broken.mjs"));
  }
  writeFileSync(
    join(launchAgents, "com.jays.fixture.plist"),
    [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<plist version="1.0"><dict>',
      "<key>ProgramArguments</key><array>",
      `<string>${join(tree, "scripts", "removed.mjs")}</string>`,
      `<string>${join(tree, "scripts", "extra.mjs")}</string>`,
      "</array></dict></plist>",
      "",
    ].join("\n"),
  );
  return { root, repo, tree, launchAgents, commit1 };
}

function rowsByPath(result) {
  return Object.fromEntries(result.rows.map((row) => [row.path, row]));
}

test("checkCustody assigns every verdict class deterministically", () => {
  const { root, repo, tree, launchAgents, commit1 } = fixture();
  try {
    const result = checkCustody({ tree, repo, ref: "main", launchAgentsDir: launchAgents });
    const rows = rowsByPath(result);

    assert.equal(rows["scripts/current.mjs"].verdict, "CURRENT");
    assert.equal(rows["scripts/current.mjs"].repoPath, "scripts/current.mjs");
    assert.equal(rows["scripts/changing.mjs"].verdict, "CURRENT");

    const renamed = rows["scripts/renamed-copy.mjs"];
    assert.notEqual(renamed.verdict, "CURRENT", "a byte match at a different path is not CURRENT");
    assert.equal(renamed.verdict, "STALE-BACKUP");
    assert.equal(renamed.alsoCurrentAt, "scripts/current.mjs");

    const stale = rows["scripts/changing.mjs.bak-1"];
    assert.equal(stale.verdict, "STALE-BACKUP");
    assert.equal(stale.repoPath, "scripts/changing.mjs");
    assert.equal(stale.commit, commit1, "stale backup names the newest commit carrying its blob");
    assert.deepEqual(stale.referencedBy, []);

    const referenced = rows["scripts/removed.mjs"];
    assert.equal(referenced.verdict, "REFERENCED", "a live plist reference overrides the stale verdict");
    assert.ok(referenced.referencedBy.includes("LaunchAgents/com.jays.fixture.plist"));

    const untrackedReferenced = rows["scripts/extra.mjs"];
    assert.equal(untrackedReferenced.verdict, "UNTRACKED-REFERENCED");
    assert.ok(untrackedReferenced.referencedBy.includes("LaunchAgents/com.jays.fixture.plist"));

    assert.equal(rows["scripts/orphan.txt"].verdict, "UNTRACKED-UNREFERENCED");

    const unknown = rows["scripts/broken.mjs"];
    assert.equal(unknown.verdict, "UNKNOWN");
    assert.equal(unknown.reason, "symlink");

    assert.equal(result.counts.UNKNOWN, 1);
    assert.equal(result.total, 8);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("checkCustody is reproducible: two runs over the same inputs agree exactly", () => {
  const { root, repo, tree, launchAgents } = fixture();
  try {
    const first = checkCustody({ tree, repo, ref: "main", launchAgentsDir: launchAgents });
    const second = checkCustody({ tree, repo, ref: "main", launchAgentsDir: launchAgents });
    assert.deepEqual(second, first);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("CLI exits 1 when any file is UNKNOWN and 0 when every file is determined", () => {
  const broken = fixture();
  try {
    const run = spawnSync(
      "node",
      [SCRIPT, "--tree", broken.tree, "--repo", broken.repo, "--ref", "main", "--launch-agents", broken.launchAgents],
      { encoding: "utf8" },
    );
    assert.equal(run.status, 1);
    assert.match(run.stdout, /^UNKNOWN scripts\/broken\.mjs/m);
    assert.match(run.stdout, /^STALE-BACKUP scripts\/changing\.mjs\.bak-1/m);
    assert.match(run.stdout, /^SUMMARY .* unknown=1 total=8$/m);
  } finally {
    rmSync(broken.root, { recursive: true, force: true });
  }

  const clean = fixture({ withBrokenSymlink: false });
  try {
    const run = spawnSync(
      "node",
      [SCRIPT, "--tree", clean.tree, "--repo", clean.repo, "--ref", "main", "--launch-agents", clean.launchAgents],
      { encoding: "utf8" },
    );
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /^SUMMARY .* unknown=0 total=7$/m);
  } finally {
    rmSync(clean.root, { recursive: true, force: true });
  }
});

test("a FIFO in the tree verdicts UNKNOWN instead of blocking the check", () => {
  const { root, repo, tree, launchAgents } = fixture({ withBrokenSymlink: false });
  try {
    execFileSync("mkfifo", [join(tree, "scripts", "pipe.mjs")]);
    const result = checkCustody({ tree, repo, ref: "main", launchAgentsDir: launchAgents });
    const rows = rowsByPath(result);
    assert.equal(rows["scripts/pipe.mjs"].verdict, "UNKNOWN");
    assert.equal(rows["scripts/pipe.mjs"].reason, "not a regular file");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the repo may be a git worktree checkout (.git as a file)", () => {
  const { root, repo, tree, launchAgents } = fixture({ withBrokenSymlink: false });
  try {
    const worktree = join(root, "worktree");
    git(repo, ["worktree", "add", "--detach", worktree, "main"]);
    const result = checkCustody({ tree, repo: worktree, ref: "main", launchAgentsDir: launchAgents });
    assert.equal(rowsByPath(result)["scripts/current.mjs"].verdict, "CURRENT");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("CLI exits 2 when the check itself cannot run", () => {
  const { root, repo } = fixture();
  try {
    const run = spawnSync(
      "node",
      [SCRIPT, "--tree", join(root, "no-such-tree"), "--repo", repo, "--ref", "main"],
      { encoding: "utf8" },
    );
    assert.equal(run.status, 2);
    assert.match(run.stderr, /^ERROR installed tree not found/m);

    const missingValue = spawnSync("node", [SCRIPT, "--tree"], { encoding: "utf8" });
    assert.equal(missingValue.status, 2);
    assert.match(missingValue.stderr, /^ERROR missing value for --tree/m);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
