import "server-only";
import { createHash } from "node:crypto";
import { withService, withServiceTx } from "../db";
import { enqueue, idempotencyKey, QUEUES } from "../jobs";
import { BUCKETS, getObject, objectKey, objectLocation, putObject, removeObjects, signRead } from "../storage";
import { extractWindowsAt, MediaError } from "../media";
import { AsrError } from "../adapters/asr";
import { ProblemError, problem } from "../problem";
import { errorFields, log, redactString } from "../log";
import { isUlid } from "../crypto";
import { adapterFor, batchEngines, storedEngines, STORED_LIVE, STORED_RECOGNISER, type EngineSpec } from "./engines";
import { pickWindows, textInWindow } from "./windows";
import { cer, latinTerms, similarity, wer } from "./scoring";

/**
 * The recogniser bake-off. docs/runbooks.md
 *
 * An operator names an owner (or meetings); each recent finished Hebrew
 * meeting with a stored recording gets a job on ops.asr_bakeoff that
 *
 *   1. picks `windows_per_meeting` stretches of about `window_seconds` where
 *      the stored transcript says people talk (windows.ts),
 *   2. cuts them from the canonical recording with ffmpeg, inside this
 *      deployment, into the private exports bucket under the meeting's own
 *      prefix,
 *   3. records the meeting's stored texts for the same stretch (engines.ts:
 *      the live transcript, and the recogniser's when that was kept), and
 *   4. queues one job per window that runs every configured batch engine on
 *      the same audio and stores each text, latency and estimated cost.
 *
 * A window job only runs the engines that have no output yet, so a retry
 * after a cut-off run finishes the work instead of paying for it twice. An
 * engine that fails — OpenAI's 429 for an account out of credit, a vendor
 * refusing Hebrew — is stored as an error with its status and code, and the
 * rest go on.
 *
 * Nothing leaves production but the audio sent to the engines themselves.
 * The review page (/ops/asr-bakeoff/[run]) and the report read it back behind
 * CRON_SECRET; maintenance.diagnostics_purge deletes runs, windows, audio and
 * texts at expires_at (default 14 days).
 */

export interface StartInput {
  ownerEmail?: string;
  sessionIds?: string[];
  limit: number;
  windowSeconds: number;
  windowsPerMeeting: number;
  /** Engine ids ("openai:whisper-1") or vendors ("openai") to keep; all configured when absent. */
  engines?: string[];
  retentionDays: number;
  createdBy: string;
}

interface SessionPick {
  id: string;
  workspace_id: string;
  duration_seconds: number | null;
  source: string;
  started_at: Date | null;
}

/** Engines of a new run: the configured batch engines (filtered as asked) and the stored entries. */
export function runEngines(filter?: string[]): EngineSpec[] {
  const wanted = (filter ?? []).map((f) => f.trim().toLowerCase()).filter(Boolean);
  const batch = batchEngines().filter((e) => !wanted.length || wanted.includes(e.id.toLowerCase()) || wanted.includes(e.vendor));
  return [...batch, ...storedEngines()];
}

/**
 * Past transcription, whatever happened after: the bake-off needs the audio and
 * the stored transcript, not a summary. "ready" alone matched nothing on
 * 15 October — every recent meeting's summary had failed (the LLM account was
 * out of credit), leaving them transcribed, summarising or failed.
 */
const TRANSCRIBED = "status in ('transcribed','summarising','ready','failed')";

