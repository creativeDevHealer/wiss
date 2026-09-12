#!/usr/bin/env node
/**
 * The worker loop. §17, FR-CORE-001
 *
 * Drives the queue by calling the app's own /api/v1/jobs/run, so the handlers
 * run inside the Next.js runtime with the same module resolution, environment
 * and connection pools as a request. Each call ticks the schedules
 * (jobs.schedules: calendar sync every 5 min, capture scan every 30 s, the
 * sweeper every minute, …) and drains a batch of jobs.
 *
 * Why this is more than a `while (true) await tick()`:
 *
 *   Schedules must tick every minute even while a long job runs. A two-hour
 *   meeting's transcription holds its tick for minutes; with one sequential
 *   loop, nothing else — not the dispatch scan that sends bots at T−90 s —
 *   would run until it finished. Ticks therefore overlap, up to --concurrency
 *   in flight: the queue's `for update skip locked` claim means concurrent
 *   ticks never take the same job, and a schedule fires once per interval
 *   however many ticks race for it.
 *
 *   A server that is down or restarting is retried with backoff, not hammered.
 *
 *   A tick that never answers is abandoned after --timeout seconds so its slot
 *   comes back (the server finishes or the job lease expires and is reclaimed).
 *
 *   If no tick has completed for two minutes, it says so loudly — the one
 *   symptom that means meetings are being missed.
 *
 *   node scripts/worker.mjs [--interval 10] [--concurrency 3] [--timeout 900] [--once]
 *
 * Production alternative (preferred where a platform scheduler exists): a cron
 * that POSTs every minute, one request per invocation, so no single long job
 * can delay the next minute's schedules:
 *
 *   Vercel      vercel.json  { "crons": [{ "path": "/api/v1/jobs/run", "schedule": "* * * * *" }] }
 *               with CRON_SECRET set (Vercel sends it as the Bearer token)
 *   Kubernetes  a CronJob, schedule "* * * * *", concurrencyPolicy: Allow, running
 *               curl -fsS -X POST -H "Authorization: Bearer $CRON_SECRET" "$APP_URL/api/v1/jobs/run"
 *   crontab     * * * * * curl -fsS -m 900 -X POST -H "Authorization: Bearer $CRON_SECRET" https://app.example.com/api/v1/jobs/run
 *
 * The capture scan is scheduled every 30 s; with a once-a-minute cron it runs
 * every minute, and the bot webhook (/api/v1/webhooks/bots) carries the rest.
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
const flag = (name, fallback) => {
  const i = args.indexOf(name);
  const n = i >= 0 ? Number(args[i + 1]) : NaN;
  return Number.isFinite(n) && n > 0 ? n : fallback;
};
const interval = flag("--interval", 10);
const concurrency = Math.max(1, Math.floor(flag("--concurrency", Number(process.env.WORKER_CONCURRENCY) || 3)));
const timeoutSeconds = flag("--timeout", 900);
const once = args.includes("--once");
const appUrl = (process.env.APP_URL ?? process.env.NEXT_PUBLIC_APP_URL ?? "http://localhost:3000").replace(/\/+$/, "");
const secret = process.env.CRON_SECRET;

if (!secret) {
  console.error("CRON_SECRET is not set. The job endpoint refuses unauthenticated ticks.");
  process.exit(1);
}

let running = true;
let inFlight = 0;
let failures = 0;
let lastSuccess = Date.now();
let lastStallWarning = 0;

const stamp = () => new Date().toISOString().slice(11, 19);

function stop(signal) {
  if (!running) process.exit(1);
  console.log(`\n${signal}: stopping after ${inFlight} tick(s) in flight finish… (again to force)`);
  running = false;
}
process.on("SIGINT", () => stop("SIGINT"));
process.on("SIGTERM", () => stop("SIGTERM"));

async function tick() {
  inFlight++;
  try {
    const res = await fetch(`${appUrl}/api/v1/jobs/run`, {
      method: "POST",
      headers: { authorization: `Bearer ${secret}` },
      signal: AbortSignal.timeout(timeoutSeconds * 1000),
    });
    if (!res.ok) {
      failures++;
      console.error(`${stamp()}  tick failed: ${res.status} ${(await res.text()).slice(0, 200)}`);
      return;
    }
    failures = 0;
    lastSuccess = Date.now();
    const body = await res.json();
    for (const name of body.schedules_fired ?? []) console.log(`${stamp()}  schedule  ${name}`);
    for (const job of body.jobs ?? []) {
      const detail = typeof job.detail === "object" ? JSON.stringify(job.detail) : String(job.detail ?? "");
      console.log(`${stamp()}  ${String(job.outcome).padEnd(5)} ${String(job.queue).padEnd(32)} ${detail.slice(0, 140)}`);
    }
  } catch (err) {
    failures++;
    const reason = err?.name === "TimeoutError" ? `no answer in ${timeoutSeconds}s` : err?.message ?? String(err);
    console.error(`${stamp()}  tick error: ${reason}`);
  } finally {
    inFlight--;
  }
}

console.log(
  `worker → ${appUrl}/api/v1/jobs/run every ${interval}s, up to ${concurrency} in flight (ctrl-c to stop)`,
);

if (once) {
  await tick();
  process.exit(failures ? 1 : 0);
}

while (running) {
  if (inFlight < concurrency) void tick();

  const stalledFor = Date.now() - lastSuccess;
  if (stalledFor > 120_000 && Date.now() - lastStallWarning > 60_000) {
    lastStallWarning = Date.now();
    console.error(
      `${stamp()}  WARNING: no tick has completed for ${Math.round(stalledFor / 1000)}s ` +
        `(${inFlight} in flight). Schedules — calendar dispatch included — are not running.`,
    );
  }

  // Back off while the server is unreachable: 10 s, 20 s, 40 s … capped at a minute.
  const backoff = failures ? Math.min(60, interval * 2 ** Math.min(failures - 1, 3)) : interval;
  await new Promise((r) => setTimeout(r, backoff * 1000));
}

while (inFlight > 0) await new Promise((r) => setTimeout(r, 250));
