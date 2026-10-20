import "server-only";
import { withService, withServiceTx, withUser, type Db } from "../db";
import { route, readJson, field, readPage, decodeCursor, paginate, clientIp } from "../http";
import { problem, ProblemError } from "../problem";
import { requireWriter } from "../auth";
import { audit } from "../audit";
import { drainSoon, enqueue, idempotencyKey, QUEUES } from "../jobs";
import { readPlan } from "../quota";
import { readSession, retrySession, transition, STATUSES, type SessionStatus } from "../sessions";
import { BUCKETS, getObject, signRead, storageDriverName } from "../storage";
import { SUMMARY_LENGTHS, SUMMARY_TEMPLATES, isSummaryLength, type SummaryLength } from "../prompts";
import { searchKey } from "../hebrew";
import { isUlid } from "../crypto";
import { normaliseTag } from "./organise";
import { VIEW_LEVEL_SQL, asViewLevel, readViewLevel, requireView, viewAllows } from "../sharing";

/**
 * Session endpoints. §16.2
 *
 * The four capture paths (bot dispatch, browser recording, file upload, and the
 * calendar's automatic dispatch) all create a row here and all converge on the
 * one state machine in sessions.ts. Nothing in this file knows how a meeting
 * was captured beyond choosing the first transition.
 */

// ---------------------------------------------------------------------------
// Serialisation. snake_case on the wire, matching the database, so there is no
// translation layer to get wrong. §16.1
// ---------------------------------------------------------------------------
const SESSION_COLUMNS = `
  id, workspace_id, owner_user_id, folder_id, title, source, platform, language,
  status, failure_code, failure_detail, scheduled_at, started_at, ended_at,
  duration_seconds, billable_seconds, has_video, assistant_enabled, summary_stale,
  status_changed_at, created_at,
  -- Pipeline facts the workspace states honestly: whether speakers were
  -- separated (FR-ASR-011), whether a stage passed its §5.3 ceiling (NFR-010),
  -- and which transcript is the record (batch ASR or the bot's own, §8.2).
  diarized, delayed_at, transcript_provenance,
  -- The bot has left, or been asked to, and its recording is being fetched and
  -- stored: the row stays 'capturing' until the bytes are durable, but
  -- nothing is being recorded any more.
  (status = 'capturing' and (provider_completed_at is not null or leave_requested_at is not null)) as saving_recording`;

/** Server-sent events: no buffering anywhere between here and the browser. C13 */
export const SSE_HEADERS = {
  "content-type": "text/event-stream; charset=utf-8",
  "cache-control": "no-cache, no-transform",
  connection: "keep-alive",
  "x-accel-buffering": "no",
};

