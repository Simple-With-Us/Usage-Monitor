#!/usr/bin/env node
/**
 * Weekly Cloudflare R2 archive — a second-vendor disaster-recovery copy.
 *
 * Why this exists (owner directive, 2026-08-12)
 * ---------------------------------------------
 * Backblaze B2 is the continuous Litestream replica (1h sync). R2 was frozen to
 * a read-only historic archive during the 2026-08-05 free-tier incident, which
 * left the fleet with a single live backup vendor. This restores a second copy
 * on R2 at a cadence the free tier can absorb: ONE verified snapshot per week
 * instead of continuous LTX churn.
 *
 * Deliberately NOT a second Litestream replica:
 *   - Litestream 0.5 supports exactly one replica per database, so pointing it
 *     at R2 would mean giving up the B2 replica.
 *   - Running a second Litestream process against the same DB corrupts its
 *     shadow-WAL bookkeeping.
 *   - Litestream has no "sync once and exit" mode; every start re-LISTs and
 *     re-PUTs, which is exactly the Class A burn that caused the incident.
 * A single self-contained snapshot object is cheaper (a handful of Class A ops
 * per week against a 1,000,000/month limit) and far easier to restore from.
 *
 * Safety contract — nothing is deleted until a replacement is PROVEN good:
 *   1. Consistent snapshot via SQLite's Online Backup API (no writer downtime).
 *   2. Local PRAGMA integrity_check.
 *   3. gzip, then upload as an S3 multipart upload — every part signed with a
 *      real payload hash (a truncated part is rejected by R2 rather than
 *      silently stored) and retried on its own, so one dropped connection
 *      costs one ~64 MB part, not the whole ~1.5 GB transfer.
 *   4. Download the object back, re-hash it, decompress it, and run
 *      integrity_check on the DECOMPRESSED copy. That is a genuine weekly
 *      restore drill, not a "the PUT returned 200" check.
 *   5. Record verification, then prune only if enough verified copies are
 *      still present inside the age window. Never prune to make room for an
 *      uploaded-but-unverified generation. Failure before pruning never
 *      deletes an existing archive.
 *
 * Usage:
 *   node scripts/ops/r2-weekly-archive.mjs [--dry-run] [--keep N] [--verbose]
 */

