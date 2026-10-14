#!/usr/bin/env node
/**
 * Operator commands for the §24 runbooks (docs/runbooks.md).
 *
 * Reads by default. Anything that changes state says what it is about to do
 * and does nothing without --yes.
 *
 *   node scripts/ops.mjs queues
 *   node scripts/ops.mjs dead [--queue asr.batch] [--limit 50]
 *   node scripts/ops.mjs replay <dead-id>... [--yes]
 *   node scripts/ops.mjs replay --queue asr.batch [--yes]
 *   node scripts/ops.mjs stuck [--minutes 30]
 *   node scripts/ops.mjs ledger <workspace-id> [YYYY-MM]
 *   node scripts/ops.mjs adjust <workspace-id> <seconds> "<note>" [--yes]
 *   node scripts/ops.mjs deliveries <session-id>
 *   node scripts/ops.mjs pause-deliveries <workspace-id> "<reason>" [--yes]
 *   node scripts/ops.mjs resume-deliveries <workspace-id> [--yes]
 *   node scripts/ops.mjs flags <workspace-id>
 *   node scripts/ops.mjs flag <workspace-id> <flag> on|off|default [--note "<why>"] [--yes]
 *   node scripts/ops.mjs retention <workspace-id>
 *   node scripts/ops.mjs rotate-keys [--yes]
 *   node scripts/ops.mjs whatsapp-test <+phone> [--yes]
 *   node scripts/ops.mjs live-capture arm --owner <email> | --session <id> [--minutes 240] [--max 600] [--yes]
 *   node scripts/ops.mjs live-capture disarm --owner <email> | --session <id> | --id <capture-id> [--yes]
 *   node scripts/ops.mjs live-capture list | snapshots <session> | analyse <session> | raw <session> <seq>
 *   node scripts/ops.mjs asr-bakeoff start --owner <email> | --sessions <id,…> [--limit 3] [--window 180] [--windows 3] [--yes]
 *   node scripts/ops.mjs asr-bakeoff list | report <run> [--reveal]
 *
 * Replay and key rotation go through the running app (POST /api/v1/jobs/replay,
 * POST /api/v1/ops/rotate-keys, Bearer CRON_SECRET) rather than writing
 * jobs.queue here, so the per-queue retry policy and the KMS configuration
 * live in one place.
 */
import { readFile } from "node:fs/promises";
import os from "node:os";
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

const [command, ...rest] = process.argv.slice(2);
const flags = new Map();
const positional = [];
for (let i = 0; i < rest.length; i++) {
  if (rest[i].startsWith("--")) {
    const key = rest[i].slice(2);
    const next = rest[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      flags.set(key, next);
      i++;
    } else flags.set(key, true);
  } else positional.push(rest[i]);
}
const yes = flags.get("yes") === true;

const url = process.env.DATABASE_URL_WORKER || process.env.DATABASE_URL;
let pool = null;
function db() {
  pool ??= new pg.Pool({
    connectionString: url,
    ssl: url?.includes("supabase.") ? { rejectUnauthorized: false } : undefined,
    max: 1,
  });
  return pool;
}
const q = (sql, params = []) => db().query(sql, params).then((r) => r.rows);

function confirmOrExplain(action) {
  if (yes) return true;
  console.log(`\nWould ${action}.\nNothing changed. Re-run with --yes to do it.\n`);
  return false;
}

/** Calls an operator endpoint of the running app. */
async function app(pathname, body) {
  if (!process.env.CRON_SECRET) throw new Error("CRON_SECRET is not set; operator endpoints need it.");
  const base = (process.env.APP_URL ?? "http://localhost:3000") + "/api/v1";
  const res = await fetch(`${base}${pathname}`, {
    method: "POST",
    headers: { authorization: `Bearer ${process.env.CRON_SECRET}`, "content-type": "application/json" },
    body: JSON.stringify(body ?? {}),
  });
  const text = await res.text();
  console.log(res.status, text);
  if (!res.ok) process.exitCode = 1;
}

