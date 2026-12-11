#!/usr/bin/env node
// Launches a command with secrets injected from Infisical for Usage-Monitor,
// then propagates the child's exit code. Sets SECRETS_SOURCE=infisical.
//
// Auth: an explicitly supplied scoped read-only service token.  A machine
// identity (client id plus client secret) is retired fleet-wide by the owner
// ruling of 2026-12-11, so this launcher never asks for one and never logs
// in with one.  Fleet Automation and other projects' credentials are never
// borrowed.
//
// Usage: node scripts/infisical-run.mjs -- npm run start
//        node scripts/infisical-run.mjs --check

import { spawn, spawnSync } from "node:child_process";
import { resolveUmInfisicalEnv } from "./lib/infisical-app-auth-env.mjs";
import { verifyServiceToken } from "./lib/infisical-service-token.mjs";

const args = process.argv.slice(2);
const checkOnly = args.includes("--check");
const separatorIndex = args.indexOf("--");
const command = separatorIndex >= 0 ? args.slice(separatorIndex + 1) : checkOnly ? [] : args;

if (command.length === 0 && !checkOnly) {
  console.error("Usage: node scripts/infisical-run.mjs -- <command...>");
  console.error("       node scripts/infisical-run.mjs --check");
  process.exit(2);
}

const probe = spawnSync("infisical", ["--version"], {
  encoding: "utf8",
  stdio: ["ignore", "pipe", "pipe"],
});
if (probe.error?.code === "ENOENT") {
  console.error("Infisical CLI is not installed or is not on PATH.");
  process.exit(127);
}

// Owner directive 2026-10-10: Infisical prod is the only environment (dev and
// staging are being retired).  The old NODE_ENV fallback produced slugs that
// are not Infisical environments ("production", "development"), so it is gone.
const requestedEnv = (process.env.INFISICAL_ENV || "").trim();
if (requestedEnv && requestedEnv !== "prod") {
  console.error(
    "[infisical] Refusing non-prod INFISICAL_ENV: Usage-Monitor reads Infisical prod only."
  );
  process.exit(2);
}
const envName = "prod";
const configuredBaseUrl = process.env.INFISICAL_BASE_URL || process.env.INFISICAL_API_URL;
let verifiedOrigin;
if (configuredBaseUrl) {
  try {
    const url = new URL(configuredBaseUrl);
    if (url.protocol !== "https:" || !["app.infisical.com", "us.infisical.com", "eu.infisical.com"].includes(url.hostname) || url.username || url.password || url.port || url.search || url.hash || !["", "/", "/api"].includes(url.pathname)) throw new Error();
    verifiedOrigin = url.origin;
  } catch { console.error("[infisical] Refusing an unsupported Infisical base URL."); process.exit(2); }
}
const explicitAuth = resolveUmInfisicalEnv(process.env);
const secretsPath = explicitAuth.secretPath;
const projectId = explicitAuth.projectId;
if (!/^\/(?:[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*)?$/.test(secretsPath) || secretsPath.split("/").some((part) => part === "." || part === "..")) {
  console.error("[infisical] Refusing a non-exact secret folder."); process.exit(2);
}

if (!projectId) {
  console.error(
    "[infisical] Missing project id: set INFISICAL_UM_PROJECT_ID (or INFISICAL_PROJECT_ID)."
  );
  process.exit(2);
}

const token = explicitAuth.token;

if (!token) {
  console.error(
    "[infisical] Missing app credentials: set a scoped read-only service token (INFISICAL_UM_READ_TOKEN or INFISICAL_TOKEN)."
  );
  process.exit(2);
}

if (token.startsWith("st.")) {
  // A service token can return its own folder for arbitrary path queries.
  // Verify its own project/environment/folder/permission metadata instead.
  try {
    await verifyServiceToken({ token, projectId, paths: [secretsPath], permissions: ["read"], baseUrl: verifiedOrigin });
  } catch {
    console.error("[infisical] Service token metadata does not verify the exact app read scope.");
    process.exit(2);
  }
}

const runEnv = {
  ...process.env,
  INFISICAL_TOKEN: token,
  ...(token.startsWith("st.") ? { INFISICAL_UM_READ_TOKEN: token } : {}),
  INFISICAL_UM_PROJECT_ID: projectId,
  INFISICAL_UM_SECRET_PATH: secretsPath,
  ...(verifiedOrigin ? { INFISICAL_BASE_URL: verifiedOrigin } : {}),
  SECRETS_SOURCE: "infisical",
};

if (checkOnly) {
  const exportArgs = ["export", "--env", envName, "--path", secretsPath, "--projectId", projectId, "--format", "json"];
  if (process.env.INFISICAL_BASE_URL) {
    exportArgs.push(`--domain=${process.env.INFISICAL_BASE_URL}`);
  }
  const r = spawnSync("infisical", exportArgs, {
    encoding: "utf8",
    env: runEnv,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (r.status !== 0) {
    console.error(`[infisical] Check failed (exit ${r.status}).`);
    process.exit(r.status ?? 1);
  }
  try {
    const secrets = JSON.parse(r.stdout);
    const count = Array.isArray(secrets) ? secrets.length : Object.keys(secrets).length;
    console.log(`[infisical] Verified usage-monitor project secret store (${envName}): ${count} keys accessible.`);
    process.exit(0);
  } catch (err) {
    console.error("[infisical] Check returned an invalid response.");
    process.exit(1);
  }
}

const execArgs = ["run", "--env", envName, "--path", secretsPath, "--projectId", projectId];
if (process.env.INFISICAL_BASE_URL) {
  execArgs.push(`--domain=${process.env.INFISICAL_BASE_URL}`);
}
execArgs.push("--", ...command);

const forwardSigint = () => child.kill("SIGINT");
const forwardSigterm = () => child.kill("SIGTERM");
let childSettled = false;
let child;

const removeSignalForwarders = () => {
  process.off("SIGINT", forwardSigint);
  process.off("SIGTERM", forwardSigterm);
};

process.on("SIGINT", forwardSigint);
process.on("SIGTERM", forwardSigterm);

child = spawn("infisical", execArgs, {
  stdio: "inherit",
  env: runEnv,
});

child.once("error", (error) => {
  if (childSettled) return;
  childSettled = true;
  removeSignalForwarders();
  console.error(`[infisical] Failed to start Infisical CLI (${error.code ?? "unknown"}).`);
  process.exit(127);
});

child.once("exit", (code, signal) => {
  if (childSettled) return;
  childSettled = true;
  removeSignalForwarders();

  if (signal) {
    process.kill(process.pid, signal);
  } else {
    process.exit(code ?? 0);
  }
});