import {
  chmodSync,
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { hostname } from "node:os";
import { createGunzip, createGzip } from "node:zlib";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { backup, DatabaseSync } from "node:sqlite";
import { z } from "zod";

import { listObjects, s3Request } from "../lib/s3-sigv4.mjs";

const DEFAULTS = {
  dbPath: "/data/prod.db",
  bucket: "usage-monitor-prod-v3",
  prefix: "weekly/",
  region: "auto",
  // Jay 2026-10-29 fleet policy: keep the newest 2 weekly generations (at most
  // ~2 weeks, ~100 MB compressed against a 10 GiB free tier), matching the privacy-policy
  // copy in src/app/privacy/page.tsx. Prune still runs only after the fresh
  // upload is verified. R2_ARCHIVE_KEEP_GENERATIONS / --keep override this.
  keepGenerations: 2,
  // Jay 2026-10-30: "the 2 weeks counts from day 1". Hard cap on top of
  // keepGenerations: after a verified upload, any archive more than 14 days
  // older than the fresh one is pruned, so a skipped/failed week or a raised
  // R2_ARCHIVE_KEEP_GENERATIONS can never keep a copy past 2 weeks.
  maxAgeDays: 14,
  statusPath: "/data/.r2-archive-status.json",
  // Pages per sqlite3_backup_step(); matches the pre-migration backup default.
  backupRatePages: 100,
  // A SIGKILLed run skips the `finally` cleanup and leaves its whole work dir
  // behind — multi-GB on the volume the app gates on for free space. The next
  // run reclaims those leftovers, but only ones old enough that no run can
  // still be using them (an overlapping invocation's dir is still being
  // written to).
  staleWorkDirMs: 24 * 60 * 60 * 1000,
};

/** The record that says which run owns a work dir. Written before the heavy
 * work starts, so a killed run can be recognised as dead rather than merely
 * old.
 */
const OWNER_FILE = "owner.json";

/**
 * The archive lock: one file on the shared work-dir volume, held by the run
 * that owns the work dir for as long as that run lives.
 *
 * Why a lock and not the pid (UM-1683): the archive runs INSIDE the app
 * container, and a container has a PRIVATE pid namespace — the host sees the
 * container's init as pid 617578 while the container itself calls it pid 1.
 * The pid a run records is therefore meaningless to the container that
 * replaces it, which is exactly the container whose startup sweep has to
 * decide whether that run's dir is abandoned.  Worse, a pid can be REUSED:
 * the replacement container's own pid 4711 may be some unrelated process,
 * which makes "the owner is gone" a guess, and the guess is wrong exactly when
 * it matters — while the old container is still running the archive, the new
 * one would delete a LIVE run's work dir out from under it.
 *
 * flock(2) has no such blind spot.  The lock lives on the shared volume, so
 * every container that mounts it sees the same lock; and the kernel drops it
 * the instant the holder dies, including the SIGKILL that a container
 * replacement sends.  "Can I take this lock?" therefore answers "is that run
 * still alive?" correctly across containers, and a pid is not needed at all.
 */
const ARCHIVE_LOCK_FILE = ".archive.lock";
// How many times a run tries to take the archive lock before it gives up.
// The lock is what makes the reclaim safe, so an unconfirmed lock fails the
// run — but a transient spawn failure should not cost a week's DR copy, so
// the lock is retried a couple of times first.
const ARCHIVE_LOCK_ATTEMPTS = 3;
const ARCHIVE_LOCK_RETRY_MS = 2_000;

/**
 * The pid namespace this process lives in, e.g. "pid:[4026532628]".
 *
 * Pids are only comparable within one namespace, so the namespace is recorded
 * with the owner and a record from another namespace is never used to judge
 * a pid here.
 */
export function readPidNamespace(readlink = readlinkSync) {
  try {
    const value = readlink("/proc/self/ns/pid");
    return typeof value === "string" && value.trim() ? value.trim() : null;
  } catch {
    return null;
  }
}

// The archive lock: one file on the shared work-dir volume, held for the
// whole life of an archive run.
//

/**
 * The kernel's start time for a pid, in clock ticks since boot, read from
 * /proc/<pid>/stat field 22.  Pids are reused, so "is this pid alive" is
 * only half the question; the start ticks say whether the pid still belongs
 * to the same process that wrote the owner record.
 */
export function parseStartTicks(statText) {
  if (typeof statText !== "string") return null;
  // The second field is the command name in parentheses and may itself
  // contain spaces and parentheses, so fields are counted from the LAST ')'.
  const close = statText.lastIndexOf(")");
  if (close < 0) return null;
  const fields = statText.slice(close + 2).trim().split(/\s+/);
  const startTime = fields[19]; // field 22 overall: field 3 is the first here
  return /^\d+$/.test(startTime ?? "") ? startTime : null;
}

/** The host's boot id, so ticks from before a reboot never compare equal. */
export function readBootId(readFile = readFileSync) {
  try {
    const value = readFile("/proc/sys/kernel/random/boot_id", "utf8").trim();
    return value || null;
  } catch {
    return null;
  }
}

/** The raw /proc/<pid>/stat text, null when the pid is gone, undefined when unknown. */
export function readProcStat(pid, readFile = readFileSync) {
  try {
    return readFile(`/proc/${pid}/stat`, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    return undefined; // no /proc at all, or permission: cannot tell
  }
}

/**
 * Whether the run that owns a work dir is still alive.
 *
 * "alive"  — the recorded pid still exists and is still the same process.
 * "dead"   — the pid is gone, or it belongs to a different process now
 *            (pid reuse), or the host rebooted since the record was written.
 * "unknown"— the platform cannot answer (no /proc); the caller then falls
 *            back to the age guard.
 *
 * A record from a DIFFERENT pid namespace never yields "dead": its pid is
 * not comparable here, so the only honest answer is "unknown".  In practice
 * the archive runs inside the app container, so a record written by a
 * PREVIOUS container always lands in another namespace — the case the
 * container-replacement reclaim depends on.  That is why the lock above is
 * the real liveness proof and this is the fallback.
 */
export function ownerStatus(
  owner,
  { readProc = readProcStat, bootId = readBootId(), pidNamespace = readPidNamespace() } = {}
) {
  if (!owner || typeof owner.pid !== "number" || owner.pid <= 0) return "unknown";
  if (owner.bootId && bootId && owner.bootId !== bootId) return "dead";
  if (owner.pidNamespace && pidNamespace && owner.pidNamespace !== pidNamespace) {
    // Another container's pid space: a pid means nothing here.
    return "unknown";
  }
  const stat = readProc(owner.pid);
  if (stat === undefined) return "unknown";
  if (stat === null) return "dead";
  if (typeof owner.startTicks === "string" && owner.startTicks) {
    const ticks = parseStartTicks(stat);
    if (!ticks) return "unknown";
    if (ticks !== owner.startTicks) return "dead"; // the pid was reused
  }
  return "alive";
}

/**
 * The owner record, validated.
 *
 * The record is read back from disk and used to decide whether a work dir
 * may be deleted, so a malformed record must never be half-trusted: a
 * record that does not match this shape exactly is treated as no record at
 * all, which sends the dir to the age guard instead of to the delete path.
 */
export function validateOwnerRecord(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const { pid, startTicks, bootId, pidNamespace, startedAt } = value;
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (startTicks !== undefined && startTicks !== null) {
    if (typeof startTicks !== "string" || !/^\d+$/.test(startTicks)) return null;
  }
  if (bootId !== undefined && bootId !== null && typeof bootId !== "string") return null;
  if (pidNamespace !== undefined && pidNamespace !== null && typeof pidNamespace !== "string") {
    return null;
  }
  if (startedAt !== undefined && startedAt !== null && typeof startedAt !== "string") return null;
  return {
    pid,
    startTicks: startTicks ?? null,
    bootId: bootId ?? null,
    pidNamespace: pidNamespace ?? null,
    startedAt: startedAt ?? null,
  };
}

/** The owner record for this process, written into its work dir. */
export function writeOwnerRecord(workDir, { now = new Date() } = {}) {
  const record = {
    pid: process.pid,
    startTicks: parseStartTicks(readProcStat(process.pid) ?? "") ?? null,
    bootId: readBootId(),
    pidNamespace: readPidNamespace(),
    startedAt: now.toISOString(),
  };
  try {
    writeFileSync(join(workDir, OWNER_FILE), `${JSON.stringify(record, null, 2)}\n`, {
      mode: 0o600,
    });
  } catch (error) {
    // Not being able to record the owner only means the leftovers of a killed
    // run wait for the age guard; it must never fail the archive.
    log(`WARNING: could not write the work-dir owner record: ${error.message}`);
  }
  return record;
}

/** The owner record in a work dir, or null when there is none or it is unreadable. */
export function readOwnerRecord(workDir) {
  try {
    const parsed = JSON.parse(readFileSync(join(workDir, OWNER_FILE), "utf8"));
    return validateOwnerRecord(parsed);
  } catch {
    return null;
  }
}

/**
 * The lock file for a work dir.
 *
 * It sits NEXT TO the work dir, not inside it: the reclaim deletes the work
 * dir when the run is gone, so a lock inside it would be deleted along with
 * the evidence.  A sibling file survives the deletion and keeps answering
 * "was there a live run?" for as long as the volume exists.
 */
export function lockPathFor(workDir) {
  return `${workDir}.lock`;
}

/**
 * The name a run uses for its work dir, and therefore for its lock file.
 *
 * The name is chosen BEFORE anything is created, because the lock has to be
 * held BEFORE the work dir becomes visible: a reclaimer that found the dir
 * before the lock was held would have no way to tell a starting run from a
 * dead one.
 */
export function newRunName() {
  return `run-${randomBytes(6).toString("hex")}`;
}

/**
 * Is `flock` usable here?  A missing binary surfaces as a spawn error, and
 * an unusable one as a usage message on stderr.
 */
function flockUnsupported(result) {
  if (result.error) return true;
  const stderr = String(result.stderr ?? "");
  return /unrecognized option|invalid option|applet not found|Usage:/.test(stderr);
}

/**
 * Probe whether the run that owns a work dir still holds its lock.
 *
 * "locked"  — a live run holds it, so the work dir must not be touched.
 * "free"    — nobody holds it, so the owning run is gone and the dir is
 *             reclaimable.
 * "unknown" — the platform cannot answer (no flock, or the file is absent),
 *             and the caller falls back to the owner record and the age
 *             guard rather than guessing.
 *
 * The exit code is read without -E, because util-linux's flock and busybox's
 * disagree about what -E means: util-linux reads it as the conflict exit
 * code, busybox does not know the option at all.  Both report a conflict as
 * exit 1, so the portable reading is "0 means the lock was free, anything
 * else means it was not".
 */
export function probeArchiveLock(workDir, { run = spawnSync } = {}) {
  const lockPath = lockPathFor(workDir);
  // A dir with NO lock file was never claimed by a lock-aware run, so its
  // absence is not evidence of death: the answer is "unknown".
  if (!existsSync(lockPath)) return "unknown";
  return probeLockFile(lockPath, { run });
}

/**
 * Ask whether a lock file is currently held.
 *
 * The answer is "free" only when the probe actually TOOK the lock, which
 * proves nobody held it.  Every other outcome is read as "locked":
 * over-estimating liveness only delays a reclaim, while under-estimating it
 * would delete a live run's work dir.
 */
export function probeLockFile(lockPath, { run = spawnSync } = {}) {
  const result = run("flock", ["-n", lockPath, "true"], {
    stdio: ["ignore", "ignore", "pipe"],
    encoding: "utf8",
  });
  if (flockUnsupported(result)) return "unknown";
  return result.status === 0 ? "free" : "locked";
}

/**
 * Take the archive lock for a run and hold it until released.
 *
 * The lock is taken by a `flock` child whose command announces itself on
 * stdout and then blocks reading the pipe this process owns.  Waiting for
 * that announcement is what makes the ordering safe: the caller creates the
 * work dir only once the lock is provably held, so a reclaimer that sees the
 * dir always knows the lock was taken, and a reclaimer that sees the lock
 * free knows the run is gone.
 *
 * When this process ends — cleanly or by SIGKILL — the kernel closes the
 * pipe, the command sees EOF and exits, and the kernel drops the flock.  So a
 * killed run leaves NO lock behind, which is what makes the lock a usable
 * liveness proof: the next container can take it and know the old run is
 * gone.  A pid cannot offer that, because the next container has a
 * different pid namespace and the recorded pid means nothing there.
 *
 * The child runs in its own process group on purpose.  `flock` passes its lock
 * fd to the command it runs, so killing the `flock` process alone would leave
 * that command holding the lock FOREVER — the work dir could then never be
 * reclaimed.  Killing the whole group takes the fd with it.
 */
export async function holdArchiveLock(lockPath, { spawnImpl = spawn, timeoutMs = 10_000 } = {}) {
  let child;
  try {
    child = spawnImpl("flock", ["-x", lockPath, "sh", "-c", "echo ready; exec cat"], {
      stdio: ["pipe", "pipe", "inherit"],
      detached: true,
    });
  } catch (error) {
    log(`WARNING: could not start flock (${error.code || error.message}); the archive runs without a lock`);
    return { lockPath, held: false, async release() {} };
  }
  // A missing flock binary surfaces as an async 'error' event, not a throw.
  child.on?.("error", (error) => {
    log(`WARNING: flock failed to start (${error.code || error.message}); the archive runs without a lock`);
  });

  // Wait until the lock is provably held: the command only announces itself
  // after flock has taken the lock.
  const ready = await new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    timer.unref?.();
    let buffered = "";
    child.stdout?.on("data", (chunk) => {
      buffered += String(chunk);
      if (buffered.includes("ready")) finish(true);
    });
    child.on("exit", () => finish(false));
    child.on("error", () => finish(false));
  });
  if (!ready) {
    log("WARNING: the archive lock could not be confirmed; the reclaim falls back to the age guard");
  }

  let released = false;
  return {
    lockPath,
    held: ready,
    async release() {
      if (released) return;
      released = true;
      // Closing the pipe is what releases the lock: the command sees EOF,
      // exits, and the kernel drops the flock it was holding.
      try {
        child.stdin?.end();
      } catch {
        /* the child is already gone */
      }
      const exited = await waitForChildExit(child, 2000);
      if (!exited) {
        // The backstop: take down the whole group, so no surviving process
        // keeps the lock held.
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          try {
            child.kill("SIGKILL");
          } catch {
            /* the child is already gone */
          }
        }
      }
      try {
        child.stdin?.destroy();
      } catch {
        /* already closed */
      }
    },
  };
}