/** A download's name, with an ASCII fallback for clients that ignore RFC 5987. */
export function contentDisposition(filename: string): string {
  const ascii = filename.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

/** A meeting title as a file name. */
export function safeFilename(title: string, fallback = "meeting"): string {
  const clean = title
    .replace(/[\u0000-\u001f\u007f/\\?%*:|"<>]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
  return clean || fallback;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * The session, if the caller may *change* it: its owner, or an admin of the
 * session's own workspace (A1, A2). §5.1
 *
 * readSession proves read access, and read access reaches further — a shared
 * folder or an explicit share admits people from other workspaces. Nor can the
 * caller's role stand in: it is their role in the workspace they are acting
 * in, and everyone is admin of their personal one. Together those let any
 * share recipient delete, re-run or replace another tenant's meeting.
 */
export async function readWritable(db: Db, sessionId: string) {
  const row = await readSession(db, sessionId);
  const writable = await db.maybe(
    "select 1 from app.sessions where id = $1 and id in (select app.writable_session_ids())",
    [sessionId],
  );
  // 403, not 404: this caller can already see that the session exists.
  if (!writable) throw problem.forbidden("Only the meeting's owner or an admin of its workspace can do this.");
  return row;
}

/**
 * Why a session the caller asked for is not readable: the workspace page
 * shows "deleted", "not shared with you" and "not found" differently.
 *
 * Existence is revealed only to members of the session's own workspace — the
 * people who could plausibly hold a link to it from a colleague. Anyone else
 * gets the same 404 as for an id that never existed, so an outsider still
 * cannot learn which ids are real (§5.1).
 */
async function explainUnreadable(userId: string, sessionId: string): Promise<ProblemError> {
  if (!isUlid(sessionId)) return problem.notFound("session");
  // Tenant predicate: the one session id, compared with the caller's own memberships.
  const row = await withService((db) =>
    db.maybe<{ deleted: boolean; owner: boolean; member: boolean }>(
      `select s.deleted_at is not null as deleted,
              s.owner_user_id = $2 as owner,
              exists (select 1 from app.memberships m
                       where m.workspace_id = s.workspace_id and m.user_id = $2
                         and m.accepted_at is not null and m.revoked_at is null) as member
         from app.sessions s where s.id = $1`,
      [sessionId, userId],
    ),
  );
  if (!row || !(row.owner || row.member)) return problem.notFound("session");
  if (row.deleted) return new ProblemError("gone", "This meeting was deleted.");
  return problem.forbidden("This meeting is in your workspace but has not been shared with you.");
}

// ---------------------------------------------------------------------------
// GET /sessions — the archive. FR-MTG-020, FR-MTG-021
//
// Every filter is applied here, over everything the caller can read — never to
// the page already loaded, which is what the list used to do.
// ---------------------------------------------------------------------------
const STATUS_GROUPS: Record<string, SessionStatus[]> = {
  ready: ["ready"],
  processing: ["captured", "transcribing", "transcribed", "summarising"],
  active: ["scheduled", "dispatching", "joining", "waiting_room", "capturing"],
  failed: ["failed"],
  cancelled: ["cancelled"],
};
const SOURCES = ["bot", "browser", "upload"] as const;
const PLATFORMS = ["zoom", "meet", "teams", "other"] as const;

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (c) => `\\${c}`);
}

function isoParam(url: URL, name: string): string | null {
  const raw = url.searchParams.get(name);
  if (!raw) return null;
  if (Number.isNaN(Date.parse(raw))) throw problem.validation(`${name} must be an ISO date.`, { field: name });
  return raw;
}

function intParam(url: URL, name: string): number | null {
  const raw = url.searchParams.get(name);
  if (raw === null || raw === "") return null;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n < 0) throw problem.validation(`${name} must be a non-negative number.`, { field: name });
  return n;
}

export const GET_list = route(async ({ principal, url }) => {
  const page = readPage(url, 25, 200);
  const cursor = decodeCursor(page.cursor);
  const sp = url.searchParams;

  return withUser(principal.userId, async (db) => {
    const filters: string[] = ["deleted_at is null"];
    const values: unknown[] = [];
    const add = (clause: (n: number) => string, value: unknown) => {
      values.push(value);
      filters.push(clause(values.length));
    };

    // Title and transcript content, both compared on the §9.4 search key so a
    // final letter, niqqud or a geresh never stops a match. The trigram index
    // on app.search_key(...) serves both halves.
    const q = sp.get("q")?.trim();
    if (q && q.length >= 2) {
      const key = searchKey(q);
      if (key) {
        add(
          (n) =>
            `(app.search_key(title) like $${n} or exists (
               select 1 from app.utterances u
                where u.session_id = sessions.id and app.search_key(u.text) like $${n}))`,
          `%${escapeLike(key)}%`,
        );
      }
    }

    const source = sp.get("source");
    if (source) add((n) => `source = $${n}::app.session_source`, field.enum({ source }, "source", SOURCES));
    const platform = sp.get("platform");
    if (platform) add((n) => `platform = $${n}::app.meeting_platform`, field.enum({ platform }, "platform", PLATFORMS));

    const statuses = new Set<string>();
    for (const s of (sp.get("status") ?? "").split(",").filter(Boolean)) {
      if (!(STATUSES as readonly string[]).includes(s)) {
        throw problem.validation(`status must be among ${STATUSES.join(", ")}.`, { field: "status" });
      }
      statuses.add(s);
    }
    const group = sp.get("status_group");
    if (group) {
      if (!STATUS_GROUPS[group]) throw problem.validation("Unknown status_group.", { field: "status_group" });
      for (const s of STATUS_GROUPS[group]) statuses.add(s);
    }
    if (statuses.size) add((n) => `status = any($${n}::app.session_status[])`, [...statuses]);

    const folder = sp.get("folder_id");
    if (folder === "none") filters.push("folder_id is null");
    else if (folder) add((n) => `folder_id = $${n}`, folder);
    // FR-MTG-006. Favourites are per person, and RLS returns only the caller's
    // own rows — so this needs no user predicate of its own.
    if (sp.get("favorite") === "1") {
      filters.push("exists (select 1 from app.session_favorites f where f.session_id = sessions.id)");
    }
    const tag = normaliseTag(sp.get("tag"));
    if (tag) {
      add((n) => `exists (select 1 from app.session_tags t where t.session_id = sessions.id and t.tag = $${n})`, tag);
    }

    // When the meeting happened, not when its row was made.
    const from = isoParam(url, "from");
    if (from) add((n) => `coalesce(started_at, created_at) >= $${n}::timestamptz`, from);
    const to = isoParam(url, "to");
    if (to) add((n) => `coalesce(started_at, created_at) <= $${n}::timestamptz`, to);

    const minDuration = intParam(url, "min_duration");
    if (minDuration !== null) add((n) => `coalesce(duration_seconds, 0) >= $${n}`, minDuration);
    const maxDuration = intParam(url, "max_duration");
    if (maxDuration !== null) add((n) => `coalesce(duration_seconds, 0) <= $${n}`, maxDuration);

    const participant = sp.get("participant")?.trim();
    if (participant) {
      add(
        (n) =>
          `exists (select 1 from app.participants p
                    where p.session_id = sessions.id
                      and (p.display_name ilike $${n} or p.email::text ilike $${n}))`,
        `%${escapeLike(participant)}%`,
      );
    }
    // Cursor, not offset: the list mutates while a user pages through it. §16.1
    if (cursor) add((n) => `id < $${n}`, cursor);

    values.push(page.limit + 1);
    const rows = await db.query<{ id: string; workspace_id: string; writable: boolean }>(
      `select ${SESSION_COLUMNS},
              -- A1 or A2, as writable_session_ids() (0009) states it.
              (owner_user_id = app.current_user_id()
                 or workspace_id in (select app.admin_workspaces())) as writable,
              (select count(*)::int from app.action_items a
                where a.session_id = sessions.id and a.status = 'open' and a.deleted_at is null) as open_actions,
              (select overview from app.summaries s
                where s.id = app.primary_summary_id(sessions.id)) as summary_preview,
              (select coalesce(array_agg(t.tag order by t.tag), '{}') from app.session_tags t
                where t.session_id = sessions.id) as tags,
              exists (select 1 from app.session_favorites f
                       where f.session_id = sessions.id) as is_favorite,
              (select count(*)::int from app.session_comments c
                where c.session_id = sessions.id and c.deleted_at is null) as comment_count,
              (select count(*)::int from app.participants p
                where p.session_id = sessions.id) as participant_count,
              (select coalesce(array_agg(x.display_name order by x.display_name), '{}')
                 from (select display_name from app.participants p
                        where p.session_id = sessions.id order by display_name limit 12) x) as participant_names
         from app.sessions
        where ${filters.join(" and ")}
        order by id desc
        limit $${values.length}`,
      values,
    );
    // What a row's menu may offer, by the rules the actions themselves enforce:
    // delete is DELETE /sessions/:id (A1 or A2, never a viewer), and so is
    // POST /sessions/:id/share — in whichever workspace the meeting lives.
    const writer = principal.role !== "viewer";
    const shaped = rows.rows.map(({ writable, ...row }) => ({
      ...row,
      can_manage: writer && writable,
      can_share: writer && writable,
    }));
    return paginate(shaped, page.limit);
  });
});

// ---------------------------------------------------------------------------
// GET /sessions/:id — the workspace
// ---------------------------------------------------------------------------

/** A regeneration that has not reported back in this long is shown as stalled. */
const RUN_STALE_MINUTES = 30;

export const GET_one = route(async ({ principal, params, url, request }) => {
  const includeUtterances = url.searchParams.get("include")?.includes("utterances");

  const payload = await withUser(principal.userId, async (db) => {
    const session = await db.maybe<
      Record<string, unknown> & {
        id: string;
        media_key: string | null;
        playback_key: string | null;
        media_sha256: string | null;
        has_video: boolean;
        view_level: string;
      }
    >(
      `select ${SESSION_COLUMNS}, media_key, playback_key, media_bytes, media_sha256,
              (select coalesce(array_agg(t.tag order by t.tag), '{}') from app.session_tags t
                where t.session_id = sessions.id) as tags,
              exists (select 1 from app.session_favorites f
                       where f.session_id = sessions.id) as is_favorite,
              id in (select app.writable_session_ids()) as can_write,
              share_access, share_view, ${VIEW_LEVEL_SQL} as view_level
         from app.sessions where id = $1`,
      [params.id],
    );
    if (!session) return null;

    const participants = await db.query(
      `select id, display_name, email, is_organiser, is_host, speaker_label, user_id
         from app.participants where session_id = $1 order by display_name`,
      [params.id],
    );
    // §10.5: the primary version — an edited or adopted one outranks a newer
    // generation — is what the workspace shows.
    const summary = await db.maybe(
      `select id, version, template, length, overview, overview_citations, key_points, decisions,
              open_questions, sections, model, prompt_version, generated_at, edited_at, adopted_at
         from app.summaries where id = app.primary_summary_id($1)`,
      [params.id],
    );
    const versions = await db.query(
      `select id, version, template, length, generated_at, edited_at, adopted_at, model,
              id = app.primary_summary_id($1) as is_primary
         from app.summaries where session_id = $1 order by version desc`,
      [params.id],
    );
    const actions = await db.query(
      `select id, text, owner_participant_id, owner_confidence,
              to_char(due_date, 'YYYY-MM-DD') as due_date, status,
              source_utterance_id, created_by, prompt_version, created_at
         from app.action_items
        where session_id = $1 and deleted_at is null
        order by created_at`,
      [params.id],
    );
    const run = await db.maybe(
      `select id, status, template, length, error_code, version, forced, created_at, finished_at,
              (status in ('queued', 'running')
                 and created_at < now() - make_interval(mins => ${RUN_STALE_MINUTES})) as stalled
         from app.summary_runs where session_id = $1
        order by created_at desc limit 1`,
      [params.id],
    );
    const counts = await db.one<{ utterances: number }>(
      "select count(*)::int as utterances from app.utterances where session_id = $1",
      [params.id],
    );

    let utterances: unknown[] | undefined;
    if (includeUtterances) {
      const rows = await db.query(
        `select id, seq, speaker_label, participant_id, start_ms, end_ms, text,
                text_original, confidence, edited_at
           from app.utterances where session_id = $1 order by seq`,
        [params.id],
      );
      utterances = rows.rows;
    }

    return {
      session,
      participants: participants.rows,
      summary,
      summary_versions: versions.rows,
      summary_run: run,
      actions: actions.rows,
      utterance_count: counts.utterances,
      utterances,
    };
  });
  if (!payload) throw await explainUnreadable(principal.userId, params.id);

  // §6.3: a signed URL is minted only when a specific object is requested and
  // only after the RLS-scoped read above has succeeded. Never stored, never
  // returned in a list endpoint. The compressed playback copy when the
  // pipeline made one, else the original. FR-MTG-010
  // FR-MTG-005: only for a reader whose view level includes the recording
  // (the transcript itself is already filtered by RLS, 0053).
  const viewLevel = asViewLevel(payload.session.view_level);
  const playable = viewAllows(viewLevel, "full");
  let mediaUrl: string | null = null;
  const key = playable ? (payload.session.playback_key ?? payload.session.media_key) : null;
  if (key) {
    mediaUrl = await signRead(payload.session.playback_key ? BUCKETS.playback : BUCKETS.raw, key);
    await audit({
      actorUserId: principal.userId,
      workspaceId: principal.workspaceId,
      action: "media.signed_url_issued",
      targetType: "session",
      targetId: params.id,
      ip: clientIp(request),
      metadata: { key },
    });
  }

  await audit({
    actorUserId: principal.userId,
    workspaceId: principal.workspaceId,
    action: "session.viewed",
    targetType: "session",
    targetId: params.id,
    ip: clientIp(request),
  });

  const { media_key: rawKey, playback_key: _p, media_sha256: _s, ...session } = payload.session;
  return {
    ...payload,
    session,
    media_url: mediaUrl,
    media_kind: payload.session.has_video ? "video" : "audio",
    // The original recording can be downloaded as it was stored. FR-MTG-004
    can_download: playable && !!rawKey,
    // What this reader sees: "summary", "transcript" or "full". FR-MTG-005
    view_level: viewLevel,
  };
});

// ---------------------------------------------------------------------------
// GET /sessions/:id/events — status and stage changes as SSE. C13
//
// A poll on the server rather than in every browser tab: one small RLS read
// every two seconds per open workspace, pushed only when something changed.
// The stream ends at a terminal state (or after five minutes, when the
// browser's EventSource reconnects on its own); the client falls back to
// polling when the stream is unavailable.
// ---------------------------------------------------------------------------
const TERMINAL = new Set(["ready", "failed", "cancelled", "deleted"]);

async function snapshot(userId: string, sessionId: string) {
  return withUser(userId, (db) =>
    db.maybe<{
      status: string;
      status_changed_at: string;
      failure_code: string | null;
      summary_stale: boolean;
      summary_version: number | null;
      run_status: string | null;
      has_transcript: boolean;
      saving_recording: boolean;
    }>(
      `select s.status, s.status_changed_at, s.failure_code, s.summary_stale,
              (s.status = 'capturing' and (s.provider_completed_at is not null or s.leave_requested_at is not null)) as saving_recording,
              (select max(version) from app.summaries m where m.session_id = s.id) as summary_version,
              (select r.status from app.summary_runs r where r.session_id = s.id
                order by r.created_at desc limit 1) as run_status,
              exists (select 1 from app.utterances u where u.session_id = s.id) as has_transcript
         from app.sessions s where s.id = $1`,
      [sessionId],
    ),
  );
}

export const GET_events = route(async ({ principal, params, request }) => {
  // Authorised once up front, and every snapshot is itself an RLS read, so a
  // share revoked mid-stream ends the stream.
  await withUser(principal.userId, (db) => readSession(db, params.id));

  const encoder = new TextEncoder();
  let closed = false;
  request.signal?.addEventListener("abort", () => {
    closed = true;
  });

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (chunk: string) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(chunk));
        } catch {
          closed = true;
        }
      };
      send("retry: 5000\n\n");
      const opened = Date.now();
      let lastBeat = Date.now();
      let last = "";
      // Ends short of the route's 300 s maxDuration, which otherwise killed the
      // stream mid-poll ("Task timed out after 300 seconds"); EventSource reconnects.
      while (!closed && Date.now() - opened < 270_000) {
        const state = await snapshot(principal.userId, params.id).catch(() => undefined);
        if (state === null) {
          send("event: gone\ndata: {}\n\n");
          break;
        }
        if (state) {
          const data = JSON.stringify(state);
          if (data !== last) {
            last = data;
            send(`event: status\ndata: ${data}\n\n`);
          }
          const runActive = state.run_status === "queued" || state.run_status === "running";
          if (TERMINAL.has(state.status) && !runActive) {
            send("event: end\ndata: {}\n\n");
            break;
          }
        }
        if (Date.now() - lastBeat > 15_000) {
          send(": keep-alive\n\n");
          lastBeat = Date.now();
        }
        await sleep(2000);
      }
      if (!closed) {
        closed = true;
        controller.close();
      }
    },
    cancel() {
      closed = true;
    },
  });
  return new Response(stream, { headers: SSE_HEADERS });
});