export async function startBakeoff(input: StartInput): Promise<{
  run_id: string;
  expires_at: string;
  meetings: { session_id: string; duration_seconds: number | null; source: string; started_at: string | null }[];
  engines: EngineSpec[];
}> {
  let sessions: SessionPick[];
  let ownerId: string | null = null;
  if (input.sessionIds?.length) {
    // Tenant predicate: the sessions named by the operator, by primary key.
    sessions = await withService(async (db) => (await db.query<SessionPick>(
      `select id, workspace_id, duration_seconds, source, started_at from app.sessions
        where id = any($1::char(26)[]) and deleted_at is null and ${TRANSCRIBED}
          and canonical_key is not null and media_expired_at is null
        order by coalesce(ended_at, created_at) desc`,
      [input.sessionIds],
    )).rows);
  } else {
    // tenancy: exempt — operator lookup of one account by its email, to find its meetings below.
    const owner = await withService((db) =>
      db.maybe<{ id: string }>("select id from app.users where email = $1 and deleted_at is null", [input.ownerEmail]),
    );
    if (!owner) throw problem.notFound("account with that email");
    ownerId = owner.id;
    // Tenant predicate: owner_user_id = the account just looked up.
    sessions = await withService(async (db) => (await db.query<SessionPick>(
      `select id, workspace_id, duration_seconds, source, started_at from app.sessions
        where owner_user_id = $1 and deleted_at is null and ${TRANSCRIBED} and language = 'he'
          and canonical_key is not null and media_expired_at is null
          and coalesce(duration_seconds, 0) >= $2
        order by (source = 'bot') desc, coalesce(ended_at, created_at) desc
        limit $3`,
      [owner.id, input.windowSeconds, input.limit],
    )).rows);
  }
  if (!sessions.length) {
    // Why nothing matched, so the operator is not left guessing: the owner's
    // meetings counted by status, and how many fell to each other condition.
    const why = ownerId
      ? // Tenant predicate: owner_user_id = the account looked up above.
        await withService(async (db) => (await db.query<{ status: string; total: number; no_audio: number; not_hebrew: number; too_short: number }>(
          `select status::text as status, count(*)::int as total,
                  count(*) filter (where canonical_key is null or media_expired_at is not null)::int as no_audio,
                  count(*) filter (where language <> 'he')::int as not_hebrew,
                  count(*) filter (where coalesce(duration_seconds, 0) < $2)::int as too_short
             from app.sessions where owner_user_id = $1 and deleted_at is null
            group by status order by total desc`,
          [ownerId, input.windowSeconds],
        )).rows)
      : [];
    throw problem.conflict("No transcribed Hebrew meeting with a stored recording matched.", {
      hint: "status transcribed/summarising/ready/failed, language he, canonical audio kept, long enough for one window",
      owner_meetings: why,
    });
  }

  const engines = runEngines(input.engines);
  const expires = new Date(Date.now() + input.retentionDays * 86_400_000);
  // Tenant predicate: the run's meeting rows carry each session's own workspace id.
  const runId = await withServiceTx(async (db) => {
    const run = await db.one<{ id: string }>(
      `insert into app.ops_asr_bakeoffs (params, engines, created_by, expires_at)
       values ($1, $2, $3, $4) returning id`,
      [
        JSON.stringify({
          owner_email: input.ownerEmail ?? null, session_ids: input.sessionIds ?? null, limit: input.limit,
          window_seconds: input.windowSeconds, windows_per_meeting: input.windowsPerMeeting, retention_days: input.retentionDays,
        }),
        JSON.stringify(engines),
        input.createdBy,
        expires.toISOString(),
      ],
    );
    for (const s of sessions) {
      await db.query(
        "insert into app.ops_asr_bakeoff_meetings (run_id, session_id, workspace_id) values ($1, $2, $3) on conflict do nothing",
        [run.id, s.id, s.workspace_id],
      );
      await enqueue(db, QUEUES.opsAsrBakeoff, { run_id: run.id, session_id: s.id, workspace_id: s.workspace_id }, {
        key: idempotencyKey(QUEUES.opsAsrBakeoff, [run.id, s.id, "cut"]),
      });
    }
    return run.id;
  });
  return {
    run_id: runId,
    expires_at: expires.toISOString(),
    meetings: sessions.map((s) => ({
      session_id: s.id, duration_seconds: s.duration_seconds, source: s.source,
      started_at: s.started_at ? new Date(s.started_at).toISOString() : null,
    })),
    engines,
  };
}

// ---------------------------------------------------------------------------
// The job
// ---------------------------------------------------------------------------

interface RunRow {
  id: string;
  params: { window_seconds?: number; windows_per_meeting?: number };
  engines: EngineSpec[];
  expires_at: Date;
  revealed_at: Date | null;
}

async function readRun(runId: string): Promise<RunRow | null> {
  // tenancy: exempt — an operator bake-off run by id; it spans the meetings it names.
  return withService((db) =>
    db.maybe<RunRow>("select id, params, engines, expires_at, revealed_at from app.ops_asr_bakeoffs where id = $1 and expires_at > now()", [runId]),
  );
}

async function setMeeting(runId: string, sessionId: string, status: string, detail: string | null = null): Promise<void> {
  // Tenant predicate: one meeting row of one run, by its key.
  await withService((db) =>
    db.query(
      "update app.ops_asr_bakeoff_meetings set status = $3, detail = $4, updated_at = now() where run_id = $1 and session_id = $2",
      [runId, sessionId, status, detail?.slice(0, 500) ?? null],
    ),
  );
}

interface StoredText {
  status: "ok" | "empty" | "skipped";
  text: string | null;
  detail: string;
}

