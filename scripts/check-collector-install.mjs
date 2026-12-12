import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, readdirSync, realpathSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const DIRECTORIES = new Set(["lib", "telemetry-hub"]);
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const INSTALL_PACKAGE = '{"name":"usage-monitor-collectors","private":true,"type":"module"}\n';

/**
 * The managed collector files, and the files the installer copies.
 *
 * These two lists have to agree: a file the installer copies but this does not
 * know is an unrecognized installed path, and the preflight refuses it, so the
 * install freezes on a file it wrote itself.  The list below and the
 * installer's include patterns are checked against each other by
 * check-collector-install.node-test.mjs.
 */
export const MANAGED_FILES = ["run-subscription-quota-collector.sh", "antigravity-statusline-telemetry.mjs", "collector-injector.mjs", "sync-mac-claude-transcripts.sh", "prune-collector-sentry-outboxes.mjs"];

export function selected(name) {
  const parts = name.split("/");
  return parts.length === 2 ? DIRECTORIES.has(parts[0]) && parts[1].endsWith(".mjs") : parts.length === 1 && (
    name.endsWith("-collector.mjs") || MANAGED_FILES.includes(name)
  );
}

function stat(path) {
  try { return lstatSync(path); }
  catch (error) { if (error.code === "ENOENT") return null; throw error; }
}

function inspect(path, { text = false, maxBytes = text ? 4096 : MAX_FILE_BYTES, singleLink = false } = {}) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd);
    if (!before.isFile() || before.uid !== process.getuid() || (singleLink && before.nlink !== 1) || !Number.isSafeInteger(before.size) || before.size < 0 || before.size > maxBytes) throw new Error("Install input must be a bounded owner-owned regular file with safe custody");
    const sha256 = createHash("sha256");
    const blob = createHash("sha1").update(`blob ${before.size}\0`);
    const buffer = Buffer.alloc(64 * 1024);
    const chunks = [];
    let offset = 0;
    while (offset < before.size) {
      const count = readSync(fd, buffer, 0, Math.min(buffer.length, before.size - offset), offset);
      if (!count) throw new Error("Install input changed while reading");
      const bytes = buffer.subarray(0, count);
      sha256.update(bytes); blob.update(bytes);
      if (text) chunks.push(Buffer.from(bytes));
      offset += count;
    }
    const after = fstatSync(fd);
    if (after.size !== before.size || after.mode !== before.mode || after.uid !== before.uid || after.nlink !== before.nlink || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs) throw new Error("Install input changed while reading");
    return { sha256: sha256.digest("hex"), blob: blob.digest("hex"), mode: before.mode & 0o100 ? "100755" : "100644", text: text ? Buffer.concat(chunks).toString("utf8") : undefined };
  } finally { closeSync(fd); }
}