// ---------------------------------------------------------------------------
// GET /sessions/:id/audio — the stored recording as a download. FR-MTG-004
// ---------------------------------------------------------------------------
const MIME_BY_EXT: Record<string, string> = {
  webm: "audio/webm",
  ogg: "audio/ogg",
  oga: "audio/ogg",
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  aac: "audio/aac",
  wav: "audio/wav",
  flac: "audio/flac",
  mp4: "video/mp4",
  mov: "video/quicktime",
  mkv: "video/x-matroska",
};

export const GET_audio = route(async ({ principal, params, request }) => {
  const session = await withUser(principal.userId, async (db) => {
    const row = await readSession(db, params.id);
    // FR-MTG-005: the recording is shared only at the `full` view level.
    requireView(await readViewLevel(db, params.id), "full");
    return row;
  });
  if (!session.media_key) throw problem.notFound("recording");

  const ext = (session.media_key.split(".").pop() ?? "bin").toLowerCase();
  const filename = `${safeFilename(session.title)}.${ext}`;
  await audit({
    actorUserId: principal.userId,
    workspaceId: principal.workspaceId,
    action: "media.downloaded",
    targetType: "session",
    targetId: session.id,
    ip: clientIp(request),
    metadata: { key: session.media_key },
  });

  if (storageDriverName() === "local") {
    // Development only: the local driver has no signed-URL host to set the
    // disposition, so the bytes come from here.
    const body = await getObject(BUCKETS.raw, session.media_key);
    return new Response(new Uint8Array(body), {
      headers: {
        "content-type": MIME_BY_EXT[ext] ?? "application/octet-stream",
        "content-disposition": contentDisposition(filename),
        "content-length": String(body.length),
        "cache-control": "private, no-store",
      },
    });
  }
  // A short-lived signed URL (§6.3) whose `download` parameter makes the
  // store answer with Content-Disposition: attachment and this file name.
  const url = await signRead(BUCKETS.raw, session.media_key);
  const location = `${url}${url.includes("?") ? "&" : "?"}download=${encodeURIComponent(filename)}`;
  return new Response(null, { status: 302, headers: { location, "cache-control": "private, no-store" } });
});