/** Resolve true when the child has exited, false when it is still running. */
function waitForChildExit(child, timeoutMs) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise((resolve) => {
    let done = false;
    const finish = (exited) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(exited);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    timer.unref?.();
    child.once("exit", () => finish(true));
    child.once("error", () => finish(true));
  });
}

/**
 * Remove work dirs whose owning run is gone.
 *
 * The age guard alone was too slow: a run killed by an app-container
 * replacement (UM-1683) leaves an 8.5 GB snapshot behind, and because the
 * next attempt is another day away the bytes sat on the root filesystem for a
 * full day — three attempts in one day left 26 GB there.
 *
 * The answer comes from the archive LOCK first, because that is the only
 * signal that survives a container replacement: the lock lives on the shared
 * volume and the kernel releases it when the holder dies, while a pid does
 * not even mean the same thing in the next container.  The owner record is
 * the fallback for a dir whose lock cannot be probed, and the age guard is
 * the last resort.
 *
 * A run that is provably alive is never touched, however old its directory
 * is; a run that is provably gone is reclaimed at once.
 */
export function reclaimStaleWorkDirs(
  workDirBase,
  {
    now = Date.now(),
    staleWorkDirMs = DEFAULTS.staleWorkDirMs,
    status = ownerStatus,
    probeLock = probeArchiveLock,
  } = {}
) {
  mkdirSync(workDirBase, { recursive: true });
  const staleCutoff = now - staleWorkDirMs;
  const reclaimed = [];
  const entries = readdirSync(workDirBase, { withFileTypes: true });
  const dirNames = new Set();
  for (const entry of entries) {
    if (entry.isDirectory() && entry.name.startsWith("run-")) dirNames.add(entry.name);
  }
  // A lock file with no work dir beside it is an ORPHAN: a run that was
  // killed between removing its work dir and releasing its lock.  It cannot
  // simply be deleted, because a run takes the lock BEFORE it creates its
  // dir, so a lock file with no dir may belong to a run that is starting
  // right now.
  //
  // The unlink happens INSIDE the lock, not after it.  Probing with
  // `flock -n` and then unlinking would leave a window: the probe releases
  // the lock, a run blocked on `flock -x` for that path takes it, and the
  // sweep then unlinks the path under that live run.  The live run would
  // hold a lock on an unlinked inode, and the next sweep would read its work
  // dir as having no lock file at all — which is "unknown", and the age
  // guard, instead of the lock.  Unlinking while the lock is held means a
  // blocked run can only acquire the lock after the path is gone, so the
  // next sweep reads "unknown" rather than the dangerous "free".
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.startsWith("run-") || !entry.name.endsWith(".lock")) continue;
    if (dirNames.has(entry.name.slice(0, -".lock".length))) continue;
    const orphanLock = join(workDirBase, entry.name);
    const result = spawnSync("flock", ["-n", orphanLock, "sh", "-c", 'rm -f -- "$1"', "sh", orphanLock], {
      stdio: ["ignore", "ignore", "pipe"],
      encoding: "utf8",
    });
    if (flockUnsupported(result) || result.status !== 0) continue; // held by a live run
    log(`reclaiming an orphan lock file left by a killed run: ${entry.name}`);
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith("run-")) continue;
    const stalePath = join(workDirBase, entry.name);
    const owner = readOwnerRecord(stalePath);
    let mtimeMs = null;
    try {
      mtimeMs = statSync(stalePath).mtimeMs;
    } catch {
      continue; // vanished underneath us; nothing to reclaim
    }
    // The lock is the primary signal: it is shared by every container on the
    // volume, and the kernel releases it the instant the owning run dies.
    const lockState = probeLock(stalePath);
    if (lockState === "locked") continue; // a live run owns it: never touch it
    if (lockState === "free") {
      log(`reclaiming work dir of a run that is gone: ${entry.name}`);
      rmSync(stalePath, { recursive: true, force: true });
      rmSync(lockPathFor(stalePath), { force: true });
      reclaimed.push(entry.name);
      continue;
    }
    // No usable lock: fall back to the owner record, then to the age guard.
    const ownerState = owner ? status(owner) : "unknown";
    if (ownerState === "alive") continue;
    if (ownerState === "dead") {
      log(`reclaiming work dir of a run that is gone: ${entry.name}`);
      rmSync(stalePath, { recursive: true, force: true });
      rmSync(lockPathFor(stalePath), { force: true });
      reclaimed.push(entry.name);
      continue;
    }
    if (mtimeMs >= staleCutoff) continue;
    log(`reclaiming stale work dir from a previous run: ${entry.name}`);
    rmSync(stalePath, { recursive: true, force: true });
    rmSync(lockPathFor(stalePath), { force: true });
    reclaimed.push(entry.name);
  }
  return reclaimed;
}

function log(message) {
  console.log(`[r2-weekly-archive] ${message}`);
}

function parseArgs(argv) {
  const options = { dryRun: false, keep: null, verbose: false, reclaimOnly: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--dry-run") options.dryRun = true;
    else if (arg === "--verbose") options.verbose = true;
    else if (arg === "--reclaim-only") options.reclaimOnly = true;
    else if (arg === "--keep") {
      const value = Number(argv[i + 1]);
      if (!Number.isInteger(value) || value < 1) {
        throw new Error("--keep requires a positive integer");
      }
      options.keep = value;
      i += 1;
    } else throw new Error(`unknown argument: ${arg}`);
  }
  return options;
}

/**
 * R2 archive credentials are deliberately their OWN env vars, never
 * `LITESTREAM_S3_*` — those point at Backblaze B2 now, and silently signing an
 * R2 request with B2 keys produces a 401 that reads like a revoked token.
 */