/** Any method; prints the JSON answer indented. For the diagnostics endpoints. */
async function call(method, pathname, body) {
  if (!process.env.CRON_SECRET) throw new Error("CRON_SECRET is not set; operator endpoints need it.");
  const base = (process.env.APP_URL ?? "http://localhost:3000") + "/api/v1";
  const res = await fetch(`${base}${pathname}`, {
    method,
    headers: { authorization: `Bearer ${process.env.CRON_SECRET}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  let shown = text;
  try {
    shown = JSON.stringify(JSON.parse(text), null, 2);
  } catch {}
  console.log(res.status, shown);
  if (!res.ok) process.exitCode = 1;
}

/** --owner <email> | --session <id>, as the diagnostics endpoints take them. */
function target() {
  const owner = flags.get("owner");
  const session = flags.get("session");
  if (typeof owner === "string") return { owner_email: owner };
  if (typeof session === "string") return { session_id: session };
  return null;
}

const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const FLAG = /^[a-z][a-z0-9_.]{1,62}$/;

const commands = {
  async queues() {
    const rows = await q(
      `select queue,
              count(*) filter (where locked_by is null and run_at <= now())::int as ready,
              count(*) filter (where locked_by is not null)::int as running,
              count(*) filter (where run_at > now())::int as scheduled,
              extract(epoch from now() - min(run_at) filter (where locked_by is null and run_at <= now()))::int as oldest_ready_s
         from jobs.queue group by queue order by queue`,
    );
    const [dead] = await q("select count(*)::int as n from jobs.dead where replayed_at is null");
    console.table(rows);
    console.log(`dead letters awaiting replay: ${dead.n}`);
  },

  async dead() {
    const limit = Number(flags.get("limit") ?? 50);
    const queue = flags.get("queue");
    const rows = await q(
      `select id, queue, attempts, died_at, left(coalesce(last_error, ''), 120) as last_error,
              payload->>'session_id' as session_id
         from jobs.dead
        where replayed_at is null and ($1::text is null or queue = $1)
        order by died_at desc limit $2`,
      [typeof queue === "string" ? queue : null, limit],
    );
    console.table(rows);
  },

  async replay() {
    const queue = flags.get("queue");
    const ids = positional.map(Number).filter(Number.isInteger);
    const targets = ids.length
      ? ids
      : typeof queue === "string"
        ? (await q("select id from jobs.dead where replayed_at is null and queue = $1 order by died_at", [queue])).map(
            (r) => Number(r.id),
          )
        : [];
    if (!targets.length) {
      console.log("Nothing to replay. Give dead-letter ids, or --queue <name>.");
      return;
    }
    if (!confirmOrExplain(`replay ${targets.length} dead letter(s): ${targets.slice(0, 20).join(", ")}${targets.length > 20 ? " …" : ""}`)) return;
    // In chunks of 500, the endpoint's per-request ceiling.
    for (let i = 0; i < targets.length; i += 500) await app("/jobs/replay", { ids: targets.slice(i, i + 500) });
  },

  async stuck() {
    const minutes = Number(flags.get("minutes") ?? 30);
    const rows = await q(
      `select status, count(*)::int as sessions, min(status_changed_at) as oldest
         from app.sessions
        where deleted_at is null
          and status not in ('ready','failed','cancelled','deleted','scheduled')
          and status_changed_at < now() - make_interval(mins => $1)
        group by status order by count(*) desc`,
      [minutes],
    );
    console.table(rows);
    const sample = await q(
      `select id, status, status_changed_at, failure_code, media_key is not null as has_media
         from app.sessions
        where deleted_at is null
          and status not in ('ready','failed','cancelled','deleted','scheduled')
          and status_changed_at < now() - make_interval(mins => $1)
        order by status_changed_at limit 20`,
      [minutes],
    );
    if (sample.length) console.table(sample);
  },

  async ledger() {
    const [workspace, period] = positional;
    if (!workspace) throw new Error("usage: ledger <workspace-id> [YYYY-MM]");
    const p = period ?? (await q("select app.quota_period() as p"))[0].p;
    const rows = await q(
      `select created_at, kind, seconds, session_id, hold_id, note
         from app.quota_ledger where workspace_id = $1 and period = $2 order by created_at, id`,
      [workspace, p],
    );
    let running = 0;
    console.table(rows.map((r) => ({ ...r, balance: (running += Number(r.seconds)) })));
    const byKind = await q(
      `select kind, count(*)::int as entries, sum(seconds)::bigint as seconds
         from app.quota_ledger where workspace_id = $1 and period = $2 group by kind order by kind`,
      [workspace, p],
    );
    console.table(byKind);
    console.log(`period ${p}: ${rows.length} entries, signed sum ${running}s`);
  },

  async adjust() {
    const [workspace, seconds, note] = positional;
    if (!workspace || !Number.isInteger(Number(seconds)) || !note) {
      throw new Error('usage: adjust <workspace-id> <signed-seconds> "<note>" [--yes]');
    }
    // §24: correct with an adjust entry and a note — never by editing history.
    if (!confirmOrExplain(`add an 'adjust' entry of ${seconds}s to ${workspace} for this period, noted "${note}"`)) return;
    const [row] = await q(
      `insert into app.quota_ledger (workspace_id, period, kind, seconds, note)
       values ($1, app.quota_period(), 'adjust', $2, $3) returning id, period`,
      [workspace, Number(seconds), note],
    );
    console.log("recorded", row);
  },

  async deliveries() {
    const [session] = positional;
    if (!session) throw new Error("usage: deliveries <session-id>");
    const rows = await q(
      `select created_at, channel, status, attempts, error_code, settled_at,
              case when channel = 'email' then recipient else '(encrypted)' end as recipient,
              idempotency_key
         from app.deliveries where session_id = $1 order by created_at`,
      [session],
    );
    console.table(rows);
  },

  async "pause-deliveries"() {
    const [workspace, reason] = positional;
    if (!workspace || !reason) throw new Error('usage: pause-deliveries <workspace-id> "<reason>" [--yes]');
    if (!confirmOrExplain(`hold every outbound summary for workspace ${workspace} (queued ones are suppressed)`)) return;
    await q("update app.workspaces set deliveries_paused_at = now(), deliveries_paused_reason = $2 where id = $1", [
      workspace,
      reason,
    ]);
    const suppressed = await q(
      "update app.deliveries set status = 'suppressed', error_code = 'workspace_paused' where workspace_id = $1 and status = 'queued' returning id",
      [workspace],
    );
    console.log(`paused; ${suppressed.length} queued deliveries suppressed`);
  },

  async "resume-deliveries"() {
    const [workspace] = positional;
    if (!workspace) throw new Error("usage: resume-deliveries <workspace-id> [--yes]");
    if (!confirmOrExplain(`resume outbound summaries for workspace ${workspace} (suppressed ones stay suppressed)`)) return;
    await q("update app.workspaces set deliveries_paused_at = null, deliveries_paused_reason = null where id = $1", [
      workspace,
    ]);
    console.log("resumed");
  },

  // --- feature flags, §22.3 ------------------------------------------------
  async flags() {
    const [workspace] = positional;
    if (!workspace || !ULID.test(workspace)) throw new Error("usage: flags <workspace-id>");
    const rows = await q(
      "select flag, enabled, note, updated_by, updated_at from app.feature_flags where workspace_id = $1 order by flag",
      [workspace],
    );
    if (!rows.length) console.log("No overrides: every flag is at its default (src/lib/server/flags.ts, FEATURE_FLAGS).");
    else console.table(rows);
  },

  async flag() {
    const [workspace, name, value] = positional;
    if (!workspace || !ULID.test(workspace) || !name || !FLAG.test(name) || !["on", "off", "default"].includes(value)) {
      throw new Error('usage: flag <workspace-id> <flag> on|off|default [--note "<why>"] [--yes]');
    }
    const note = typeof flags.get("note") === "string" ? flags.get("note") : null;
    const by = `ops.mjs:${os.userInfo().username}`;
    const action =
      value === "default"
        ? `remove the ${name} override for ${workspace} (back to its default)`
        : `set ${name} ${value.toUpperCase()} for workspace ${workspace}`;
    if (!confirmOrExplain(action)) return;
    if (value === "default") {
      await q("delete from app.feature_flags where workspace_id = $1 and flag = $2", [workspace, name]);
    } else {
      await q(
        `insert into app.feature_flags (workspace_id, flag, enabled, note, updated_by, updated_at)
         values ($1, $2, $3, $4, $5, now())
         on conflict (workspace_id, flag) do update
            set enabled = excluded.enabled, note = excluded.note,
                updated_by = excluded.updated_by, updated_at = now()`,
        [workspace, name, value === "on", note, by],
      );
    }
    // The trail records operator changes too (appendix 25.2).
    await q(
      `insert into app.audit_log (workspace_id, action, target_type, metadata)
       values ($1, 'feature_flag.changed', 'feature_flag', $2)`,
      [workspace, JSON.stringify({ flag: name, value, note, by })],
    );
    console.log(`${name}: ${value}. Running instances pick it up within 30 seconds.`);
  },

  // --- media retention, NFR-047 ---------------------------------------------
  async retention() {
    const [workspace] = positional;
    if (!workspace || !ULID.test(workspace)) throw new Error("usage: retention <workspace-id>");
    const [ws] = await q("select id, name, media_retention_days from app.workspaces where id = $1", [workspace]);
    if (!ws) throw new Error("no such workspace");
    const [counts] = await q(
      `select count(*) filter (where media_key is not null or canonical_key is not null or playback_key is not null)::int as holding_media,
              count(*) filter (where media_expired_at is not null)::int as media_expired,
              count(*) filter (where $2::int is not null and media_expired_at is null
                                 and status in ('ready','failed','cancelled')
                                 and (media_key is not null or canonical_key is not null or playback_key is not null)
                                 and coalesce(ended_at, created_at) < now() - make_interval(days => coalesce($2::int, 0)))::int as due
         from app.sessions where workspace_id = $1 and deleted_at is null`,
      [workspace, ws.media_retention_days],
    );
    console.table([{ ...ws, ...counts }]);
  },

  // --- key rotation, §4.5 ---------------------------------------------------
  async "rotate-keys"() {
    if (!confirmOrExplain("re-encrypt every stored secret not yet under the active KMS key (runs as a job; safe to repeat)")) return;
    await app("/ops/rotate-keys");
    console.log("Queued. The job's report is in the worker output and the audit log (keys.rotated).");
  },

  // --- WhatsApp delivery test -------------------------------------------------
  async "whatsapp-test"() {
    const [to] = positional;
    if (!to) throw new Error("usage: whatsapp-test <+phone> [--yes]");
    if (!confirmOrExplain(`send the meeting_summary WhatsApp template, filled with test text, to ${to}`)) return;
    await app("/ops/whatsapp-test", { to });
  },

  // --- Hebrew transcription diagnostics (docs/runbooks.md) -------------------
  // Everything runs inside the deployment; these print what it answers.
  async "live-capture"() {
    const [sub, session, seq] = positional;
    if (sub === "arm") {
      const who = target();
      if (!who) throw new Error("usage: live-capture arm --owner <email> | --session <id> [--minutes 240] [--max 600] [--days 14] [--yes]");
      const minutes = Number(flags.get("minutes") ?? 240);
      if (!confirmOrExplain(`keep Skribby's raw live snapshots for ${who.owner_email ?? who.session_id} for the next ${minutes} minutes`)) return;
      await call("POST", "/ops/live-capture", {
        ...who, minutes,
        max_snapshots: Number(flags.get("max") ?? 600),
        retention_days: Number(flags.get("days") ?? 14),
      });
    } else if (sub === "disarm") {
      const who = target() ?? (typeof flags.get("id") === "string" ? { capture_id: flags.get("id") } : null);
      if (!who) throw new Error("usage: live-capture disarm --owner <email> | --session <id> | --id <capture-id> [--yes]");
      if (!confirmOrExplain(`stop capturing for ${Object.values(who)[0]} (snapshots already kept stay until their retention)`)) return;
      await call("DELETE", "/ops/live-capture", who);
    } else if (sub === "list" || sub === undefined) {
      await call("GET", "/ops/live-capture");
    } else if (sub === "snapshots" && session) {
      await call("GET", `/ops/live-capture/${session}`);
    } else if (sub === "analyse" && session) {
      await call("GET", `/ops/live-capture/${session}/analysis?examples=${Number(flags.get("examples") ?? 5)}`);
    } else if (sub === "raw" && session && seq) {
      // Meeting content: printed, never written to a file here.
      await call("GET", `/ops/live-capture/${session}?seq=${Number(seq)}`);
    } else {
      throw new Error("usage: live-capture arm|disarm|list|snapshots <session>|analyse <session>|raw <session> <seq>");
    }
  },

  async "asr-bakeoff"() {
    const [sub, run] = positional;
    if (sub === "start") {
      const owner = flags.get("owner");
      const sessions = flags.get("sessions");
      if (typeof owner !== "string" && typeof sessions !== "string") {
        throw new Error("usage: asr-bakeoff start --owner <email> | --sessions <id,id> [--limit 3] [--window 180] [--windows 3] [--engines openai,deepgram] [--days 14] [--yes]");
      }
      const body = {
        ...(typeof owner === "string" ? { owner_email: owner } : { session_ids: sessions.split(",").map((s) => s.trim()) }),
        limit: Number(flags.get("limit") ?? 3),
        window_seconds: Number(flags.get("window") ?? 180),
        windows_per_meeting: Number(flags.get("windows") ?? 3),
        retention_days: Number(flags.get("days") ?? 14),
        ...(typeof flags.get("engines") === "string" ? { engines: flags.get("engines").split(",") } : {}),
      };
      if (!confirmOrExplain(
        `cut ${body.windows_per_meeting} window(s) of ${body.window_seconds} s from up to ${body.limit} meeting(s) of ${owner ?? sessions} ` +
        "and send them to every configured recogniser (the answer lists them; new data processors are marked)",
      )) return;
      await call("POST", "/ops/asr-bakeoff", body);
    } else if (sub === "list" || sub === undefined) {
      await call("GET", "/ops/asr-bakeoff");
    } else if (sub === "report" && run) {
      await call("GET", `/ops/asr-bakeoff/${run}${flags.get("reveal") === true ? "?reveal=1" : ""}`);
    } else {
      throw new Error("usage: asr-bakeoff start|list|report <run> [--reveal]");
    }
  },
};

try {
  const run = commands[command];
  if (!run) {
    console.log(`commands: ${Object.keys(commands).join(", ")}`);
    process.exitCode = 2;
  } else {
    await run();
  }
} catch (err) {
  console.error(err.message);
  process.exitCode = 1;
} finally {
  await pool?.end();
}