// ---------------------------------------------------------------------------
// GET /sessions/:id/silences — for skip-silence. FR-MTG-002
//
// Computed once, by the media.silences job, and cached in app.session_media;
// the first request for a meeting queues the job and answers "pending".
// ---------------------------------------------------------------------------
export const GET_silences = route(async ({ principal, params }) => {
  const { session, cached, level } = await withUser(principal.userId, async (db) => {
    const session = await readSession(db, params.id);
    const cached = await db.maybe<{
      silences: { start_ms: number; end_ms: number }[];
      computed_at: string | null;
      error: string | null;
      source_sha256: string | null;
    }>("select silences, computed_at, error, source_sha256 from app.session_media where session_id = $1", [params.id]);
    return { session, cached, level: await readViewLevel(db, params.id) };
  });

  // Silences describe the recording; a reader who cannot play it has no use for them.
  if (!level || !viewAllows(level, "full")) return { status: "unavailable", silences: [] };
  if (!session.media_key && !session.playback_key) return { status: "unavailable", silences: [] };
  if (cached?.computed_at && (!session.media_sha256 || cached.source_sha256 === session.media_sha256)) {
    return { status: "ready", silences: cached.silences };
  }
  if (cached?.error) return { status: "failed", error_code: cached.error, silences: [] };

  // Tenant predicate: the session was read through RLS above; the job carries its workspace.
  await withServiceTx((db) =>
    enqueue(
      db,
      QUEUES.mediaSilences,
      { session_id: session.id, workspace_id: session.workspace_id },
      { key: idempotencyKey(QUEUES.mediaSilences, [session.id, session.media_sha256]) },
    ),
  );
  return { status: "pending", silences: [] };
});

