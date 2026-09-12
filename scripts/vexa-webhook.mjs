#!/usr/bin/env node
/**
 * Registers this deployment's bot webhook with Vexa. §8.2, §15.4
 *
 * Vexa delivers meeting status changes to one URL per API key:
 *
 *   PUT {VEXA_API_URL}/user/webhook
 *   { webhook_url, webhook_secret,
 *     webhook_events: { "meeting.status_change", "meeting.started",
 *                       "meeting.completed", "bot.failed" } }
 *
 * Deliveries are signed with the secret (X-Webhook-Signature: sha256=…,
 * X-Webhook-Timestamp) and verified by POST /api/v1/webhooks/bots. Without a
 * registered webhook the pipeline still works — capture_scan polls every 30 s —
 * but join status reaches the user more slowly (FR-CAP-012).
 *
 * Safe by default: prints what it would send and exits. Pass --apply to send.
 * Run it once per deployment, and again whenever APP_URL or the secret changes.
 *
 *   node scripts/vexa-webhook.mjs            # dry run
 *   node scripts/vexa-webhook.mjs --apply    # register
 *   node scripts/vexa-webhook.mjs --apply --url https://app.example.com/api/v1/webhooks/bots
 */
import { readFile } from "node:fs/promises";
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

const args = process.argv.slice(2);
const apply = args.includes("--apply");
const urlArg = args.includes("--url") ? args[args.indexOf("--url") + 1] : null;

const apiUrl = (process.env.VEXA_API_URL || "https://api.cloud.vexa.ai").replace(/\/+$/, "");
const apiKey = process.env.VEXA_API_KEY;
const secret = process.env.VEXA_WEBHOOK_SECRET;
const appUrl = (process.env.APP_URL || process.env.NEXT_PUBLIC_APP_URL || "").replace(/\/+$/, "");
const webhookUrl = urlArg || (appUrl ? `${appUrl}/api/v1/webhooks/bots` : null);

const problems = [];
if (!apiKey) problems.push("VEXA_API_KEY is not set");
if (!secret) problems.push("VEXA_WEBHOOK_SECRET is not set (generate one: node -e \"console.log(require('crypto').randomBytes(32).toString('hex'))\")");
if (!webhookUrl) problems.push("APP_URL is not set and no --url was given");
else if (!/^https:\/\//.test(webhookUrl) && !/^http:\/\/(localhost|127\.0\.0\.1)/.test(webhookUrl)) {
  problems.push(`webhook URL must be https (got ${webhookUrl})`);
}
if (problems.length) {
  for (const p of problems) console.error(`  ✗ ${p}`);
  process.exit(1);
}

const body = {
  webhook_url: webhookUrl,
  webhook_secret: secret,
  webhook_events: {
    "meeting.status_change": true,
    "meeting.started": true,
    "meeting.completed": true,
    "bot.failed": true,
  },
};

console.log(`PUT ${apiUrl}/user/webhook`);
console.log(JSON.stringify({ ...body, webhook_secret: `${secret.slice(0, 4)}…(${secret.length} chars)` }, null, 2));

if (!apply) {
  console.log("\nDry run. Re-run with --apply to register.");
  process.exit(0);
}

const res = await fetch(`${apiUrl}/user/webhook`, {
  method: "PUT",
  headers: { "X-API-Key": apiKey, "content-type": "application/json", accept: "application/json" },
  body: JSON.stringify(body),
  signal: AbortSignal.timeout(30_000),
});
const text = await res.text();
if (!res.ok) {
  console.error(`\n✗ Vexa answered ${res.status}: ${text.slice(0, 400)}`);
  process.exit(1);
}
console.log(`\n✓ Registered (${res.status}). Deliveries now go to ${webhookUrl}`);
