#!/usr/bin/env node
/**
 * Migration runner. §22.2
 *
 * Applies every file in supabase/migrations in lexical order, once, inside a
 * transaction, recording what ran in app.schema_migrations. Re-running is a
 * no-op. A failure rolls its file back whole, so a half-applied migration is
 * never a state the database can be left in.
 *
 *   node scripts/migrate.mjs            apply pending
 *   node scripts/migrate.mjs --status   list applied / pending
 *   node scripts/migrate.mjs --dry-run  print the plan without applying
 */
import { readdir, readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dir = path.join(root, "supabase", "migrations");

await loadEnv();

const url = process.env.DATABASE_URL_WORKER || process.env.DATABASE_URL;
if (!url) {
  console.error(
    "DATABASE_URL is not set.\n" +
      "Migrations run as the database owner, so they need the direct connection\n" +
      "string, not the anon key. See supabase/README.md.",
  );
  process.exit(1);
}

const args = new Set(process.argv.slice(2));
const client = new pg.Client({
  connectionString: url,
  ssl: url.includes("supabase.") || url.includes("sslmode=require")
    ? { rejectUnauthorized: false }
    : undefined,
  // A long statement timeout: index builds on an empty database are quick, but
  // HNSW on a populated one is not.
  statement_timeout: 15 * 60_000,
});

await client.connect();

await client.query(`
  create schema if not exists app;
  create table if not exists app.schema_migrations (
    filename    text primary key,
    checksum    text not null,
    applied_at  timestamptz not null default now(),
    duration_ms int
  )`);

const applied = new Map(
  (await client.query("select filename, checksum from app.schema_migrations")).rows.map((r) => [
    r.filename,
    r.checksum,
  ]),
);

const files = (await readdir(dir)).filter((f) => f.endsWith(".sql")).sort();
let failed = false;

for (const file of files) {
  const sql = await readFile(path.join(dir, file), "utf8");
  const checksum = createHash("sha256").update(sql).digest("hex").slice(0, 16);
  const prior = applied.get(file);

  if (prior === checksum) {
    if (args.has("--status")) console.log(`  applied  ${file}`);
    continue;
  }
  if (prior && prior !== checksum) {
    // An applied migration whose file has since changed. Editing history is how
    // environments silently diverge; say so rather than reapplying.
    console.error(`! CHANGED  ${file} was applied as ${prior}, file is now ${checksum}`);
    console.error("  Add a new migration instead of editing an applied one.");
    failed = true;
    continue;
  }
  if (args.has("--status") || args.has("--dry-run")) {
    console.log(`  pending  ${file}`);
    continue;
  }

  process.stdout.write(`  applying ${file} ... `);
  const started = Date.now();
  try {
    await client.query("begin");
    await client.query(sql);
    const ms = Date.now() - started;
    await client.query(
      "insert into app.schema_migrations (filename, checksum, duration_ms) values ($1,$2,$3)",
      [file, checksum, ms],
    );
    await client.query("commit");
    console.log(`ok (${ms}ms)`);
  } catch (err) {
    await client.query("rollback").catch(() => {});
    console.log("FAILED");
    console.error(`\n${err.message}\n`);
    if (err.position) {
      const upto = sql.slice(0, Number(err.position));
      const line = upto.split("\n").length;
      console.error(`  at ${file}:${line}\n`);
    }
    failed = true;
    break;
  }
}

await client.end();
process.exit(failed ? 1 : 0);

/** Reads .env / .env.local without a dependency; real env always wins. */
async function loadEnv() {
  for (const name of [".env", ".env.local"]) {
    let raw;
    try {
      raw = await readFile(path.join(root, name), "utf8");
    } catch {
      continue;
    }
    for (const line of raw.split("\n")) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/i);
      if (!m) continue;
      const value = m[2].replace(/^["']|["']$/g, "");
      if (process.env[m[1]] === undefined) process.env[m[1]] = value;
    }
  }
}
