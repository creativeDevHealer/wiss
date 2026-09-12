#!/usr/bin/env node
/**
 * One-time environment setup. §22
 *
 * Idempotent: run it as often as you like. It checks configuration, applies
 * migrations, creates the storage buckets, and reports what this deployment can
 * and cannot do — so a missing credential is found here rather than by a user.
 *
 *   npm run setup
 */
import { readFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
for (const name of [".env", ".env.local"]) {
  try {
    for (const line of (await readFile(path.join(root, name), "utf8")).split("\n")) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/i);
      if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
    }
  } catch {}
}

function run(command, args) {
  return new Promise((resolve) => {
    // No shell: arguments are passed as an array, so nothing is concatenated into
    // a command line that could be injected into.
    const child = spawn(command, args, {
      cwd: root,
      stdio: "inherit",
      shell: process.platform === "win32" && command === "npm",
    });
    child.on("close", (code) => resolve(code ?? 1));
  });
}

console.log("\nMeeting intelligence platform — setup\n");

// --- 1. required configuration ---------------------------------------------
const REQUIRED = [
  ["DATABASE_URL", "Postgres connection string. See supabase/README.md."],
  ["AUTH_SECRET", "Signs session tokens. Any long random string."],
  ["KMS_KEY_ID", "Envelope-encryption key for OAuth tokens and phone numbers."],
];

let blocked = false;
console.log("Required:");
for (const [name, why] of REQUIRED) {
  const present = !!process.env[name]?.trim();
  console.log(`  ${present ? "ok     " : "MISSING"} ${name}${present ? "" : ` — ${why}`}`);
  if (!present) blocked = true;
}

if (blocked) {
  console.log(
    "\nSetup cannot continue. Nothing here falls back to a local file or a stub:\n" +
      "a missing credential is an error, not a degraded mode.\n",
  );
  process.exit(1);
}

// --- 1b. recommended configuration ------------------------------------------
// Not required to start, but each gap is something a user or an operator will
// notice later: say so now.
const RECOMMENDED = [
  ["CRON_SECRET", "Authenticates the job runner, metrics, dead-letter replay and key rotation. Without it the pipeline never advances."],
  ["OTEL_EXPORTER_OTLP_ENDPOINT", "Where traces go (§19.1). Without it spans stay in-process."],
  ["HOSTING_PROVIDER", "Listed first among the sub-processors on /privacy (NFR-041)."],
  ["DATA_REGION", "Where the database and storage run, for /privacy."],
  ["LEGAL_ENTITY_NAME", "The database controller named on /privacy and /terms."],
  ["ACCESSIBILITY_COORDINATOR_NAME", "The accessibility statement must name a coordinator (NFR-015)."],
];
console.log("\nRecommended:");
for (const [name, why] of RECOMMENDED) {
  const present = !!process.env[name]?.trim();
  console.log(`  ${present ? "ok     " : "unset  "} ${name}${present ? "" : ` — ${why}`}`);
}

// --- 2. migrations ----------------------------------------------------------
console.log("\nMigrations:");
if ((await run("node", ["scripts/migrate.mjs"])) !== 0) {
  console.error("\nMigrations failed. Fix the error above and re-run.\n");
  process.exit(1);
}

// --- 3. storage buckets -----------------------------------------------------
console.log("\nStorage:");
const driver = (process.env.STORAGE_DRIVER ?? "supabase").toLowerCase();
if (driver === "local") {
  console.log("  local driver — media is written to .data/storage");
  console.log("  NOTE: development only. Media is lost when the machine is replaced.");
} else if (!process.env.SUPABASE_SERVICE_ROLE_KEY) {
  console.log("  SKIPPED — SUPABASE_SERVICE_ROLE_KEY is unset, so buckets cannot be created.");
  console.log("  Set it, or set STORAGE_DRIVER=local for development.");
} else {
  const { ensureBuckets } = await import("../src/lib/server/storage.ts").catch(() => ({}));
  if (ensureBuckets) {
    for (const line of await ensureBuckets()) console.log(`  ${line}`);
  } else {
    // The module is TypeScript and this script is plain Node, so fall back to
    // the HTTP API rather than adding a build step to the setup path.
    const base = process.env.SUPABASE_URL ?? process.env.NEXT_PUBLIC_SUPABASE_URL;
    const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
    const prefix = process.env.STORAGE_BUCKET_PREFIX ?? "";
    for (const bucket of ["media-raw", "media-canonical", "media-playback", "kb", "exports", "avatars"]) {
      const name = `${prefix}${bucket}`;
      const res = await fetch(`${base}/storage/v1/bucket`, {
        method: "POST",
        headers: { authorization: `Bearer ${key}`, apikey: key, "content-type": "application/json" },
        // Every bucket is private; access is a signed URL minted after an
        // authorised read. §6.1
        body: JSON.stringify({ name, id: name, public: false }),
      });
      console.log(`  ${res.ok ? "created" : res.status === 409 ? "exists " : "FAILED "} ${name}`);
    }
  }
}

// --- 4. capability report ---------------------------------------------------
const appUrl = process.env.APP_URL ?? "http://localhost:3000";
console.log(`\nCapabilities (from ${appUrl}/api/v1/health):`);
try {
  const res = await fetch(`${appUrl}/api/v1/health`);
  const body = await res.json();
  for (const [name, ready] of Object.entries(body.capabilities ?? {})) {
    console.log(`  ${ready ? "ok      " : "unset   "} ${name}`);
  }
  if (body.stub_providers) {
    console.log("\n  USE_STUB_PROVIDERS=true — the recogniser and the model are fixtures.");
    console.log("  Unset it and supply real keys before anyone relies on the output.");
  }
} catch {
  console.log("  (server not running — start it with `npm run dev` and re-run to see this)");
}

console.log(
  "\nNext:\n" +
    "  npm run dev       the app on http://localhost:3000\n" +
    "  npm run worker    the pipeline (a separate terminal)\n" +
    "  npm test          end-to-end, against the running server\n" +
    "  npm run test:rls  tenancy and authorization\n",
);