function git(source, args, { maxBuffer = 1024 * 1024 } = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_") && !key.startsWith("LD_") && !key.startsWith("DYLD_")));
  Object.assign(env, { GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_SYSTEM: "/dev/null", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0" });
  try {
    return execFileSync("/usr/bin/git", ["--no-replace-objects", "-c", "core.hooksPath=/dev/null", "-C", source, ...args], { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 15000, maxBuffer });
  } catch { throw new Error("Cannot verify collector source history"); }
}

function tracked(source, sha) {
  const entries = new Map();
  for (const row of git(source, ["ls-tree", "-rz", sha, "--", "scripts"]).split("\0").filter(Boolean)) {
    const parsed = /^(100644|100755) blob ([a-f0-9]{40})\tscripts\/(.+)$/.exec(row);
    if (parsed && selected(parsed[3])) entries.set(parsed[3], { mode: parsed[1], blob: parsed[2] });
  }
  return entries;
}

function directory(path) {
  const info = stat(path);
  if (!info?.isDirectory() || info.isSymbolicLink() || info.uid !== process.getuid()) throw new Error("Collector installation directory must be owner-owned and regular");
}

function validatePackageManifest(value) {
  // Bootstrap validation cannot depend on the package it is about to install.
  const record = input => input !== null && typeof input === "object" && !Array.isArray(input) && Object.getPrototypeOf(input) === Object.prototype;
  if (!record(value) || !Object.hasOwn(value, "dependencies") || !record(value.dependencies)) throw new Error("Source package manifest shape is invalid");
  const dependencies = value.dependencies;
  if (!Object.hasOwn(dependencies, "zod") || Object.values(dependencies).some(spec => typeof spec !== "string")) throw new Error("Source package manifest dependencies must be strings including zod");
  return { dependencies };
}

function sourceZod(source, head) {
  const manifest = inspect(join(source, "package.json"), { text: true, maxBytes: 64 * 1024 });
  const row = git(source, ["ls-tree", "-z", head, "--", "package.json"]);
  const expected = /^(100644|100755) blob ([a-f0-9]{40})\tpackage\.json\0$/.exec(row);
  if (!expected || manifest.mode !== expected[1] || manifest.blob !== expected[2]) throw new Error("Source package manifest must match its tracked commit");
  let parsed;
  try { parsed = validatePackageManifest(JSON.parse(manifest.text)); }
  catch { throw new Error("Source package manifest is invalid"); }
  const spec = parsed.dependencies.zod;
  if (typeof spec !== "string" || spec.length > 32 || !/^[~^]?4\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)$/.test(spec)) throw new Error("Zod must use an explicit stable major-4 npm version or caret/tilde range");
  return spec;
}

function outputCustody(destination) {
  let ancestor = destination;
  while (!stat(ancestor)) ancestor = dirname(ancestor);
  if (realpathSync(ancestor) !== ancestor) throw new Error("Installer output ancestors must not traverse symlinks");
  if (stat(destination)) directory(destination);
  const versionPath = join(destination, "VERSION");
  const version = stat(versionPath) ? inspect(versionPath, { text: true, singleLink: true }).text : null;
  const zodPackage = join(destination, "node_modules", "zod", "package.json");
  let present = false;
  try { present = statSync(zodPackage).isFile(); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  // Existing dependencies are preserved when no dependency output will be written.
  if (present) return { version, installDependencies: false };
  for (const name of ["package-lock.json", "npm-shrinkwrap.json", ".npmrc"]) {
    if (stat(join(destination, name))) throw new Error(`Preserving existing dependency metadata: ${name}`);
  }
  const packagePath = join(destination, "package.json");
  if (stat(packagePath) && inspect(packagePath, { text: true, maxBytes: 64 * 1024, singleLink: true }).text !== INSTALL_PACKAGE) throw new Error("Preserving independently managed package.json");
  const modules = join(destination, "node_modules");
  if (stat(modules)) {
    directory(modules);
    if (readdirSync(modules).length !== 0) throw new Error("Preserving existing dependency directory; dependency installation requires a clean stage");
  }
  return { version, installDependencies: true };
}

export function checkCollectorInstall(source, destination) {
  source = resolve(source); destination = resolve(destination);
  const head = git(source, ["rev-parse", "--verify", "HEAD^{commit}"]).trim();
  if (!/^[a-f0-9]{40}$/.test(head)) throw new Error("Cannot verify collector source commit");
  const zodSpec = sourceZod(source, head);
  const custody = outputCustody(destination);
  const expected = tracked(source, head);
  const incoming = new Map();
  for (const dir of ["", ...DIRECTORIES]) {
    const path = join(source, "scripts", dir);
    directory(path);
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const name = dir ? `${dir}/${entry.name}` : entry.name;
      if (!selected(name)) continue;
      const value = inspect(join(path, entry.name));
      const original = expected.get(name);
      if (!original || original.blob !== value.blob || original.mode !== value.mode) throw new Error(`Collector source must match its tracked commit: ${name}`);
      incoming.set(name, value);
    }
  }
  if (incoming.size !== expected.size) throw new Error("Collector source graph is incomplete");
  const scripts = join(destination, "scripts");
  if (!stat(scripts)) return { sourceSha: head, zodSpec, installDependencies: custody.installDependencies, checked: 0 };
  directory(destination); directory(scripts);
  let previous;
  let previousCommit;
  function baselineCommit() {
    if (previousCommit) return previousCommit;
    const version = custody.version;
    if (version === null) throw new Error("Installed collector baseline is not verifiable");
    const matches = [...version.matchAll(/^sha=([a-f0-9]{7,40})$/gm)];
    if (matches.length !== 1) throw new Error("Installed collector baseline is not verifiable");
    const commit = git(source, ["rev-parse", "--verify", "--end-of-options", `${matches[0][1]}^{commit}`]).trim();
    if (!/^[a-f0-9]{40}$/.test(commit)) throw new Error("Installed collector baseline is not verifiable");
    previousCommit = commit;
    return commit;
  }
  function baseline() {
    if (previous) return previous;
    previous = tracked(source, baselineCommit());
    return previous;
  }
  // The installed set is not always one commit's tree: an owner-directed additive patch can
  // put a known upstream version of a collector file on top of the recorded baseline.  The
  // property that makes such a set safe is that every installed file is a version upstream
  // has actually produced, so the acceptable installed states of one path are the tracked
  // versions of that path in the source HEAD's ancestry.  Bytes matching none of them are an
  // independent modification, and that is still refused and preserved.
  //
  // Every path that needs that history is resolved in ONE Git pass.  A host with many
  // drifted files would otherwise pay one process per commit per path, and the per-call
  // timeout would turn a slow walk into the same permanent refusal this check exists to
  // remove.  The path is passed as a literal pathspec, so a file whose name looks like a
  // glob matches only itself.
  //
  // The pass reads the raw output with -z, which NUL-separates the fields and never
  // quotes a path, so a path with a special character in it is read as itself rather
  // than as its quoted form.  --full-history keeps a version that exists only on a
  // merged side branch, and the buffer is larger than the output can grow: one record
  // per commit per drifted path, for the commits that touched those paths.
  const trackedBlobs = new Map();
  function trackedHistory(names) {
    const wanted = [...new Set(names)].map((name) => `:(literal)scripts/${name}`);
    if (!wanted.length) return trackedBlobs;
    const raw = git(source, ["log", "--raw", "-z", "--no-abbrev", "-m", "--full-history", "--format=%H", head, "--", ...wanted], { maxBuffer: 32 * 1024 * 1024 });
    const fields = raw.split("\0");
    for (let index = 0; index < fields.length; index += 1) {
      const field = fields[index];
      // Only the first raw row in a commit is prefixed by a newline.
      const record = field.startsWith("\n") ? field.slice(1) : field;
      if (!record.startsWith(":")) continue;
      // An added file reports the old mode as 000000 and a deleted one reports
      // the new mode and the new blob as zeros, so the old mode is not matched
      // and a zero blob is skipped: only a blob that exists counts.  The groups
      // are the new mode, the old blob and the new blob.
      const match = /^:\d{6} (\d{6}) ([a-f0-9]{40}) ([a-f0-9]{40}) ([A-Z0-9]+)$/.exec(record);
      if (!match) continue;
      const blob = match[3];
      if (/^0+$/.test(blob)) continue;
      // A rename carries the old path and then the new one.
      const renamed = /^[RC]/.test(match[4]) && fields[index + 2] !== undefined;
      const path = fields[index + (renamed ? 2 : 1)];
      if (typeof path !== "string" || !path) continue;
      const name = path.replace(/^scripts\//, "");
      const found = trackedBlobs.get(name) ?? new Set();
      found.add(`${blob}:${match[1]}`);
      trackedBlobs.set(name, found);
    }
    return trackedBlobs;
  }
  let checked = 0;
  const drifted = [];
  const unknown = [];
  function walk(dir = "") {
    for (const entry of readdirSync(join(scripts, dir), { withFileTypes: true })) {
      const name = dir ? `${dir}/${entry.name}` : entry.name;
      if (entry.isDirectory() && !entry.isSymbolicLink() && !dir && DIRECTORIES.has(name)) {
        directory(join(scripts, name)); walk(name); continue;
      }
      if (!entry.isFile() || entry.isSymbolicLink() || !selected(name)) throw new Error(`Preserving unrecognized installed collector path: ${name}`);
      const desired = incoming.get(name);
      const current = inspect(join(scripts, name));
      checked += 1;
      if (desired?.sha256 === current.sha256 && desired.mode === current.mode) continue;
      // The recorded baseline is only consulted for a file the source does not
      // already account for, so an install directory with no recorded baseline
      // is still a fresh target rather than a failure.
      const old = baseline().get(name);
      // A file that is neither in the source nor in the recorded baseline is
      // unrecognized, unless it is a version upstream produced for that path:
      // a collector upstream has since retired is still a known file, and the
      // decision needs the history, so it is settled after the one Git pass.
      if (!desired && !old) { unknown.push({ name, current }); continue; }
      if (old && old.blob === current.blob && old.mode === current.mode) continue;
      drifted.push({ name, current });
    }
  }
  walk();
  const history = trackedHistory([...unknown, ...drifted].map((entry) => entry.name));
  for (const { name, current } of unknown) {
    const found = history.get(name);
    if (!found?.has(`${current.blob}:${current.mode}`)) throw new Error(`Preserving unrecognized installed collector helper: ${name}`);
  }
  for (const { name, current } of drifted) {
    const found = history.get(name);
    if (!found?.has(`${current.blob}:${current.mode}`)) throw new Error(`Preserving independently modified installed collector: ${name}`);
  }
  return { sourceSha: head, zodSpec, installDependencies: custody.installDependencies, checked };
}

let isMain = false;
try {
  isMain = Boolean(process.argv[1]) && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(process.argv[1]));
} catch {
  isMain = false;
}
if (isMain) {
  try {
    if (process.argv.length !== 4) throw new Error("Expected source checkout and installed directory");
    const result = checkCollectorInstall(process.argv[2], process.argv[3]);
    console.log(`${result.sourceSha} ${result.zodSpec} ${result.installDependencies ? "1" : "0"}`);
  } catch (error) {
    console.error(`[collector-install-preflight] ${error.message}`);
    process.exitCode = 1;
  }
}
