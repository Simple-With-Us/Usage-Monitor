#!/usr/bin/env node
// Holds one idle, READ-ONLY SQLite connection to the production database for
// the life of the container so that no startup script (pre-migration backup,
// billing-link audit, unique-index check, migrate-safe) is ever the last
// READ-WRITE connection to close it.
//
// Why: when the last connection to a WAL database closes, SQLite runs a
// checkpoint and then deletes (or resets) the -wal file; only a read-write
// connection can do that.  Litestream keeps the WAL on its own shutdown
// (PERSIST_WAL), but the node startup scripts that run between Litestream's
// stop and its next start do not.  When one of them closes last, Litestream's
// next start finds the WAL shorter than its last LTX position (or with a new
// salt), logs reason="wal truncated by another process", and writes a
// full-database snapshot L0 (about 4 GB for Usage-Monitor) on every deploy or
// restart.
//
// The guard holds no transaction after its one probe query, so it never
// blocks Litestream's PASSIVE or TRUNCATE checkpoints.  It is read-only, so
// even if it is the last connection to close it cannot checkpoint or remove
// the WAL (verified: process.exit, db.close() and a natural exit all leave the
// -wal intact).  It still ignores SIGTERM/SIGINT/SIGHUP and never closes the
// database itself: the container teardown SIGKILLs it after Litestream exits.
//
// usage: sqlite-wal-guard.mjs <db-path> [ready-file]
import { DatabaseSync } from "node:sqlite";
import { writeFileSync } from "node:fs";

const [path, readyFile] = process.argv.slice(2);
if (!path) {
  console.error("[sqlite-wal-guard] usage: sqlite-wal-guard.mjs <db-path> [ready-file]");
  process.exit(2);
}

// Read-only: the guard must never write, checkpoint, or change journal mode.
const db = new DatabaseSync(path, { readOnly: true, timeout: 30_000 });
// sqlite3_open is lazy; one statement maps the -shm and joins the WAL.
db.prepare("SELECT 1 FROM sqlite_master LIMIT 1").get();

// No close handlers on purpose: ignore stop signals so the only exit is SIGKILL.
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) {
  process.on(signal, () => {});
}

if (readyFile) writeFileSync(readyFile, `${process.pid}\n`);
console.log(`[sqlite-wal-guard] holding idle read-only connection to ${path} (pid ${process.pid}).`);
setInterval(() => {}, 1 << 30);
