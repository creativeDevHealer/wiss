#!/usr/bin/env node
/**
 * One-off query runner for development and for the checks in §23.
 *   node scripts/psql.mjs "select count(*) from app.plans"
 *   echo "select 1" | node scripts/psql.mjs
 * Reads DATABASE_URL_WORKER, falling back to DATABASE_URL: statements here run
 * as the owner and therefore bypass RLS.
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
for (const name of [".env", ".env.local"]) {
  try {
    for (const line of (await readFile(path.join(root, name), "utf8")).split("\n")) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/i);
      if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
    }
  } catch {}
}

const sql = process.argv[2] ?? (await new Promise((r) => {
  let b = "";
  process.stdin.on("data", (c) => (b += c)).on("end", () => r(b));
}));

const url = process.env.DATABASE_URL_WORKER || process.env.DATABASE_URL;
const client = new pg.Client({
  connectionString: url,
  ssl: url?.includes("supabase.") ? { rejectUnauthorized: false } : undefined,
});
await client.connect();
try {
  const res = await client.query(sql);
  for (const r of Array.isArray(res) ? res : [res]) {
    if (r.rows?.length) console.table(r.rows);
    else console.log(`${r.command ?? "OK"} ${r.rowCount ?? ""}`.trim());
  }
} catch (err) {
  console.error(err.message);
  process.exitCode = 1;
} finally {
  await client.end();
}