export function resolveArchiveConfig(env = process.env, overrides = {}) {
  const endpoint = (env.R2_ARCHIVE_ENDPOINT || "").trim();
  const accessKeyId = (env.R2_ARCHIVE_ACCESS_KEY_ID || "").trim();
  const secretAccessKey = (env.R2_ARCHIVE_SECRET_ACCESS_KEY || "").trim();
  const missing = [];
  if (!endpoint) missing.push("R2_ARCHIVE_ENDPOINT");
  if (!accessKeyId) missing.push("R2_ARCHIVE_ACCESS_KEY_ID");
  if (!secretAccessKey) missing.push("R2_ARCHIVE_SECRET_ACCESS_KEY");

  const keepRaw = Number(env.R2_ARCHIVE_KEEP_GENERATIONS);
  const keepGenerations =
    overrides.keep ??
    (Number.isInteger(keepRaw) && keepRaw >= 1 ? keepRaw : DEFAULTS.keepGenerations);

  let prefix = (env.R2_ARCHIVE_PREFIX || DEFAULTS.prefix).trim();
  if (prefix && !prefix.endsWith("/")) prefix += "/";

  const dbPath = (env.R2_ARCHIVE_DB_PATH || DEFAULTS.dbPath).trim();
  // Work must live on the persistent data volume beside the DB, never OS
  // /tmp: a tmpfs fill (host Coolify 503 incident) is exactly what a
  // ~100 MB snapshot + verify copy invites. Env override for tests/ops.
  const workDirBase =
    (env.R2_ARCHIVE_WORK_DIR || "").trim() || join(dirname(dbPath), ".r2-archive-work");

  return {
    missing,
    creds: {
      endpoint,
      region: (env.R2_ARCHIVE_REGION || DEFAULTS.region).trim() || DEFAULTS.region,
      accessKeyId,
      secretAccessKey,
    },
    bucket: (env.R2_ARCHIVE_BUCKET || DEFAULTS.bucket).trim(),
    prefix,
    keepGenerations,
    dbPath,
    workDirBase,
    statusPath: (env.R2_ARCHIVE_STATUS_PATH || DEFAULTS.statusPath).trim(),
    // The free-tier kill switch means "stop writing to R2". A ~50 MB weekly
    // object is not what tripped it, but honouring it keeps one switch
    // authoritative; the override exists for a deliberate operator decision.
    killSwitchEngaged:
      env.R2_WRITES_DISABLED === "true" || env.LITESTREAM_EMERGENCY_DISABLE === "true",
    ignoreKillSwitch: env.R2_ARCHIVE_IGNORE_KILL_SWITCH === "true",
  };
}

/**
 * Credential bootstrap for processes that did NOT come through the container
 * entrypoint (2026-11-25).
 *
 * `scripts/start-with-infisical.sh` injects the project's secrets into the app's
 * own process tree.  A `docker exec` into the same container does not inherit
 * them: it gets only the container-config env, i.e. the Infisical bootstrap
 * identity, never `R2_ARCHIVE_*`.  The host cron therefore ran this job with no
 * archive credentials while the app itself was perfectly configured, and the
 * weekly second-vendor DR copy silently stopped (receipt: `credentials_missing`
 * written by the 2026-11-20 run).
 *
 * So when the archive credentials are absent but a bootstrap identity IS
 * present, re-run this same command through `scripts/infisical-run.mjs` — the
 * exact injector the entrypoint uses.  One re-exec only, guarded by an env flag,
 * so a genuinely missing grant still fails honestly instead of looping.
 */
export const INFISICAL_REEXEC_GUARD = "R2_ARCHIVE_INFISICAL_REEXEC";

/**
 * True when this process can reach Infisical on its own.  Mirrors
 * start-with-infisical.sh:  a scoped read-only service token is the only
 * route.  A machine identity (a client id plus a client secret) is retired
 * fleet-wide by the owner ruling of 2026-12-11, so it is not a bootstrap.
 */
export function infisicalBootstrapPresent(env = process.env) {
  const single = (env.INFISICAL_UM_READ_TOKEN || env.INFISICAL_TOKEN || "").trim();
  return Boolean(single);
}

/**
 * Whether the entrypoint should hand off to the Infisical injector before
 * classifying this run as a credential failure.  Pure and exported so the
 * decision is unit-tested rather than inferred from a morning's cron log.
 */
export function needsInfisicalReexec(env = process.env) {
  if ((env[INFISICAL_REEXEC_GUARD] || "").trim() === "1") return false;
  if ((env.R2_ARCHIVE_INFISICAL_REEXEC_DISABLE || "").trim() === "1") return false;
  if (resolveArchiveConfig(env).missing.length === 0) return false;
  return infisicalBootstrapPresent(env);
}

/**
 * The exact re-exec command, kept separate from the spawn so a test can assert
 * the argv and environment without running Infisical.
 */
export function buildInfisicalReexec({
  env = process.env,
  argv = [],
  scriptPath,
  execPath = process.execPath,
  runnerPath,
} = {}) {
  const runner =
    (env.R2_ARCHIVE_INFISICAL_RUNNER || "").trim() ||
    runnerPath ||
    join(dirname(dirname(scriptPath)), "infisical-run.mjs");
  return {
    command: execPath,
    args: [runner, "--", execPath, scriptPath, ...argv],
    env: { ...env, [INFISICAL_REEXEC_GUARD]: "1" },
    runner,
  };
}

/** `weekly/prod-2026-08-12T09-48-45Z.db.gz` — lexically sortable == chronological. */
export function archiveKeyFor(prefix, now = new Date()) {
  const stamp = now.toISOString().replace(/\.\d{3}Z$/, "Z").replace(/[:]/g, "-");
  return `${prefix}prod-${stamp}.db.gz`;
}

/**
 * Keys are only ever deleted if they match the exact shape this job writes.
 * The candidate list comes from a ListObjectsV2 response, i.e. from outside
 * this process — without an allowlist, a malformed or hostile listing could
 * steer DELETE at arbitrary objects (the frozen Litestream history included).
 */
export function isManagedArchiveKey(key, prefix) {
  if (typeof key !== "string" || !key.startsWith(prefix)) return false;
  const remainder = key.slice(prefix.length);
  return /^prod-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}Z\.db\.gz$/.test(remainder);
}

/** Epoch ms of a `prod-YYYY-MM-DDTHH-MM-SSZ.db.gz` archive key, or NaN. */
export function archiveKeyTimeMs(key) {
  const match = /prod-(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})Z\.db\.gz$/.exec(
    typeof key === "string" ? key : ""
  );
  if (!match) return Number.NaN;
  return Date.parse(`${match[1]}T${match[2]}:${match[3]}:${match[4]}Z`);
}

/** Identity stored only after a restore verification, or recovered from a
 * successful legacy receipt whose bytes metadata still matches the object. */
function canonicalArchiveKey(key, prefix) {
  if (!isManagedArchiveKey(key, prefix)) return false;
  const stamp = archiveKeyTimeMs(key);
  return Number.isFinite(stamp) && archiveKeyFor(prefix, new Date(stamp)) === key;
}