/** GET /sessions/:id/participants — for owner pickers outside the workspace (the tasks page). */
export const GET_participants = route(async ({ principal, params }) =>
  withUser(principal.userId, async (db) => {
    await readSession(db, params.id);
    const rows = await db.query(
      `select id, display_name, email, speaker_label, user_id
         from app.participants where session_id = $1 order by display_name`,
      [params.id],
    );
    return { data: rows.rows };
  }),
);

// ---------------------------------------------------------------------------
// GET /sessions/:id/utterances — paged transcript
// ---------------------------------------------------------------------------
export const GET_utterances = route(async ({ principal, params, url }) => {
  const page = readPage(url, 200, 1000);
  return withUser(principal.userId, async (db) => {
    // Reachability is inherited from app.sessions, so an unreadable session
    // yields zero rows here without this route restating the rule. §5.2
    const after = Number.parseInt(url.searchParams.get("after_seq") ?? "-1", 10);
    const rows = await db.query(
      `select id, seq, speaker_label, participant_id, start_ms, end_ms, text,
              text_original, confidence, edited_at
         from app.utterances
        where session_id = $1 and seq > $2
        order by seq
        limit $3`,
      [params.id, Number.isFinite(after) ? after : -1, page.limit],
    );
    return {
      data: rows.rows,
      next_cursor: rows.rows.length === page.limit ? String(rows.rows.at(-1)!.seq) : null,
    };
  });
});