/** The meeting's own texts for one window: the live transcript and the recogniser's, where each was kept. */
function storedTexts(
  session: { source: string; transcript_provenance: Record<string, unknown> | null },
  utterances: { start_ms: number; end_ms: number; text: string }[],
  provider: { provider: string | null; segments: { start_ms: number; end_ms: number; text: string }[] } | null,
  window: { start_ms: number; end_ms: number },
): Record<string, StoredText> {
  const source = typeof session.transcript_provenance?.source === "string" ? session.transcript_provenance.source : null;
  const fromUtterances = (detail: string): StoredText => {
    const text = textInWindow(utterances, window.start_ms, window.end_ms);
    return { status: text ? "ok" : "empty", text: text || null, detail };
  };
  const out: Record<string, StoredText> = {};
  if (source === "provider_transcript") {
    out[STORED_LIVE] = fromUtterances(
      `${provider?.provider ?? "bot provider"} live transcript as stored (the record), timed by the recogniser; ` +
      "stretches the provider dropped are filled from the recogniser",
    );
    out[STORED_RECOGNISER] = { status: "skipped", text: null, detail: "not kept: the live transcript is this meeting's record" };
  } else {
    const model = typeof session.transcript_provenance?.recogniser === "string" ? session.transcript_provenance.recogniser : "recogniser";
    out[STORED_RECOGNISER] = fromUtterances(`${model} transcript as stored (the record)`);
    if (provider?.segments.length) {
      const text = textInWindow(provider.segments, window.start_ms, window.end_ms);
      out[STORED_LIVE] = {
        status: text ? "ok" : "empty",
        text: text || null,
        detail: `${provider.provider ?? "bot provider"} live transcript by its own times, which can lag the speech`,
      };
    } else {
      out[STORED_LIVE] = {
        status: "skipped", text: null,
        detail: session.source === "bot" ? "no live transcript was stored" : `not a bot meeting (${session.source})`,
      };
    }
  }
  return out;
}

/** Step one for a meeting: choose and cut its windows, store its own texts, queue the engines. */
export async function cutMeeting(payload: { run_id: string; session_id: string; workspace_id: string }): Promise<unknown> {
  const run = await readRun(payload.run_id);
  if (!run) return { skipped: "run_gone" };
  // Tenant predicate: the session and workspace named in the job payload.
  const session = await withService((db) =>
    db.maybe<{
      id: string; workspace_id: string; language: string; source: string; canonical_key: string | null;
      duration_seconds: number | null; transcript_provenance: Record<string, unknown> | null; provider_transcript_key: string | null;
    }>(
      `select id, workspace_id, language, source, canonical_key, duration_seconds, transcript_provenance, provider_transcript_key
         from app.sessions
        where id = $1 and workspace_id = $2 and deleted_at is null and media_expired_at is null`,
      [payload.session_id, payload.workspace_id],
    ),
  );
  if (!session?.canonical_key) {
    await setMeeting(run.id, payload.session_id, "failed", "the recording is no longer stored");
    return { failed: "no_recording" };
  }
  // Tenant predicate: the session's own utterances, by session and workspace.
  const utterances = await withService(async (db) => (await db.query<{ start_ms: number; end_ms: number; text: string }>(
    "select start_ms, end_ms, text from app.utterances where session_id = $1 and workspace_id = $2 order by seq",
    [session.id, session.workspace_id],
  )).rows);
  const durationMs = (session.duration_seconds ?? 0) * 1000 || Math.max(0, ...utterances.map((u) => u.end_ms));
  const windowMs = (run.params.window_seconds ?? 180) * 1000;
  const picked = pickWindows(utterances, durationMs, windowMs, run.params.windows_per_meeting ?? 3);
  if (!picked.length) {
    await setMeeting(run.id, session.id, "failed", "no stored speech to choose windows from");
    return { failed: "no_speech" };
  }
  await setMeeting(run.id, session.id, "cutting");

  let provider: { provider: string | null; segments: { start_ms: number; end_ms: number; text: string }[] } | null = null;
  if (session.provider_transcript_key) {
    try {
      const snapshot = JSON.parse((await getObject(BUCKETS.raw, session.provider_transcript_key)).toString("utf8")) as {
        provider?: string; segments?: { start_ms: number; end_ms: number; text: string }[];
      };
      provider = { provider: snapshot.provider ?? null, segments: Array.isArray(snapshot.segments) ? snapshot.segments : [] };
    } catch {
      provider = null;
    }
  }

  let audio;
  try {
    audio = await extractWindowsAt(await objectLocation(BUCKETS.canonical, session.canonical_key, 1800), picked);
  } catch (err) {
    if (err instanceof MediaError && err.code !== "transcoder_missing") {
      await setMeeting(run.id, session.id, "failed", `cutting the windows failed (${err.code})`);
      return { failed: err.code };
    }
    throw err;
  }
  const keys: string[] = [];
  for (let i = 0; i < picked.length; i++) {
    const key = objectKey(session.workspace_id, session.id, `bakeoff-${run.id}-w${i + 1}`, "flac");
    await putObject(BUCKETS.exports, key, audio[i].body, audio[i].mime);
    keys.push(key);
  }

  const batch = run.engines.filter((e) => e.kind === "batch");
  // Tenant predicate: windows, outputs and the meeting row all carry this session and its workspace.
  const windowIds = await withServiceTx(async (db) => {
    const ids: string[] = [];
    for (let i = 0; i < picked.length; i++) {
      const w = picked[i];
      const row = await db.one<{ id: string }>(
        `insert into app.ops_asr_bakeoff_windows
           (run_id, session_id, workspace_id, seq, start_ms, end_ms, speech_ratio, audio_key, expires_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         on conflict (run_id, session_id, seq) do update set audio_key = excluded.audio_key
         returning id`,
        [run.id, session.id, session.workspace_id, i + 1, w.start_ms, w.end_ms, w.speech_ratio, keys[i], new Date(run.expires_at).toISOString()],
      );
      ids.push(row.id);
      for (const [engine, stored] of Object.entries(storedTexts(session, utterances, provider, w))) {
        await db.query(
          `insert into app.ops_asr_bakeoff_outputs (window_id, engine, status, text, detail, audio_seconds)
           values ($1, $2, $3, $4, $5, $6) on conflict (window_id, engine) do nothing`,
          [row.id, engine, stored.status, stored.text, stored.detail, (w.end_ms - w.start_ms) / 1000],
        );
      }
      if (batch.length) {
        await enqueue(db, QUEUES.opsAsrBakeoff, { run_id: run.id, window_id: row.id, session_id: session.id, workspace_id: session.workspace_id }, {
          key: idempotencyKey(QUEUES.opsAsrBakeoff, [run.id, row.id, "engines"]),
        });
      }
    }
    await db.query(
      "update app.ops_asr_bakeoff_meetings set status = $3, detail = null, updated_at = now() where run_id = $1 and session_id = $2",
      [run.id, session.id, batch.length ? "transcribing" : "done"],
    );
    return ids;
  });
  return { windows: windowIds.length, engines: batch.length };
}