const VerifiedArchiveIdentitySchema = z.object({
  key: z.string(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  snapshotBytes: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  compressedBytes: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
});
const VerificationLedgerSchema = z.strictObject({
  version: z.literal(1),
  bucket: z.string().min(1),
  prefix: z.string(),
  records: z.array(VerifiedArchiveIdentitySchema),
});
const LegacyVerificationSchema = VerifiedArchiveIdentitySchema.extend({ ok: z.literal(true) });

export function selectVerifiedRetention(objects, freshKey, verifiedKeys, keepGenerations,
  prefix = DEFAULTS.prefix, maxAgeDays = DEFAULTS.maxAgeDays, decisionMs = Date.now()) {
  const cutoff = decisionMs - maxAgeDays * 24 * 60 * 60 * 1000;
  const archives = [...new Set(objects.map((o) => o.key))]
    .filter((key) => canonicalArchiveKey(key, prefix))
    .sort().reverse();
  // If a list missed the just-verified upload, skip deletion rather than
  // assuming the listing is complete. Never evict a newest verified copy for
  // a newer object that did not pass the restore check.
  const eligible = archives.filter((key) => {
    const stamp = archiveKeyTimeMs(key);
    return verifiedKeys.has(key) && stamp >= cutoff && stamp <= decisionMs;
  });
  if (!eligible.includes(freshKey) || eligible.length < keepGenerations) {
    return { keep: eligible, prune: [], deferred: true };
  }
  const keep = eligible.slice(0, keepGenerations);
  if (!keep.includes(freshKey)) return { keep, prune: [], deferred: true };
  const kept = new Set(keep);
  // Do not delete any object newer than this run, regardless of its status.
  return { keep, prune: archives.filter((key) => !kept.has(key) && key < freshKey), deferred: false };
}

function readVerificationLedger(path, config) {
  try {
    const value = VerificationLedgerSchema.parse(JSON.parse(readFileSync(path, "utf8")));
    if (value.bucket !== config.bucket || value.prefix !== config.prefix) throw new Error("invalid ledger scope");
    const { records } = value;
    if (records.some((x) => !canonicalArchiveKey(x.key, config.prefix)) ||
        new Set(records.map((x) => x.key)).size !== records.length) {
      throw new Error("invalid archive identities");
    }
    return records;
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw new Error("verified archive ledger is unreadable; refusing to prune", { cause: error });
  }
}

function writeVerificationLedger(path, config, records) {
  const temp = `${path}.${newRunName()}.partial`;
  try {
    writeFileSync(temp, `${JSON.stringify({ version: 1, bucket: config.bucket, prefix: config.prefix, records })}\n`,
      { mode: 0o600, flag: "wx" });
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}

async function currentObjectMatches(config, record, fetchImpl) {
  const head = await s3Request({ method: "HEAD", creds: config.creds, bucket: config.bucket,
    key: record.key, expectStatuses: [200, 404], fetchImpl });
  if (head.status !== 200 || head.headers.get("x-amz-meta-sha256") !== record.sha256 ||
      head.headers.get("x-amz-meta-source-bytes") !== String(record.snapshotBytes) ||
      head.headers.get("content-length") !== String(record.compressedBytes)) return false;
  // User metadata and byte count can survive a replacement. Re-read the
  // body and match the digest of the exact bytes that passed the restore.
  const object = await s3Request({ method: "GET", creds: config.creds, bucket: config.bucket,
    key: record.key, expectStatuses: [200, 404], fetchImpl });
  if (object.status !== 200 || !object.body) return false;
  const hash = createHash("sha256");
  let bytes = 0;
  for await (const chunk of Readable.fromWeb(object.body)) {
    bytes += chunk.length;
    if (bytes > record.compressedBytes) return false;
    hash.update(chunk);
  }
  return bytes === record.compressedBytes && hash.digest("hex") === record.sha256;
}

function preserveLegacyCandidate(config) {
  const path = config.statusPath + ".migration-v1.json";
  if (existsSync(path) || existsSync(config.statusPath + ".verified-v1.json")) return;
  // Copy one validated success receipt while holding the stable publish lock,
  // before an archive failure can replace the health receipt. This file records
  // a candidate, NOT current object proof. No object read or write happens here.
  let legacy;
  try { legacy = LegacyVerificationSchema.safeParse(JSON.parse(readStatusFile(config.statusPath) ?? "null")); }
  catch { return; }
  if (!legacy.success) return;
  const record = VerifiedArchiveIdentitySchema.parse(legacy.data);
  if (canonicalArchiveKey(record.key, config.prefix)) writeVerificationLedger(path, config, [record]);
}

async function planVerifiedRetention(config, fresh, fetchImpl, now) {
  const path = config.statusPath + ".verified-v1.json";
  const old = readVerificationLedger(path, config);
  // The one-time migration candidate is no longer needed after the first
  // durable ledger write. Before then it must pass the same body proof as an
  // existing ledger record, including after a transient fetch or process failure.
  if (!existsSync(path)) old.push(...readVerificationLedger(config.statusPath + ".migration-v1.json", config));
  const existing = await listObjects({ creds: config.creds, bucket: config.bucket, prefix: config.prefix, fetchImpl });
  const existingKeys = new Set(existing.map((o) => o.key));
  const proven = [];
  const maxAgeMs = DEFAULTS.maxAgeDays * 24 * 60 * 60 * 1000;
  for (const record of old.sort((a, b) => b.key.localeCompare(a.key))) {
    const cutoff = now().getTime() - maxAgeMs;
    if (proven.filter((v) => archiveKeyTimeMs(v.key) >= cutoff).length >= config.keepGenerations - 1) break;
    if (record.key < fresh.key && existingKeys.has(record.key) && archiveKeyTimeMs(record.key) >= cutoff &&
        await currentObjectMatches(config, record, fetchImpl)) proven.push(record);
  }
  proven.push(fresh);
  // Persist the successful proof before attempting any delete. A crash,
  // concurrent failed run, or later status-file error cannot erase proof.
  writeVerificationLedger(path, config, proven);
  return selectVerifiedRetention(existing, fresh.key, new Set(proven.map((v) => v.key)),
    config.keepGenerations, config.prefix, DEFAULTS.maxAgeDays, now().getTime());
}

function assertIntegrity(path) {
  const database = new DatabaseSync(path, { readOnly: true, timeout: 30_000 });
  try {
    const rows = database.prepare("PRAGMA integrity_check").all();
    const value = Object.values(rows[0] ?? {})[0];
    if (rows.length !== 1 || value !== "ok") {
      throw new Error(`PRAGMA integrity_check returned ${JSON.stringify(rows).slice(0, 200)}`);
    }
  } finally {
    database.close();
  }
}

async function snapshotDatabase(dbPath, destination, ratePages) {
  const source = new DatabaseSync(dbPath, { readOnly: true, timeout: 30_000 });
  try {
    await backup(source, destination, { rate: ratePages });
  } finally {
    source.close();
  }
  chmodSync(destination, 0o600);
}

async function gzipFile(source, destination) {
  await pipeline(createReadStream(source), createGzip({ level: 9 }), createWriteStream(destination));
}

/** The receipt as it stands on disk, or null when there is none. */
function readStatusFile(statusPath) {
  try {
    return readFileSync(statusPath, "utf8");
  } catch {
    return null;
  }
}

function writeStatus(statusPath, payload) {
  try {
    const partial = `${statusPath}.partial`;
    writeFileSync(partial, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o644 });
    renameSync(partial, statusPath);
  } catch (error) {
    // Observability must never fail the archive itself.
    log(`WARNING: could not write status file: ${error.message}`);
  }
}

/**
 * Multipart upload. The single-PUT upload this replaces died mid-transfer
 * twice on 2026-11-07 with `S3 PUT transport failed (UND_ERR_SOCKET)` after
 * several minutes: one dropped connection voided a ~1.5 GB transfer that had
 * to restart from byte zero. Parts bound the blast radius — each is signed
 * with its own payload hash and retried up to 3 times, and only an
 * unrecoverable part aborts the upload (AbortMultipartUpload, so no orphan
 * parts linger against the bucket's storage). The completed object is
 * indistinguishable from a single-PUT one: the metadata rides on
 * CreateMultipartUpload, and the download-back verification in runArchive
 * still proves the stored bytes match the local hash before anything prunes.
 */
const MULTIPART_PART_BYTES = 64 * 1024 * 1024;
const MULTIPART_MAX_PART_ATTEMPTS = 3;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function xmlEscape(value) {
  return String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Streaming SHA-256 + byte count of a file, without loading it into memory. */
async function hashFile(path) {
  const hash = createHash("sha256");
  let bytes = 0;
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk);
    bytes += chunk.length;
  }
  return { bytes, sha256: hash.digest("hex") };
}