// ---------------------------------------------------------------------------
// PATCH /sessions/:id
// ---------------------------------------------------------------------------
export const PATCH_one = route(async ({ principal, params, request }) => {
  requireWriter(principal);
  const body = await readJson(request);

  const moving = "folder_id" in body;
  const updated = await withUser(principal.userId, async (db) => {
    const sets: string[] = [];
    const values: unknown[] = [params.id];
    const set = (column: string, value: unknown) => {
      values.push(value);
      sets.push(`${column} = $${values.length}`);
    };

    const title = field.optionalString(body, "title", { max: 300 });
    if (title !== undefined) set("title", title);
    if (moving) {
      const folderId = body.folder_id ?? null;
      if (folderId !== null) {
        // 0016's trigger refuses a folder of another workspace whatever happens
        // here — filing there would open the meeting to that folder's grantees
        // (A3). This check turns the refusal into a 422 the client can explain.
        const ok =
          typeof folderId === "string" &&
          (await db.maybe(
            `select 1 from app.folders f
               join app.sessions s on s.workspace_id = f.workspace_id
              where f.id = $1 and s.id = $2 and f.deleted_at is null`,
            [folderId, params.id],
          ));
        if (!ok) {
          throw problem.validation("folder_id is not a folder of this meeting's workspace.", {
            field: "folder_id",
          });
        }
      }
      set("folder_id", folderId);
    }
    if ("language" in body) {
      set("language", field.enum(body, "language", ["he", "en"] as const));
    }
    if ("assistant_enabled" in body) {
      set("assistant_enabled", field.bool(body, "assistant_enabled", false));
    }
    if (!sets.length) throw problem.validation("No writable fields in the request.");

    const row = await db.maybe(
      `update app.sessions set ${sets.join(", ")} where id = $1 returning ${SESSION_COLUMNS}`,
      values,
    );
    if (!row) throw problem.notFound("session");
    return row;
  });

  // Filing into a shared folder widens who can read the meeting (A3), so a
  // move is an access change and is audited like one.
  if (moving) {
    await audit({
      actorUserId: principal.userId,
      workspaceId: principal.workspaceId,
      action: "session.moved",
      targetType: "session",
      targetId: params.id,
      metadata: { folder_id: body.folder_id ?? null },
    });
  }
  return updated;
});