/** How long one engine is given on one window before it is recorded as timed out. */
const ENGINE_TIMEOUT_MS = 170_000;

function timeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => {
      timer = setTimeout(() => reject(new AsrError("asr_timeout", `no answer within ${Math.round(ms / 1000)} s`, true)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/** An engine's failure as a stored outcome: status and provider code, never the provider's words. */
export function outcomeOf(err: unknown): { status: "empty" | "error" | "skipped"; detail: string } {
  if (err instanceof AsrError && err.code === "media_empty") return { status: "empty", detail: "the engine heard no speech" };
  if (err instanceof ProblemError && err.code === "not_configured") return { status: "skipped", detail: err.message };
  const message = redactString(err instanceof Error ? err.message : String(err)).slice(0, 300);
  // OpenAI answers an account without credit with 429 insufficient_quota (also seen as credit_balance_exhausted).
  const noCredit = /insufficient_quota|credit_balance|billing_hard_limit|quota_exceeded|402/i.test(message);
  return { status: "error", detail: noCredit ? `${message} — the account has no credit left` : message };
}

/** Step two: every engine without an output for one window, on the same audio. */
export async function runWindow(payload: { run_id: string; window_id: string; session_id: string; workspace_id: string }): Promise<unknown> {
  const run = await readRun(payload.run_id);
  if (!run) return { skipped: "run_gone" };
  // Tenant predicate: one window of this run, by id, with its session and workspace.
  const window = await withService((db) =>
    db.maybe<{ id: string; session_id: string; workspace_id: string; start_ms: number; end_ms: number; audio_key: string | null; language: string | null }>(
      `select w.id, w.session_id, w.workspace_id, w.start_ms, w.end_ms, w.audio_key, s.language
         from app.ops_asr_bakeoff_windows w
         join app.sessions s on s.id = w.session_id and s.workspace_id = w.workspace_id
        where w.id = $1 and w.run_id = $2 and w.workspace_id = $3`,
      [payload.window_id, run.id, payload.workspace_id],
    ),
  );
  if (!window?.audio_key) return { skipped: "window_gone" };
  // Tenant predicate: outputs of the window just read.
  const done = new Set(await withService(async (db) => (await db.query<{ engine: string }>(
    "select engine from app.ops_asr_bakeoff_outputs where window_id = $1", [window.id],
  )).rows.map((r) => r.engine)));
  const todo = run.engines.filter((e) => e.kind === "batch" && !done.has(e.id));
  if (todo.length) {
    const audio = await getObject(BUCKETS.exports, window.audio_key);
    const seconds = (window.end_ms - window.start_ms) / 1000;
    const results = await Promise.all(todo.map(async (engine) => {
      const started = Date.now();
      try {
        const result = await timeout(adapterFor(engine).transcribe(audio, {
          language: window.language ?? "he", filename: "window.flac", mime: "audio/flac", diarize: false,
        }), ENGINE_TIMEOUT_MS);
        const text = result.segments.map((s) => s.text).join(" ").trim();
        return { engine, status: text ? "ok" : "empty", text: text || null, detail: result.model, latency: Date.now() - started };
      } catch (err) {
        return { engine, ...outcomeOf(err), text: null, latency: Date.now() - started };
      }
    }));
    // Tenant predicate: outputs of the window read above.
    await withService(async (db) => {
      for (const r of results) {
        // Billed audio only: a refused or skipped request costs nothing.
        const billed = r.status === "ok" || r.status === "empty";
        const cost = billed && r.engine.usd_per_minute !== null ? (r.engine.usd_per_minute * seconds) / 60 : null;
        await db.query(
          `insert into app.ops_asr_bakeoff_outputs (window_id, engine, status, text, detail, latency_ms, audio_seconds, cost_usd)
           values ($1, $2, $3, $4, $5, $6, $7, $8) on conflict (window_id, engine) do nothing`,
          [window.id, r.engine.id, r.status, r.text, r.detail, r.latency, seconds, cost === null ? null : cost.toFixed(5)],
        );
      }
    });
  }
  // The meeting is done when each of its windows has every engine's output.
  // Tenant predicate: one meeting of this run, by run and session.
  await withService((db) =>
    db.query(
      `update app.ops_asr_bakeoff_meetings m set status = 'done', updated_at = now()
        where m.run_id = $1 and m.session_id = $2 and m.status = 'transcribing'
          and not exists (
            select 1 from app.ops_asr_bakeoff_windows w
             cross join jsonb_array_elements($3::jsonb) e
             where w.run_id = m.run_id and w.session_id = m.session_id
               and not exists (select 1 from app.ops_asr_bakeoff_outputs o where o.window_id = w.id and o.engine = e->>'id'))`,
      [run.id, window.session_id, JSON.stringify(run.engines.filter((e) => e.kind === "batch"))],
    ),
  );
  return { window_id: window.id, ran: todo.map((e) => e.id) };
}

/** A bake-off job that ran out of attempts: its meeting says so, rather than spinning. */
export async function bakeoffDeadLetter(payload: { run_id?: unknown; session_id?: unknown }, err: unknown): Promise<void> {
  if (!isUlid(payload.run_id) || !isUlid(payload.session_id)) return;
  await setMeeting(payload.run_id, payload.session_id, "failed", outcomeOf(err).detail);
}

// ---------------------------------------------------------------------------
// Blind labels, the report, ratings, references
// ---------------------------------------------------------------------------

/**
 * Each engine's letter in one window: the run's engines in an order fixed by
 * a hash of window and engine, so a window's letters never move while outputs
 * arrive, and differ from window to window.
 */
export function blindLabels(windowId: string, engineIds: string[]): Map<string, string> {
  const order = [...engineIds].sort((a, b) => {
    const ha = createHash("sha256").update(`${windowId}|${a}`).digest("hex");
    const hb = createHash("sha256").update(`${windowId}|${b}`).digest("hex");
    return ha < hb ? -1 : ha > hb ? 1 : 0;
  });
  return new Map(order.map((id, i) => [id, i < 26 ? String.fromCharCode(65 + i) : `Z${i - 25}`]));
}

interface WindowRow {
  id: string;
  session_id: string;
  seq: number;
  start_ms: number;
  end_ms: number;
  speech_ratio: number | null;
  audio_key: string | null;
  reference_text: string | null;
  started_at: Date | null;
}

interface OutputRow {
  window_id: string;
  engine: string;
  status: string;
  text: string | null;
  detail: string | null;
  latency_ms: number | null;
  cost_usd: string | null;
}

interface RatingRow {
  window_id: string;
  engine: string;
  rater: string;
  rating: number | null;
  best: boolean;
  after_reveal: boolean;
}

async function readAll(runId: string) {
  // tenancy: exempt — an operator bake-off report; every row is this run's.
  return withService(async (db) => ({
    meetings: (await db.query<{ session_id: string; status: string; detail: string | null; updated_at: Date }>(
      "select session_id, status, detail, updated_at from app.ops_asr_bakeoff_meetings where run_id = $1 order by session_id", [runId],
    )).rows,
    windows: (await db.query<WindowRow>(
      `select w.id, w.session_id, w.seq, w.start_ms, w.end_ms, w.speech_ratio, w.audio_key, w.reference_text, s.started_at
         from app.ops_asr_bakeoff_windows w join app.sessions s on s.id = w.session_id
        where w.run_id = $1 order by s.started_at desc nulls last, w.session_id, w.seq`, [runId],
    )).rows,
    outputs: (await db.query<OutputRow>(
      `select o.window_id, o.engine, o.status, o.text, o.detail, o.latency_ms, o.cost_usd::text as cost_usd
         from app.ops_asr_bakeoff_outputs o join app.ops_asr_bakeoff_windows w on w.id = o.window_id
        where w.run_id = $1`, [runId],
    )).rows,
    ratings: (await db.query<RatingRow>(
      `select r.window_id, r.engine, r.rater, r.rating, r.best, r.after_reveal
         from app.ops_asr_bakeoff_ratings r join app.ops_asr_bakeoff_windows w on w.id = r.window_id
        where w.run_id = $1`, [runId],
    )).rows,
  }));
}

const mean = (values: number[]) => (values.length ? Math.round((values.reduce((a, b) => a + b, 0) / values.length) * 1000) / 1000 : null);

export async function bakeoffReport(runId: string, options: { reveal: boolean }): Promise<Record<string, unknown>> {
  const run = await readRun(runId);
  if (!run) throw problem.notFound("bake-off run");
  if (options.reveal && !run.revealed_at) {
    // tenancy: exempt — marks one operator run as revealed, by id.
    await withService((db) => db.query("update app.ops_asr_bakeoffs set revealed_at = now() where id = $1 and revealed_at is null", [runId]));
  }
  const { meetings, windows, outputs, ratings } = await readAll(runId);
  const specs = new Map(run.engines.map((e) => [e.id, e]));
  const engineIds = run.engines.map((e) => e.id);

  const windowsOut = await Promise.all(windows.map(async (w) => {
    const labels = blindLabels(w.id, engineIds);
    const mine = outputs.filter((o) => o.window_id === w.id);
    const shown = mine
      .filter((o) => options.reveal || o.status === "ok" || o.status === "empty")
      .map((o) => {
        const spec = specs.get(o.engine);
        const base = { label: labels.get(o.engine) ?? "?", status: o.status, text: o.text };
        return options.reveal
          ? {
              ...base, engine: o.engine, engine_label: spec?.label ?? o.engine, vendor: spec?.vendor ?? null,
              new_processor: spec?.new_processor ?? false, detail: o.detail, latency_ms: o.latency_ms,
              cost_usd: o.cost_usd === null ? null : Number(o.cost_usd),
            }
          : base;
      })
      .sort((a, b) => a.label.localeCompare(b.label));
    const byLabel: Record<string, { rater: string; rating: number | null; best: boolean; after_reveal: boolean }[]> = {};
    for (const r of ratings.filter((r) => r.window_id === w.id)) {
      const label = labels.get(r.engine) ?? "?";
      (byLabel[label] ??= []).push({ rater: r.rater, rating: r.rating, best: r.best, after_reveal: r.after_reveal });
    }
    const entry: Record<string, unknown> = {
      id: w.id,
      session_id: w.session_id,
      meeting_started_at: w.started_at ? new Date(w.started_at).toISOString() : null,
      seq: w.seq,
      start_ms: w.start_ms,
      end_ms: w.end_ms,
      speech_ratio: w.speech_ratio,
      // Short-lived: long enough to listen to the window, stale soon after.
      audio_url: w.audio_key
        ? await signRead(BUCKETS.exports, w.audio_key, 600).catch((err: unknown) => {
            log.warn("bake-off audio url not signed", { window_id: w.id, err: errorFields(err) });
            return null;
          })
        : null,
      reference_text: w.reference_text,
      outputs: shown,
      ratings: byLabel,
    };
    if (options.reveal) entry.metrics = windowMetrics(mine, w.reference_text);
    return entry;
  }));

  const report: Record<string, unknown> = {
    run_id: run.id,
    params: run.params,
    expires_at: new Date(run.expires_at).toISOString(),
    revealed: options.reveal || !!run.revealed_at,
    meetings,
    windows: windowsOut,
  };
  if (options.reveal) {
    report.engines = run.engines;
    report.summary = engineSummary(run.engines, windows, outputs, ratings);
    report.notes = [
      "Costs are list-price estimates per audio minute.",
      "WER/CER are scored after Hebrew normalisation (niqqud, final letters, geresh, punctuation) and only where a reference was saved.",
      "Stored live text cannot be re-run: a realtime model is compared only through the meetings it transcribed.",
    ];
  }
  return report;
}

function usable(o: OutputRow): boolean {
  return o.status === "ok" || o.status === "empty";
}

function windowMetrics(outputs: OutputRow[], reference: string | null) {
  const ok = outputs.filter(usable);
  const pairs: { a: string; b: string; word: number; char: number }[] = [];
  for (let i = 0; i < ok.length; i++) {
    for (let j = i + 1; j < ok.length; j++) {
      pairs.push({
        a: ok[i].engine, b: ok[j].engine,
        word: similarity(ok[i].text ?? "", ok[j].text ?? "", "word"),
        char: similarity(ok[i].text ?? "", ok[j].text ?? "", "char"),
      });
    }
  }
  const scores = reference
    ? ok.map((o) => ({
        engine: o.engine,
        wer: wer(reference, o.text ?? ""),
        cer: cer(reference, o.text ?? ""),
        latin: latinTerms(reference, o.text ?? ""),
      }))
    : null;
  return { similarity: pairs, reference_scores: scores };
}

function engineSummary(engines: EngineSpec[], windows: WindowRow[], outputs: OutputRow[], ratings: RatingRow[]) {
  return engines.map((engine) => {
    const mine = outputs.filter((o) => o.engine === engine.id);
    const ok = mine.filter(usable);
    const theirs = ratings.filter((r) => r.engine === engine.id && !r.after_reveal);
    let werEdits = 0, werUnits = 0, cerEdits = 0, cerUnits = 0, latinWanted = 0, latinMatched = 0;
    const sims: number[] = [];
    for (const o of ok) {
      const w = windows.find((x) => x.id === o.window_id);
      if (w?.reference_text) {
        const a = wer(w.reference_text, o.text ?? "");
        const c = cer(w.reference_text, o.text ?? "");
        const l = latinTerms(w.reference_text, o.text ?? "");
        werEdits += a.edits; werUnits += a.reference_units;
        cerEdits += c.edits; cerUnits += c.reference_units;
        latinWanted += l.reference_terms; latinMatched += l.matched;
      }
      for (const other of outputs.filter((x) => x.window_id === o.window_id && x.engine !== engine.id && usable(x))) {
        sims.push(similarity(o.text ?? "", other.text ?? "", "word"));
      }
    }
    const errors = [...new Set(mine.filter((o) => o.status === "error").map((o) => o.detail ?? "error"))].slice(0, 3);
    return {
      engine: engine.id,
      label: engine.label,
      vendor: engine.vendor,
      kind: engine.kind,
      new_processor: engine.new_processor,
      windows_ok: ok.length,
      windows_failed: mine.filter((o) => o.status === "error").length,
      windows_skipped: mine.filter((o) => o.status === "skipped").length,
      errors,
      mean_rating: mean(theirs.map((r) => r.rating).filter((r): r is number => r !== null)),
      ratings: theirs.filter((r) => r.rating !== null).length,
      best_picks: theirs.filter((r) => r.best).length,
      wer: werUnits ? Math.round((werEdits / werUnits) * 10_000) / 10_000 : null,
      cer: cerUnits ? Math.round((cerEdits / cerUnits) * 10_000) / 10_000 : null,
      reference_words: werUnits,
      latin_recall: latinWanted ? Math.round((latinMatched / latinWanted) * 1000) / 1000 : null,
      latin_terms: latinWanted,
      mean_word_similarity_to_others: mean(sims),
      mean_latency_ms: mean(mine.map((o) => o.latency_ms).filter((n): n is number => n !== null)),
      cost_usd: Math.round(mine.reduce((sum, o) => sum + (o.cost_usd === null ? 0 : Number(o.cost_usd)), 0) * 10_000) / 10_000,
    };
  });
}

async function readWindowOf(runId: string, windowId: string): Promise<{ run: RunRow; windowId: string }> {
  const run = await readRun(runId);
  if (!run) throw problem.notFound("bake-off run");
  // tenancy: exempt — one window of an operator run, by id.
  const row = await withService((db) =>
    db.maybe<{ id: string }>("select id from app.ops_asr_bakeoff_windows where id = $1 and run_id = $2", [windowId, runId]),
  );
  if (!row) throw problem.notFound("window");
  return { run, windowId: row.id };
}

/** A reviewer's ratings for one window, by blind letter; mapped to engines here, never on the page. */
export async function saveRatings(
  runId: string,
  windowId: string,
  rater: string,
  given: Record<string, number | null>,
  best: string | null,
): Promise<{ saved: number }> {
  const { run } = await readWindowOf(runId, windowId);
  const labels = blindLabels(windowId, run.engines.map((e) => e.id));
  const byLetter = new Map([...labels].map(([engine, letter]) => [letter, engine]));
  for (const letter of [...Object.keys(given), ...(best ? [best] : [])]) {
    if (!byLetter.has(letter)) throw problem.validation(`No output ${letter} in this window.`, { field: "ratings" });
  }
  const engines = [...labels.keys()];
  const ratingOf = (engine: string) => {
    const value = given[labels.get(engine)!];
    return value === undefined ? null : value;
  };
  // tenancy: exempt — ratings of one window of an operator run.
  const res = await withService((db) =>
    db.query(
      `insert into app.ops_asr_bakeoff_ratings (window_id, engine, rater, rating, best, after_reveal)
       select $1::char(26), e.engine, $2::text, e.rating, e.best, $3::boolean
         from unnest($4::text[], $5::smallint[], $6::boolean[]) as e(engine, rating, best)
       on conflict (window_id, engine, rater) do update
          set rating = coalesce(excluded.rating, app.ops_asr_bakeoff_ratings.rating),
              best = excluded.best, after_reveal = excluded.after_reveal, updated_at = now()`,
      [
        windowId, rater, !!run.revealed_at, engines,
        engines.map(ratingOf),
        engines.map((e) => best !== null && labels.get(e) === best),
      ],
    ),
  );
  return { saved: res.rowCount };
}

/** The corrected text of one window, or null to remove it. */
export async function saveReference(runId: string, windowId: string, text: string | null): Promise<void> {
  await readWindowOf(runId, windowId);
  // tenancy: exempt — one window of an operator run, by id.
  await withService((db) =>
    db.query(
      "update app.ops_asr_bakeoff_windows set reference_text = $3, reference_at = case when $3::text is null then null else now() end where id = $1 and run_id = $2",
      [windowId, runId, text],
    ),
  );
}

export async function listBakeoffs(): Promise<Record<string, unknown>[]> {
  // tenancy: exempt — operator list of bake-off runs; counts only, no content.
  const rows = await withService((db) =>
    db.query(
      `select b.id, b.created_at, b.expires_at, b.revealed_at, b.params,
              jsonb_array_length(b.engines) as engines,
              (select count(*)::int from app.ops_asr_bakeoff_meetings m where m.run_id = b.id) as meetings,
              (select count(*)::int from app.ops_asr_bakeoff_meetings m where m.run_id = b.id and m.status = 'done') as meetings_done,
              (select count(*)::int from app.ops_asr_bakeoff_meetings m where m.run_id = b.id and m.status = 'failed') as meetings_failed,
              (select count(*)::int from app.ops_asr_bakeoff_windows w where w.run_id = b.id) as windows
         from app.ops_asr_bakeoffs b where b.expires_at > now() order by b.created_at desc limit 50`,
    ),
  );
  return rows.rows;
}

/** Runs past their retention: window audio first, then the rows (outputs and ratings cascade). */
export async function purgeBakeoffs(): Promise<{ runs: number; objects: number }> {
  // tenancy: exempt — retention sweep over operator bake-off runs; rows expire by time alone.
  const due = await withService(async (db) => (await db.query<{ id: string }>(
    "select id from app.ops_asr_bakeoffs where expires_at <= now() order by expires_at limit 20",
  )).rows);
  let objects = 0;
  for (const run of due) {
    // tenancy: exempt — the windows of one expired run, by run id.
    const keys = await withService(async (db) => (await db.query<{ audio_key: string }>(
      "select audio_key from app.ops_asr_bakeoff_windows where run_id = $1 and audio_key is not null", [run.id],
    )).rows.map((r) => r.audio_key));
    for (let i = 0; i < keys.length; i += 100) await removeObjects(BUCKETS.exports, keys.slice(i, i + 100));
    objects += keys.length;
    // tenancy: exempt — deletes one expired operator run by id; its rows cascade.
    await withService((db) => db.query("delete from app.ops_asr_bakeoffs where id = $1", [run.id]));
  }
  return { runs: due.length, objects };
}