/** Read exactly `length` bytes starting at `start` — one part's worth. */
async function readFileRange(path, start, length) {
  if (length === 0) return Buffer.alloc(0);
  const chunks = [];
  let total = 0;
  for await (const chunk of createReadStream(path, { start, end: start + length - 1 })) {
    chunks.push(chunk);
    total += chunk.length;
  }
  if (total !== length) {
    throw new Error(`short read on ${path}: wanted ${length} bytes at offset ${start}, got ${total}`);
  }
  return Buffer.concat(chunks, total);
}

/**
 * Every failure of the multipart sequence must classify as `upload_failed`.
 * Part failures already do — the signer reports them as `S3 PUT ...`, which
 * `classifyFailure` maps. Create/complete failures arrive as `S3 POST ...`;
 * re-prefix those so the status file keeps the reason vocabulary the
 * single-PUT upload produced.
 */
function asUploadError(error, phase) {
  if (typeof error?.message === "string" && error.message.startsWith("S3 PUT")) return error;
  return new Error(`S3 PUT multipart ${phase} failed: ${error?.message ?? String(error)}`);
}

async function uploadPartWithRetry({ creds, bucket, key, uploadId, partNumber, body, fetchImpl }) {
  let lastError;
  for (let attempt = 1; attempt <= MULTIPART_MAX_PART_ATTEMPTS; attempt += 1) {
    try {
      const response = await s3Request({
        method: "PUT",
        creds,
        bucket,
        key,
        query: { partNumber: String(partNumber), uploadId },
        body,
        fetchImpl,
      });
      const etag = response.headers?.get?.("etag");
      if (!etag) throw new Error(`S3 PUT part ${partNumber} response carried no ETag`);
      return etag;
    } catch (error) {
      lastError = error;
      if (attempt < MULTIPART_MAX_PART_ATTEMPTS) {
        log(`part ${partNumber} attempt ${attempt} failed (${error.message}); retrying`);
        await sleep(500 * attempt);
      }
    }
  }
  throw lastError;
}

async function abortMultipartUpload({ creds, bucket, key, uploadId, fetchImpl }) {
  try {
    await s3Request({
      method: "DELETE",
      creds,
      bucket,
      key,
      query: { uploadId },
      expectStatuses: [200, 204, 404],
      fetchImpl,
    });
  } catch (error) {
    // Best effort: a stranded upload costs a little storage until the bucket
    // lifecycle reaps it, but masking the real upload failure would cost the
    // diagnosis, so the original error is the one that propagates.
    log(`WARNING: could not abort multipart upload ${uploadId}: ${error.message}`);
  }
}

export async function uploadMultipart({
  creds,
  bucket,
  key,
  filePath,
  fileBytes,
  headers = {},
  fetchImpl,
  partBytes = MULTIPART_PART_BYTES,
}) {
  // Fail fast on nonsense geometry: partBytes 0 makes partCount Infinity and
  // the part loop below would issue empty PUTs forever instead of failing.
  if (!Number.isSafeInteger(fileBytes) || fileBytes < 0) {
    throw new Error(`uploadMultipart fileBytes must be a non-negative integer, got ${fileBytes}`);
  }
  if (!Number.isSafeInteger(partBytes) || partBytes <= 0) {
    throw new Error(`uploadMultipart partBytes must be a positive integer, got ${partBytes}`);
  }
  let uploadId;
  try {
    const createResponse = await s3Request({
      method: "POST",
      creds,
      bucket,
      key,
      query: { uploads: "" },
      headers,
      fetchImpl,
    });
    const createXml = await createResponse.text();
    uploadId = /<UploadId>([\s\S]*?)<\/UploadId>/.exec(createXml)?.[1];
    if (!uploadId) throw new Error("CreateMultipartUpload response carried no UploadId");
  } catch (error) {
    throw asUploadError(error, "create");
  }

  try {
    const partCount = Math.max(1, Math.ceil(fileBytes / partBytes));
    log(`multipart upload ${uploadId}: ${partCount} part(s) of up to ${partBytes} bytes`);
    const parts = [];
    for (let partNumber = 1; partNumber <= partCount; partNumber += 1) {
      const start = (partNumber - 1) * partBytes;
      const body = await readFileRange(filePath, start, Math.min(partBytes, fileBytes - start));
      const etag = await uploadPartWithRetry({
        creds,
        bucket,
        key,
        uploadId,
        partNumber,
        body,
        fetchImpl,
      });
      parts.push({ partNumber, etag });
    }
    const completeBody =
      `<?xml version="1.0" encoding="UTF-8"?>\n<CompleteMultipartUpload>` +
      parts
        .map(
          (part) =>
            `<Part><PartNumber>${part.partNumber}</PartNumber><ETag>${xmlEscape(part.etag)}</ETag></Part>`
        )
        .join("") +
      `</CompleteMultipartUpload>`;
    const completeResponse = await s3Request({
      method: "POST",
      creds,
      bucket,
      key,
      query: { uploadId },
      body: completeBody,
      headers: { "content-type": "application/xml" },
      fetchImpl,
    });
    const completeXml = await completeResponse.text();
    // S3 answers a failed completion with HTTP 200 and an <Error> body, and
    // R2 inherits the quirk. Without this check a failed completion reads as
    // success and the verification GET 404s with a misleading reason.
    if (completeXml.includes("<Error>")) {
      const code = /<Code>([\s\S]*?)<\/Code>/.exec(completeXml)?.[1] ?? "unknown";
      throw new Error(`CompleteMultipartUpload returned an error body (code ${code})`);
    }
    return { uploadId, partCount };
  } catch (error) {
    await abortMultipartUpload({ creds, bucket, key, uploadId, fetchImpl });
    throw asUploadError(error, "upload");
  }
}

export async function runArchive({ env = process.env, argv = [], fetchImpl, now = () => new Date() } = {}) {
  const options = parseArgs(argv);
  const config = resolveArchiveConfig(env, { keep: options.keep });
  // Reclaim work dirs abandoned by a killed run first, before anything can
  // throw.  A SIGKILLed run leaves a multi-GB snapshot behind (UM-1682,
  // UM-1683), and a week that cannot archive is exactly the week in which
  // nothing else will clean it up.
  reclaimStaleWorkDirs(config.workDirBase);

  // Both production runners share /data. Keep a stable lock inode for the
  // whole archive to serialize verification/ledger/prune across them. Unlike
  // the per-run lock, this file must NEVER be unlinked, even on failure.
  mkdirSync(config.workDirBase, { recursive: true, mode: 0o700 });
  const shared = await holdArchiveLock(`${config.statusPath}.publish.lock`);
  if (!shared.held) {
    await shared.release();
    const error = new Error("could not take the archive lock for the shared publish volume");
    error.code = "R2_SHARED_PUBLISH_LOCK_UNAVAILABLE";
    throw error;
  }
  try {
    if (!options.dryRun) preserveLegacyCandidate(config);
    return await archiveWithReceipt(config, options, fetchImpl, now);
  } finally {
    await shared.release();
  }
}

async function archiveWithReceipt(config, options, fetchImpl, now) {
  try {
    if (config.missing.length > 0) {
      throw new Error(
        `missing R2 archive credentials: ${config.missing.join(", ")}. ` +
          `These are separate from LITESTREAM_S3_* (which point at Backblaze B2). ` +
          `Mint an R2 API token (Cloudflare dashboard -> R2 -> Manage API Tokens) and store it in Infisical.`
      );
    }
    if (config.killSwitchEngaged && !config.ignoreKillSwitch) {
      throw new Error(
        "R2 free-tier kill switch is engaged (R2_WRITES_DISABLED / LITESTREAM_EMERGENCY_DISABLE). " +
          "Clear it, or set R2_ARCHIVE_IGNORE_KILL_SWITCH=true to archive anyway."
      );
    }
    if (!existsSync(config.dbPath)) {
      throw new Error(`database not found at ${config.dbPath}`);
    }
    return await runArchiveLocked(config, options, fetchImpl, now);
  } catch (error) {
    if (!options.dryRun) {
      writeStatus(config.statusPath, { ok: false, reason: classifyFailure(error), checkedAt: now().toISOString() });
    }
    throw error;
  }
}