// ---------------------------------------------------------------------------
// DELETE /sessions/:id — soft delete, then an asynchronous purge. §21.2
// ---------------------------------------------------------------------------
export const DELETE_one = route(async ({ principal, params, request }) => {
  requireWriter(principal);

  // Authorise through RLS, then perform the lifecycle write on the service pool.
  //
  // A soft delete cannot be done under RLS at all: sessions_read carries
  // `deleted_at is null`, and Postgres checks the *new* row against the table's
  // policies on UPDATE, so setting deleted_at fails with "new row violates row-
  // level security policy" — the write's entire purpose is to make the row
  // invisible, which is the one thing the policy forbids.
  //
  // Splitting it is not a way around the check but the correct shape: the read
  // below is the authorisation (it returns nothing unless §5.1 grants access,
  // and readWritable enforces the A1-or-A2 write rule), and the write is a
  // lifecycle operation of the kind §5.3 reserves for the service credential.
  // The purge then deletes the row, and every child — the transcript included
  // since 0025 — goes with it by cascade. FR-MTG-006
  const session = await withUser(principal.userId, (db) => readWritable(db, params.id));

  // Tenant predicate: id = the session readWritable just returned under the
  // caller's RLS (withUser above), and workspace_id = that row's own workspace.
  // The service pool is needed only because RLS forbids an UPDATE whose new row
  // the caller could no longer see (sessions_read requires deleted_at is null);
  // access is proven by that read first, never by this write (NFR-031, §5.3).
  await withServiceTx(async (db) => {
    const res = await db.query(
      `update app.sessions
          set deleted_at = now(), status = 'deleted', status_changed_at = now(),
              purge_after = now() + make_interval(hours => 24)
        where id = $1 and workspace_id = $2 and deleted_at is null`,
      [session.id, session.workspace_id],
    );
    if (res.rowCount === 0) throw problem.notFound("session");
  });

  // Tenant predicate: the purge job carries the session and workspace authorised above.
  await withServiceTx((db) =>
    enqueue(
      db,
      QUEUES.purge,
      { session_id: session.id, workspace_id: session.workspace_id },
      { key: idempotencyKey(QUEUES.purge, [session.id]), delaySeconds: 24 * 3600 },
    ),
  );

  await audit({
    actorUserId: principal.userId,
    workspaceId: principal.workspaceId,
    action: "session.deleted",
    targetType: "session",
    targetId: params.id,
    ip: clientIp(request),
  });
  return { ok: true, purge_after_hours: 24 };
});

// ---------------------------------------------------------------------------
// POST /sessions/:id/summary — regenerate at version + 1. §10.5
// ---------------------------------------------------------------------------
export const POST_summary = route(
  async ({ principal, params, request }) => {
    requireWriter(principal);
    const body = await readJson(request).catch(() => ({}) as Record<string, unknown>);
    // "auto" lets the server choose, as the automatic run does (FR-SUM-005).
    const template = field.enum(body, "template", [...SUMMARY_TEMPLATES, "auto"], "auto");
    const lengthRaw = field.enum(body, "length", [...SUMMARY_LENGTHS, "auto"] as string[], "auto");
    const length: SummaryLength | null = isSummaryLength(lengthRaw) ? lengthRaw : null;

    const { session, run } = await withUser(principal.userId, async (db) => {
      // Regenerating writes a new version: a write, not a read.
      const row = await readWritable(db, params.id);
      if (!["transcribed", "summarising", "ready", "failed"].includes(row.status)) {
        throw problem.conflict("This meeting has no transcript to summarise yet.", { status: row.status });
      }
      const has = await db.maybe("select 1 from app.utterances where session_id = $1 limit 1", [params.id]);
      if (!has) throw problem.conflict("This meeting has no transcript to summarise yet.", { status: row.status });
      // The run row is what the workspace shows while the job works: a
      // regeneration of a ready meeting does not move the session (§7.1).
      const run = await db.one<{ id: string }>(
        `insert into app.summary_runs (session_id, workspace_id, template, length, forced, requested_by)
         values ($1, $2, $3, $4, true, $5) returning id`,
        [params.id, row.workspace_id, template === "auto" ? "general" : template, length ?? "standard", principal.userId],
      );
      return { session: row, run };
    });

    // Tenant predicate: the session was authorised writable above; the job carries its workspace.
    await withServiceTx(async (db) => {
      // A failed meeting re-enters at summarising (§7.1's one backward edge),
      // so a successful regeneration can reach ready.
      if (session.status === "failed" || session.status === "transcribed") {
        await transition(db, session.id, [session.status], "summarising");
      }
      await enqueue(
        db,
        QUEUES.summarise,
        {
          session_id: params.id,
          workspace_id: session.workspace_id,
          ...(template !== "auto" ? { template } : {}),
          ...(length ? { length } : {}),
          run_id: run.id,
          forced: true,
        },
        // A forced regeneration must not collapse onto the automatic run's key,
        // or asking for it a second time would silently do nothing. §17.3
        { key: idempotencyKey(QUEUES.summarise, [params.id, template, length, run.id]) },
      );
    });

    await audit({
      actorUserId: principal.userId,
      workspaceId: principal.workspaceId,
      action: "summary.regenerated",
      targetType: "session",
      targetId: params.id,
      metadata: { template, length: length ?? "auto", run_id: run.id },
    });
    return { session_id: params.id, run_id: run.id, status: "queued", template, length: length ?? "auto" };
  },
  { status: 202, idempotent: true },
);

