#!/usr/bin/env node
// The server-side verify gate.
//
// `npm run verify` is the full gate and the authority: CI runs it on ubuntu-latest.
// Two of its steps cannot complete on the fleet server, for reasons that are the host's
// shape rather than the change under test (UM-1681):
//
//   * test:backup-concurrent-startup  hangs with no output at all;
//   * test:collector-runtime           fails its own git file-mode assertion.
//
// Neither is a Usage Monitor defect, and neither is silenced here: this runner reads the
// same `verify` chain from package.json, drops exactly those two steps by name, prints
// each skipped step with its reason, and runs everything else in the same order.  The
// chain itself never changes, so a green CI run still covers the skipped steps.
//
// Usage:
//   node scripts/verify-server.mjs                # the server-side gate
//   node scripts/verify-server.mjs --list         # print the plan and exit
//   node scripts/verify-server.mjs --only <step>  # run one step of the chain by name
//   node scripts/verify-server.mjs --with-skipped # also attempt the two skipped steps
//
// A green run here is a server-side pre-flight, never a substitute for CI.

import { readFileSync, realpathSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

/** The steps the fleet server cannot run, with the reason each one is skipped. */
export const SKIPPED = {
  "test:backup-concurrent-startup":
    "UM-1681: the step hangs on the fleet server with no output; CI on ubuntu-latest passes it.",
  "test:collector-runtime":
    "UM-1681: the step fails its own git file-mode assertion on the fleet server's filesystem; CI on ubuntu-latest passes it.",
};

export function stepName(step) {
  const run = /^npm run (\S+)$/.exec(step);
  if (run) return run[1];
  if (step === "npm test") return "test";
  if (step === "npm run build") return "build";
  return step;
}

export function stepArgv(step) {
  const run = /^npm run (\S+)$/.exec(step);
  if (run) return ["run", run[1]];
  if (step === "npm test") return ["test"];
  return [step.replace(/^npm /, "")];
}

/**
 * The package.json shape this runner depends on.  The verify chain is the
 * authority for what CI runs, so a renamed or emptied `scripts.verify` must
 * fail loudly here rather than turn the gate into a silent pass.
 */
const PackageJson = z
  .object({ scripts: z.object({ verify: z.string().min(1) }).passthrough() })
  .passthrough();

export function readChain(root = ROOT) {
  const pkg = PackageJson.parse(
    JSON.parse(readFileSync(join(root, "package.json"), "utf8")),
  );
  const steps = pkg.scripts.verify
    .split("&&")
    .map((part) => part.trim())
    .filter(Boolean);
  if (steps.length === 0) {
    throw new Error("package.json has no scripts.verify chain");
  }
  return steps;
}

/** The plan: every chain step, with the skipped ones marked and kept in order. */
export function plan(root = ROOT, { withSkipped = false } = {}) {
  return readChain(root).map((step) => {
    const name = stepName(step);
    const reason = SKIPPED[name];
    return { step, name, skipped: Boolean(reason) && !withSkipped, reason: reason ?? "" };
  });
}

export function formatPlan(entries) {
  const lines = [];
  for (const entry of entries) {
    if (entry.skipped) {
      lines.push(`SKIPPED  ${entry.step}`);
      lines.push(`         ${entry.reason}`);
    } else {
      lines.push(`RUN      ${entry.step}`);
    }
  }
  return lines.join("\n");
}

/** The header a default run prints: the plan's skipped steps, with their reasons. */
export function formatHeader(entries) {
  const skipped = entries.filter((entry) => entry.skipped);
  return [
    "Usage Monitor server-side gate.",
    skipped.length
      ? `Skipped by name, with the reason:\n${formatPlan(skipped)}`
      : "No step is skipped.",
    "CI on ubuntu-latest remains the authority for the skipped steps and for the full gate.",
    "",
  ].join("\n");
}

function runStep(entry) {
  process.stdout.write(`\n=== ${entry.step} ===\n`);
  const result = spawnSync("npm", stepArgv(entry.step), {
    cwd: ROOT,
    env: process.env,
    stdio: "inherit",
  });
  if (result.error) {
    process.stderr.write(`the step could not start: ${result.error.name}\n`);
    return 1;
  }
  return result.status === null ? 1 : result.status;
}

export function main(argv) {
  const args = argv.filter((value) => value !== "");
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write(
      [
        "verify-server: the server-side Usage Monitor gate.",
        "",
        "  --list          print the plan and exit",
        "  --only <step>   run one step of the chain by name",
        "  --with-skipped  also attempt the steps this runner skips by default",
        "",
        "CI on ubuntu-latest is the authority; a green run here is a server-side pre-flight.",
      ].join("\n") + "\n",
    );
    return 0;
  }
  let entries;
  try {
    entries = plan(ROOT, { withSkipped: args.includes("--with-skipped") });
  } catch (error) {
    process.stderr.write(`the verify chain could not be read: ${error.message}\n`);
    return 1;
  }
  if (args.includes("--list")) {
    process.stdout.write(formatPlan(entries) + "\n");
    return 0;
  }
  const onlyIndex = args.indexOf("--only");
  if (onlyIndex !== -1) {
    const wanted = args[onlyIndex + 1] ?? "";
    const entry = entries.find((item) => item.name === wanted || item.step === wanted);
    if (!entry) {
      process.stderr.write(`no step named ${wanted} in the verify chain\n`);
      return 2;
    }
    return runStep(entry);
  }
  process.stdout.write(formatHeader(entries));
  for (const entry of entries) {
    if (entry.skipped) continue;
    const status = runStep(entry);
    if (status !== 0) {
      process.stderr.write(`\n${entry.step} failed with exit ${status}\n`);
      return status;
    }
  }
  process.stdout.write("\nserver-side gate passed, with the skipped steps left to CI\n");
  return 0;
}

// Compare realpath-resolved paths: a checkout reached through a symlink would
// otherwise look "not directly invoked", and the gate would exit 0 having run
// nothing.  Fall back to the literal comparison when realpath is unavailable.
const invokedDirectly =
  Boolean(process.argv[1]) &&
  (() => {
    try {
      return (
        realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])
      );
    } catch {
      return fileURLToPath(import.meta.url) === process.argv[1];
    }
  })();
if (invokedDirectly) {
  process.exitCode = main(process.argv.slice(2));
}