async function runArchiveLocked(config, options, fetchImpl, now) {
  const startedAt = now();
  // Take the archive lock BEFORE the work dir exists, and only then create
  // the dir.  That ordering is what makes the reclaim safe: a reclaimer that
  // sees a work dir always knows its lock was already taken, so "the lock is
  // free" can only mean "the run is gone", never "the run has not started
  // yet".  The lock lives on the shared volume and the kernel drops it the
  // instant the run dies, so this holds across containers.
  const workDir = join(config.workDirBase, newRunName());
  const lockPath = lockPathFor(workDir);
  let lock = await holdArchiveLock(lockPath);
  // A lock that could not be confirmed is retried a couple of times before the
  // run gives up: a transient spawn failure should not cost a week's DR copy.
  for (let attempt = 1; attempt < ARCHIVE_LOCK_ATTEMPTS && !lock.held; attempt += 1) {
    log(
      `WARNING: the archive lock was not confirmed (attempt ${attempt} of ${ARCHIVE_LOCK_ATTEMPTS}); retrying`
    );
    await lock.release();
    rmSync(lockPath, { force: true });
    await sleep(ARCHIVE_LOCK_RETRY_MS);
    lock = await holdArchiveLock(lockPath);
  }
  // Fail closed: an unconfirmed lock would leave this run's snapshot
  // unprotected, and another container's sweep would delete it as "free".
  lock = await requireArchiveLock(lock);
  mkdirSync(workDir, { recursive: true });
  // Record the owner before the heavy work starts, so a run that is killed
  // mid-snapshot is recognised as dead by the next sweep (UM-1683).
  writeOwnerRecord(workDir);
  const snapshotPath = join(workDir, "snapshot.db");
  const compressedPath = join(workDir, "snapshot.db.gz");
  const restoredPath = join(workDir, "verify.db");

  try {
    log(`snapshotting ${config.dbPath}`);
    await snapshotDatabase(config.dbPath, snapshotPath, DEFAULTS.backupRatePages);
    assertIntegrity(snapshotPath);
    const snapshotBytes = statSync(snapshotPath).size;
    log(`snapshot verified (${snapshotBytes} bytes)`);

    await gzipFile(snapshotPath, compressedPath);
    // The snapshot is spent the moment it is gzipped — only `snapshotBytes` is
    // read after this. Drop it rather than carry a second full-size copy
    // through the rest of the run on a volume with a free-space floor.
    rmSync(snapshotPath, { force: true });
    // Hash the gzip in one streaming pass, then read upload parts back from
    // the same file. The old design read the whole gzip into memory so the
    // advertised hash provably described the uploaded bytes; that guarantee
    // now comes from where the file lives (this run's private work dir —
    // nothing else can write to it) plus the download-back verification
    // below, which still refuses to prune anything unless the stored object
    // re-hashes to exactly this value. What changes is only the memory: the
    // gzip is ~1.5 GB and no longer has to fit in a Buffer to be uploaded.
    const { bytes: compressedBytes, sha256: localHash } = await hashFile(compressedPath);
    log(`compressed to ${compressedBytes} bytes (sha256 ${localHash.slice(0, 12)}...)`);

    const key = archiveKeyFor(config.prefix, startedAt);

    if (options.dryRun) {
      log(`DRY RUN — would upload ${key} to ${config.bucket} and keep ${config.keepGenerations} generations`);
      return { dryRun: true, key, compressedBytes, snapshotBytes, sha256: localHash, pruned: [] };
    }

    log(`uploading ${key}`);
    await uploadMultipart({
      creds: config.creds,
      bucket: config.bucket,
      key,
      filePath: compressedPath,
      fileBytes: compressedBytes,
      headers: {
        "content-type": "application/gzip",
        // Survives independently of this script so a human can verify by hand.
        "x-amz-meta-sha256": localHash,
        "x-amz-meta-source-bytes": String(snapshotBytes),
        "x-amz-meta-created-at": startedAt.toISOString(),
      },
      fetchImpl,
    });
    // The upload is complete; the on-disk gzip is redundant from here, and
    // the verification download below needs the room more.
    rmSync(compressedPath, { force: true });

    // ---- Verification: prove the remote object restores, not just that it exists.
    log("verifying uploaded object (download, re-hash, decompress, integrity_check)");
    const response = await s3Request({
      method: "GET",
      creds: config.creds,
      bucket: config.bucket,
      key,
      fetchImpl,
    });
    // Stream the download in two passes, never holding it in memory: pass 1
    // hashes the compressed bytes into a temp .gz, pass 2 gunzips that file
    // to the verify database. The decompressed database is now ~3 GB, past
    // Node's 2 GiB Buffer cap, so the old arrayBuffer()/gunzipSync pair threw
    // on every run and prune (below) never executed. Both copies land only in
    // this run's temp work dir, and prune is still gated on hash + size +
    // integrity all passing.
    if (!response.body) throw new Error("S3 GET returned no body — keeping all existing archives");
    const remoteHash = createHash("sha256");
    const hashTap = new Transform({
      transform(chunk, _encoding, callback) {
        remoteHash.update(chunk);
        callback(null, chunk);
      },
    });
    const downloadedPath = join(workDir, "verify.db.gz");
    await pipeline(Readable.fromWeb(response.body), hashTap, createWriteStream(downloadedPath, { mode: 0o600 }));
    const remoteDigest = remoteHash.digest("hex");
    if (remoteDigest !== localHash) {
      throw new Error(
        `uploaded object hash mismatch: local ${localHash} vs remote ${remoteDigest} — keeping all existing archives`
      );
    }
    let restoredBytes = 0;
    const countTap = new Transform({
      transform(chunk, _encoding, callback) {
        restoredBytes += chunk.length;
        callback(null, chunk);
      },
    });
    await pipeline(createReadStream(downloadedPath), createGunzip(), countTap, createWriteStream(restoredPath, { mode: 0o600 }));
    // The compressed copy is spent once gunzipped — free it before the
    // multi-GB restore lands next to it.
    rmSync(downloadedPath, { force: true });
    if (restoredBytes !== snapshotBytes) {
      throw new Error(
        `restored size mismatch: ${restoredBytes} vs ${snapshotBytes} — keeping all existing archives`
      );
    }
    assertIntegrity(restoredPath);
    log("verification passed — the archive restores to a byte-identical, integrity-checked database");

    // ---- Only now is deleting anything safe.
    const retention = await planVerifiedRetention(config,
      { key, snapshotBytes, compressedBytes, sha256: localHash }, fetchImpl, now);
    const pruneTargets = retention.prune;
    // A first verified copy is a new proof, not a healthy retention set. A
    // missed R2 listing or an expired/unverified backup must not read healthy.
    if (retention.deferred) log("retention deferred: insufficient verified in-window archives; nothing pruned");
    for (const target of pruneTargets) {
      log(`pruning superseded archive ${target}`);
      await s3Request({
        method: "DELETE",
        creds: config.creds,
        bucket: config.bucket,
        key: target,
        expectStatuses: [200, 204, 404],
        fetchImpl,
      });
    }

    const result = {
      ok: !retention.deferred,
      ...(retention.deferred ? { reason: "retention_deferred" } : {}),
      key,
      snapshotBytes,
      compressedBytes,
      sha256: localHash,
      keptGenerations: config.keepGenerations,
      verifiedRetainedCount: retention.keep.length,
      retentionDeferred: retention.deferred,
      pruned: pruneTargets,
      startedAt: startedAt.toISOString(),
      completedAt: now().toISOString(),
    };
    // The status file records a COUNT, never the pruned key strings. Those
    // originate from a ListObjectsV2 response, and while `isManagedArchiveKey`
    // already constrains them to a strict pattern, keeping remote-derived text
    // out of a file the app later reads removes the question entirely. The full
    // keys are still in this run's log output for an operator.
    const { pruned, ...persisted } = result;
    writeStatus(config.statusPath, {
      ...persisted,
      prunedCount: pruned.length,
      checkedAt: result.completedAt,
    });
    log(
      `done — ${key} verified, ${pruneTargets.length} superseded archive(s) pruned, ` +
        (retention.deferred ? "retention deferred" :
        `${retention.keep.length} verified generation(s) retained within ${DEFAULTS.maxAgeDays} days`)
    );
    return result;
  } finally {
    // Remove the work dir BEFORE releasing the lock: the reclaim in another
    // container reads the lock to decide whether the dir is live, and it must
    // never see a dir whose lock is already free.
    rmSync(workDir, { recursive: true, force: true });
    await lock.release();
    rmSync(lock.lockPath, { force: true });
  }
}