// ---------------------------------------------------------------------------
// POST /sessions/:id/retry — the one backward edge. §7.1
// ---------------------------------------------------------------------------
export const POST_retry = route(async ({ principal, params }) => {
  requireWriter(principal);
  // A retry spends the workspace's quota and can send a bot back into its
  // meeting: the owner's or an admin's call, not a reader's.
  await withUser(principal.userId, (db) => readWritable(db, params.id));

  const resumed = await retrySession(params.id);
  if (!resumed) {
    throw problem.conflict(
      "This session cannot be retried: it is not failed, or no durable media survives to resume from.",
    );
  }
  // A new bot goes now rather than at the next tick: the meeting is running.
  if (resumed === "dispatching") drainSoon([QUEUES.captureDispatch]);
  await audit({
    actorUserId: principal.userId,
    workspaceId: principal.workspaceId,
    action: "session.retried",
    targetType: "session",
    targetId: params.id,
    metadata: { resumed_at: resumed },
  });
  return { session_id: params.id, status: resumed };
});

// ---------------------------------------------------------------------------
// POST /sessions/:id/share
// ---------------------------------------------------------------------------
// POST /sessions/:id/share lives in ./shares.ts with the rest of sharing: the
// person/link modes, clips, listing and revocation, and the public view.

// ---------------------------------------------------------------------------
// POST /sessions/:id/export — FR-MTG-004
// ---------------------------------------------------------------------------
export const EXPORT_FORMATS = ["pdf", "docx", "txt", "srt", "vtt"] as const;

export const POST_export = route(
  async ({ principal, params, request }) => {
    const body = await readJson(request).catch(() => ({}) as Record<string, unknown>);
    const format = field.enum(body, "format", EXPORT_FORMATS, "txt");

    const record = await withUser(principal.userId, async (db) => {
      const session = await readSession(db, params.id);
      // Every export format carries the transcript (FR-MTG-004), so a reader
      // shown the summary only cannot export. FR-MTG-005
      requireView(await readViewLevel(db, params.id), "transcript");
      return db.one<{ id: string; workspace_id: string }>(
        `insert into app.exports (session_id, workspace_id, format, requested_by)
         values ($1,$2,$3,$4) returning id, workspace_id`,
        [params.id, session.workspace_id, format, principal.userId],
      );
    });

    // Tenant predicate: the export row was inserted under RLS above.
    await withServiceTx((db) =>
      enqueue(db, QUEUES.exportRun, {
        export_id: record.id,
        session_id: params.id,
        workspace_id: record.workspace_id,
        format,
      }),
    );

    await audit({
      actorUserId: principal.userId,
      workspaceId: principal.workspaceId,
      action: "session.exported",
      targetType: "session",
      targetId: params.id,
      metadata: { format },
    });
    return { export_id: record.id, status: "queued" };
  },
  { status: 202, idempotent: true },
);

/**
 * GET /exports/:id — poll for the signed URL.
 *
 * Issuing the URL is the download (the request was audited as session.exported),
 * so each URL issued writes export.downloaded; polls before it is ready do not.
 */
export const GET_export = route(async ({ principal, params, request }) => {
  const row = await withUser(principal.userId, (db) =>
    db.maybe<{
      id: string;
      session_id: string;
      workspace_id: string;
      status: string;
      storage_key: string | null;
      format: string;
      error_code: string | null;
    }>("select id, session_id, workspace_id, status, storage_key, format, error_code from app.exports where id = $1", [
      params.id,
    ]),
  );
  if (!row) throw problem.notFound("export");

  const url = row.storage_key ? await signRead(BUCKETS.exports, row.storage_key) : null;
  if (url) {
    await audit({
      actorUserId: principal.userId,
      workspaceId: row.workspace_id,
      action: "export.downloaded",
      targetType: "export",
      targetId: row.id,
      ip: clientIp(request),
      metadata: { session_id: row.session_id, format: row.format },
    });
  }
  return {
    id: row.id,
    status: row.status,
    format: row.format,
    error_code: row.error_code,
    url,
  };
});

/** GET /plans — public. Omits, and never zero-fills, a plan with a null price. */
export { readPlan };