/**
 * Require a confirmed archive lock, or refuse to run.
 *
 * A run whose lock was never confirmed is an UNPROTECTED run: the lock file
 * exists on the shared volume, but nobody holds it, so another container's
 * sweep reads it as "free" and deletes this run's multi-GB snapshot while it
 * is still writing it.  That is the exact failure the lock exists to prevent,
 * so the run must not start.
 *
 * The lock file is removed on the way out, so the sweep's next read is
 * "unknown" (no lock evidence at all) rather than "free" — "free" means "the
 * run is gone", and this run is not gone.
 */
export async function requireArchiveLock(lock, { rm = rmSync } = {}) {
  if (lock && lock.held) return lock;
  const lockPath = lock?.lockPath ?? null;
  try {
    await lock?.release?.();
  } catch {
    /* the child is already gone */
  }
  if (lockPath) rm(lockPath, { force: true });
  throw new Error(
    `could not take the archive lock at ${lockPath ?? "(unknown path)"}; ` +
      "refusing to run an unprotected archive"
  );
}

/**
 * Map a failure to one of a fixed set of reason codes.
 *
 * The status file is parsed by the app on the /api/ready path, and a raw
 * `error.message` can embed an S3 error body — i.e. text controlled by the
 * remote server. Rather than sanitizing vendor text, nothing remote-derived is
 * persisted at all: the file gets a constant from this list, and the full
 * message goes to stdout where an operator reads it. A stable machine-readable
 * reason is also simply better for a health endpoint than arbitrary prose.
 */
export function classifyFailure(error) {
  const message = String(error?.message ?? "");
  if (/missing R2 archive credentials/.test(message)) return "credentials_missing";
  if (/kill switch is engaged/.test(message)) return "kill_switch_engaged";
  if (/could not take the archive lock/.test(message)) return "lock_unavailable";
  if (/database not found/.test(message)) return "database_missing";
  if (/hash mismatch/.test(message)) return "verify_hash_mismatch";
  if (/restored size mismatch/.test(message)) return "verify_size_mismatch";
  if (/integrity_check/.test(message)) return "integrity_check_failed";
  if (/^S3 PUT/.test(message)) return "upload_failed";
  if (/^S3 GET/.test(message)) return "download_failed";
  if (/^S3 DELETE/.test(message) || /verified archive ledger/.test(message)) return "prune_failed";
  return "archive_failed";
}

// The injector wrapper has no publish lock while the child runs. On a
// wrapper-only failure, take that same lock and only write if the receipt has
// not changed, so a concurrently winning runner keeps its success receipt.
const SHARED_PUBLISH_LOCK_UNAVAILABLE_EXIT = 75;

async function recordInjectorFailure(config, receiptBefore, reason) {
  const { statusPath } = config;
  const lock = await holdArchiveLock(`${statusPath}.publish.lock`);
  try {
    if (lock.held && readStatusFile(statusPath) === receiptBefore) {
      preserveLegacyCandidate(config);
      writeStatus(statusPath, { ok: false, reason, checkedAt: new Date().toISOString() });
    }
  } finally {
    await lock.release();
  }
}

// Entrypoint detection must compare the RESOLVED module URL, not a filename
// suffix. `"test-r2-weekly-archive.mjs".endsWith("r2-weekly-archive.mjs")` is
// true, so the old suffix check fired while `scripts/test-r2-weekly-archive.mjs`
// was running: importing this module ran a real archive against the ambient
// environment, and its missing-credentials failure set `process.exitCode = 1` on
// a test process whose own assertions had all passed. That is why the test
// reported "18 passed, 0 failed" and still exited 1, and why it was read as
// needing live R2 credentials (docs/rollouts/2026-08-12-pagerduty-alert-
// correctness.md) and left out of CI. On a host where R2_ARCHIVE_* IS set it was
// worse than a bad exit code: the test would have archived and pruned the live
// bucket. This is the idiom the rest of scripts/ already uses.
const isMain =
  Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const argv = process.argv.slice(2);
  if (parseArgs(argv).reclaimOnly) {
    // Sweep only: reclaim work dirs of runs that are gone, then exit.  This
    // needs no credential, no database and no network, so it can run on a
    // short schedule (UM-1683).  Without it, a run killed by an app-container
    // replacement leaves its snapshot on the root filesystem until the next
    // weekly attempt.
    try {
      const config = resolveArchiveConfig(process.env);
      const reclaimed = reclaimStaleWorkDirs(config.workDirBase);
      log(
        reclaimed.length
          ? `reclaimed ${reclaimed.length} abandoned work dir(s): ${reclaimed.join(", ")}`
          : "no abandoned work dirs to reclaim"
      );
      process.exitCode = 0;
    } catch (error) {
      log(`FAILED: could not reclaim work dirs: ${error.message}`);
      process.exitCode = 1;
    }
  } else if (needsInfisicalReexec(process.env)) {
    // Re-run through the same injector the container entrypoint uses.  The
    // guard in the child's env stops a second hand-off, so a grant that truly
    // lacks the keys still ends in credentials_missing rather than a fork loop.
    const plan = buildInfisicalReexec({
      env: process.env,
      argv,
      scriptPath: fileURLToPath(import.meta.url),
    });
    log(
      `archive credentials absent from this process; re-running through the Infisical injector (${plan.runner})`
    );
    const config = resolveArchiveConfig();
    const receiptBefore = readStatusFile(config.statusPath);
    const child = spawnSync(plan.command, plan.args, {
      stdio: "inherit",
      env: plan.env,
    });
    if (child.error) {
      log(`FAILED: could not start the Infisical injector: ${child.error.code || child.error.message}`);
      await recordInjectorFailure(config, receiptBefore, "credentials_missing");
      process.exitCode = 1;
    } else if (child.status !== 0) {
      const detail = child.status === null ? `signal ${child.signal ?? "unknown"}` : `status ${child.status}`;
      log(`FAILED: the Infisical injector did not complete the archive (${detail})`);
      // A child that starts owns its own status, including the deliberate
      // no-write path when another archive is publishing under the lock.
      if (child.status !== SHARED_PUBLISH_LOCK_UNAVAILABLE_EXIT) {
        await recordInjectorFailure(config, receiptBefore, "injector_failed");
      }
      process.exitCode = child.status ?? 1;
    } else {
      process.exitCode = 0;
    }
  } else {
    try {
      const result = await runArchive({ argv });
      if (result.retentionDeferred) process.exitCode = 1;
    } catch (error) {
      log(`FAILED: ${error.message}`);
      process.exitCode = error.code === "R2_SHARED_PUBLISH_LOCK_UNAVAILABLE"
        ? SHARED_PUBLISH_LOCK_UNAVAILABLE_EXIT : 1;
    }
  }
}
