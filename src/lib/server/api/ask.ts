import "server-only";
import { withUser, type Db } from "../db";
import { route, readJson, field, readPage, decodeCursor, paginate } from "../http";
import { problem, ProblemError } from "../problem";
import { requireWriter, type Principal } from "../auth";
import { requireFeature } from "../quota";
import { env } from "../env";
import { answerInSession, answerQuestion, type AnswerResult } from "../retrieval";
import { answerSchedule, scheduleScope } from "../scheduleAsk";
import { CHAT_INTENTS, type ChatIntent } from "../prompts";
import { SSE_HEADERS, contentDisposition } from "./sessions";
import { readViewLevel, requireView } from "../sharing";

/**
 * Question answering and action items. §11, §16.2
 *
 * `POST /sessions/:id/chat` scopes to one meeting; `POST /ask` scopes to every
 * meeting the caller may read. They share retrieval, the citation gate and the
 * honest-failure rule (retrieval.ts), which is deliberate — a second
 * implementation is a second place for the permission model to be wrong.
 */

async function preferredLanguage(db: Db, userId: string): Promise<"he" | "en"> {
  const row = await db.maybe<{ language: "he" | "en" }>(
    "select language from app.user_preferences where user_id = $1",
    [userId],
  );
  return row?.language ?? "he";
}

/**
 * The turn is stored with its citations so a claim shown to a user stays
 * verifiable after the fact, and so "what did I ask about this?" has an
 * answer (FR-SUM-023).
 */
async function storeTurn(
  principal: Principal,
  sessionId: string | null,
  question: string,
  result: AnswerResult,
  intent: ChatIntent,
): Promise<void> {
  await withUser(principal.userId, (db) =>
    db.query(
      `insert into app.chat_turns
         (workspace_id, user_id, session_id, question, answer, citations, sources, intent,
          model, prompt_version)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [
        principal.workspaceId,
        principal.userId,
        sessionId,
        question,
        result.answer,
        JSON.stringify(result.citations),
        JSON.stringify(result.sources),
        intent,
        result.model,
        result.promptVersion,
      ],
    ),
  );
}

/**
 * §11.3: when nothing relevant was found, say so and name what was searched.
 * `found: false` is a distinct outcome from an empty answer, and the client
 * renders it as such rather than showing a blank bubble.
 */
function shape(result: AnswerResult) {
  return {
    answer: result.answer,
    citations: result.citations,
    sources: result.sources,
    found: result.found,
    searched: result.searched,
    provisional: result.provisional ?? false,
  };
}

// ---------------------------------------------------------------------------
// POST /sessions/:id/chat — FR-SUM-020–023; SSE when asked for (C13)
// ---------------------------------------------------------------------------
export const POST_sessionChat = route(
  async ({ principal, params, request }) => {
    const body = await readJson(request);
    const question = field.string(body, "message" in body ? "message" : "question", { max: 2000 });
    const intent = field.enum(body, "intent", CHAT_INTENTS, "answer");
    await withUser(principal.userId, (db) => requireFeature(db, principal.planCode, "chat"));

    const streamed = (request.headers.get("accept") ?? "").includes("text/event-stream");
    if (!streamed) {
      const result = await answerInSession({
        userId: principal.userId,
        workspaceId: principal.workspaceId,
        sessionId: params.id,
        question,
        intent,
      });
      await storeTurn(principal, params.id, question, result, intent);
      return shape(result);
    }

    // Events: `status` {stage}, `delta` {text} as the model writes, then one
    // `done` with the gated answer — or `error` {code}. The deltas are a
    // draft: the client replaces them with `done`, whose citations have passed
    // the gate.
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        let open = true;
        const send = (event: string, data: unknown) => {
          if (!open) return;
          try {
            controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
          } catch {
            open = false;
          }
        };
        try {
          const result = await answerInSession({
            userId: principal.userId,
            workspaceId: principal.workspaceId,
            sessionId: params.id,
            question,
            intent,
            onStage: (stage) => send("status", { stage }),
            onDelta: (text) => send("delta", { text }),
          });
          await storeTurn(principal, params.id, question, result, intent);
          send("done", shape(result));
        } catch (err) {
          if (!(err instanceof ProblemError)) console.error("[chat] stream failed", err);
          send("error", { code: err instanceof ProblemError ? err.code : "internal_error" });
        } finally {
          open = false;
          controller.close();
        }
      },
    });
    return new Response(stream, { headers: SSE_HEADERS });
  },
  { rateLimit: { limit: 30, windowSeconds: 60 } },
);

// ---------------------------------------------------------------------------
// POST /ask — FR-ASK-001–005
// ---------------------------------------------------------------------------
function optionalDate(body: Record<string, unknown>, name: string): string | null {
  const value = field.optionalString(body, name, { max: 40 });
  if (!value) return null;
  if (Number.isNaN(Date.parse(value))) throw problem.validation(`${name} must be an ISO date.`, { field: name });
  return value;
}

export const POST_ask = route(
  async ({ principal, request }) => {
    const body = await readJson(request);
    const question = field.string(body, "question" in body ? "question" : "message", { max: 2000 });
    const from = optionalDate(body, "from");
    const to = optionalDate(body, "to");
    if (from && to && Date.parse(from) > Date.parse(to)) {
      throw problem.validation("from must not be after to.", { field: "from" });
    }
    const participant = field.optionalString(body, "participant", { max: 200 }) || null;

    const language = await withUser(principal.userId, async (db) => {
      await requireFeature(db, principal.planCode, "cross_meeting");
      return preferredLanguage(db, principal.userId);
    });

    // "Is there a meeting today?" is about the calendar, not about what was
    // said: answered from the calendar's rows (scheduleAsk.ts). A date filter
    // from the form means the user is searching meetings, so it is not asked.
    const schedule = from || to || participant ? null : await scheduleScope(question, language);

    // The filters narrow the readable set inside retrieval's first, RLS-scoped
    // step — before any search runs and before the model sees anything.
    const result = schedule
      ? await answerSchedule({ userId: principal.userId, workspaceId: principal.workspaceId, language, ...schedule })
      : await answerQuestion({
          userId: principal.userId,
          workspaceId: principal.workspaceId,
          question,
          language,
          from,
          to,
          participant,
        });
    await storeTurn(principal, null, question, result, "answer");
    return shape(result);
  },
  { rateLimit: { limit: 30, windowSeconds: 60 } },
);

/** GET /chat — recent turns, for restoring the panel. */
export const GET_history = route(async ({ principal, url }) => {
  const page = readPage(url, 20, 100);
  const cursor = decodeCursor(page.cursor);
  return withUser(principal.userId, async (db) => {
    const values: unknown[] = [principal.userId];
    let clause = "user_id = $1";
    const sessionId = url.searchParams.get("session_id");
    if (sessionId) {
      requireView(await readViewLevel(db, sessionId), "transcript");
      values.push(sessionId);
      clause += ` and session_id = $${values.length}`;
    }
    if (cursor) {
      values.push(cursor);
      clause += ` and id < $${values.length}`;
    }
    values.push(page.limit + 1);
    const rows = await db.query<{ id: string }>(
      `select id, session_id, question, answer, citations, sources, intent, created_at,
              coalesce(prompt_version like '%+live%', false) as provisional
         from app.chat_turns where ${clause} order by id desc limit $${values.length}`,
      values,
    );
    return paginate(rows.rows, page.limit);
  });
});

// ---------------------------------------------------------------------------
// Action items. FR-SUM-010–014
// ---------------------------------------------------------------------------

export interface ActionRow {
  id: string;
  session_id: string;
  text: string;
  owner_participant_id: string | null;
  owner_confidence: number | null;
  due_date: string | null;
  status: "open" | "done" | "dismissed";
  source_utterance_id: string | null;
  created_at: string;
  created_by: string | null;
  prompt_version: string | null;
  session_title: string;
  session_started_at: string | null;
  owner_name: string | null;
  mine_reason: "assigned" | "unassigned_on_my_meeting" | null;
}

const ACTION_SELECT = `
  a.id, a.session_id, a.text, a.owner_participant_id, a.owner_confidence,
  to_char(a.due_date, 'YYYY-MM-DD') as due_date, a.status, a.source_utterance_id,
  a.created_at, a.created_by, a.prompt_version,
  s.title as session_title, coalesce(s.started_at, s.created_at) as session_started_at,
  p.display_name as owner_name,
  -- FR-SUM-013: why an item counts as "mine". A participant linked to my
  -- account (C15) is the real answer; an unowned item on my own meeting is
  -- the fallback, and is labelled as such rather than passed off as assigned.
  case when p.user_id = $1 then 'assigned'
       when a.owner_participant_id is null and s.owner_user_id = $1 then 'unassigned_on_my_meeting'
  end as mine_reason`;

async function listActionItems(
  db: Db,
  userId: string,
  url: URL,
  limit: number,
  scope: { sessionId?: string; cursor?: string | null },
): Promise<ActionRow[]> {
  const filters: string[] = ["a.deleted_at is null"];
  const values: unknown[] = [userId];

  const status = url.searchParams.get("status") ?? "open";
  if (status !== "all") {
    values.push(field.enum({ status }, "status", ["open", "done", "dismissed"] as const));
    filters.push(`a.status = $${values.length}`);
  }
  if (url.searchParams.get("owner") === "me") {
    filters.push(`(p.user_id = $1 or (a.owner_participant_id is null and s.owner_user_id = $1))`);
  }
  if (scope.sessionId) {
    values.push(scope.sessionId);
    filters.push(`a.session_id = $${values.length}`);
  }
  if (scope.cursor) {
    values.push(scope.cursor);
    filters.push(`a.id < $${values.length}`);
  }
  values.push(limit);

  const rows = await db.query<ActionRow>(
    `select ${ACTION_SELECT}
       from app.action_items a
       join app.sessions s on s.id = a.session_id
       left join app.participants p on p.id = a.owner_participant_id
      where ${filters.join(" and ")}
      order by a.id desc
      limit $${values.length}`,
    values,
  );
  return rows.rows;
}

export const GET_actionItems = route(async ({ principal, url }) => {
  const page = readPage(url, 50, 200);
  const cursor = decodeCursor(page.cursor);
  return withUser(principal.userId, async (db) => {
    const rows = await listActionItems(db, principal.userId, url, page.limit + 1, {
      sessionId: url.searchParams.get("session_id") ?? undefined,
      cursor,
    });
    return paginate(rows, page.limit);
  });
});

function dueDate(body: Record<string, unknown>): string | null {
  const value = body.due_date;
  if (value === null || value === undefined || value === "") return null;
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(Date.parse(value))) {
    throw problem.validation("due_date must be a date, YYYY-MM-DD.", { field: "due_date" });
  }
  return value;
}

/** An owner must be a participant of the item's own meeting. */
async function assertParticipantOf(db: Db, sessionId: string, participantId: unknown): Promise<string | null> {
  if (participantId === null || participantId === undefined || participantId === "") return null;
  if (typeof participantId !== "string") {
    throw problem.validation("owner_participant_id must be a participant id.", { field: "owner_participant_id" });
  }
  const ok = await db.maybe("select 1 from app.participants where id = $1 and session_id = $2", [participantId, sessionId]);
  if (!ok) {
    throw problem.validation("The owner must be a participant of this meeting.", { field: "owner_participant_id" });
  }
  return participantId;
}

async function readActionRow(db: Db, userId: string, id: string): Promise<ActionRow | null> {
  return db.maybe<ActionRow>(
    `select ${ACTION_SELECT}
       from app.action_items a
       join app.sessions s on s.id = a.session_id
       left join app.participants p on p.id = a.owner_participant_id
      where a.id = $2`,
    [userId, id],
  );
}

/** POST /sessions/:id/action-items — an item a person adds by hand. FR-SUM-012 */
export const POST_actionItem = route(
  async ({ principal, params, request }) => {
    requireWriter(principal);
    const body = await readJson(request);
    const text = field.string(body, "text", { max: 1000 });
    const due = dueDate(body);

    return withUser(principal.userId, async (db) => {
      const session = await db.maybe<{ workspace_id: string }>(
        "select workspace_id from app.sessions where id = $1 and id in (select app.writable_session_ids())",
        [params.id],
      );
      if (!session) throw problem.notFound("session");
      const owner = await assertParticipantOf(db, params.id, body.owner_participant_id);
      let source: string | null = null;
      if (typeof body.source_utterance_id === "string") {
        const found = await db.maybe("select 1 from app.utterances where id = $1 and session_id = $2", [
          body.source_utterance_id,
          params.id,
        ]);
        if (found) source = body.source_utterance_id;
      }
      const inserted = await db.one<{ id: string }>(
        `insert into app.action_items
           (session_id, workspace_id, text, owner_participant_id, due_date, source_utterance_id,
            created_by, prompt_version)
         values ($1,$2,$3,$4,$5,$6,$7,'manual') returning id`,
        [params.id, session.workspace_id, text, owner, due, source, principal.userId],
      );
      return readActionRow(db, principal.userId, inserted.id);
    });
  },
  { status: 201 },
);

/**
 * PATCH /action-items/:id — text, owner, due date, status, and delete/undo.
 * FR-SUM-012
 *
 * `deleted: true` is a soft delete, so the interface can offer undo
 * (`deleted: false`) — and a deleted commitment stays deleted through
 * regeneration instead of coming back as a fresh row (understand.ts).
 */
export const PATCH_actionItem = route(async ({ principal, params, request }) => {
  requireWriter(principal);
  const body = await readJson(request);
  return withUser(principal.userId, async (db) => {
    // RLS: an item is writable only on a meeting the caller may write (A1/A2).
    const current = await db.maybe<{ session_id: string }>(
      "select session_id from app.action_items where id = $1 and session_id in (select app.writable_session_ids())",
      [params.id],
    );
    if (!current) throw problem.notFound("action item");

    const sets: string[] = [];
    const values: unknown[] = [params.id];
    const set = (column: string, value: unknown) => {
      values.push(value);
      sets.push(`${column} = $${values.length}`);
    };

    const text = field.optionalString(body, "text", { max: 1000 });
    if (text !== undefined) {
      if (!text) throw problem.validation("text cannot be empty.", { field: "text" });
      set("text", text);
    }
    if ("owner_participant_id" in body) {
      set("owner_participant_id", await assertParticipantOf(db, current.session_id, body.owner_participant_id));
      // A person chose the owner; the model's confidence no longer describes it.
      sets.push("owner_confidence = null");
    }
    if ("due_date" in body) set("due_date", dueDate(body));
    if ("status" in body) set("status", field.enum(body, "status", ["open", "done", "dismissed"] as const));
    if ("deleted" in body) sets.push(field.bool(body, "deleted", false) ? "deleted_at = now()" : "deleted_at = null");
    if (!sets.length) throw problem.validation("No writable fields in the request.");

    // A human touching an action item claims it: created_by stops the next
    // regeneration deleting their edit along with the model's own rows.
    values.push(principal.userId);
    sets.push(`created_by = coalesce(created_by, $${values.length})`);

    const row = await db.maybe<{ id: string; deleted_at: string | null }>(
      `update app.action_items set ${sets.join(", ")} where id = $1 returning id, deleted_at`,
      values,
    );
    if (!row) throw problem.notFound("action item");
    const full = await readActionRow(db, principal.userId, row.id);
    return { ...full, deleted: row.deleted_at !== null };
  });
});

// ---------------------------------------------------------------------------
// Export to external task systems. FR-SUM-014
//
// CSV (every task tool imports it) and iCalendar VTODO (calendar and reminder
// apps, and most task tools, import it). The checklist copy is built in the
// browser from the same rows.
// ---------------------------------------------------------------------------

function csvCell(value: string | null | undefined): string {
  const s = value ?? "";
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function meetingLink(row: Pick<ActionRow, "session_id" | "source_utterance_id">): string {
  return `${env.appUrl}/meetings/${row.session_id}${row.source_utterance_id ? `?u=${row.source_utterance_id}` : ""}`;
}

/** RFC 4180, UTF-8 with a BOM so spreadsheet software reads Hebrew correctly. Pure. */
export function toCsv(rows: ActionRow[], link: (r: ActionRow) => string = meetingLink): string {
  const header = ["Task", "Owner", "Due date", "Status", "Meeting", "Meeting date", "Link"];
  const lines = rows.map((r) =>
    [
      r.text,
      r.owner_name,
      r.due_date,
      r.status,
      r.session_title,
      r.session_started_at ? new Date(r.session_started_at).toISOString().slice(0, 10) : "",
      link(r),
    ]
      .map((v) => csvCell(v))
      .join(","),
  );
  return `\uFEFF${[header.join(","), ...lines].join("\r\n")}\r\n`;
}

/** RFC 5545 TEXT escaping. */
function icsText(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");
}

/** Folds a content line at 75 octets without splitting a UTF-8 character. RFC 5545 §3.1 */
export function foldIcsLine(line: string): string {
  const out: string[] = [];
  let current = "";
  let bytes = 0;
  for (const ch of line) {
    const size = Buffer.byteLength(ch, "utf8");
    const limit = out.length === 0 ? 75 : 74; // continuation lines start with a space
    if (bytes + size > limit) {
      out.push(current);
      current = "";
      bytes = 0;
    }
    current += ch;
    bytes += size;
  }
  out.push(current);
  return out.join("\r\n ");
}

function icsStamp(date: Date): string {
  return date.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
}

/** One VTODO per item, in a VCALENDAR. Pure given `now`. */
export function toIcs(rows: ActionRow[], now: Date, link: (r: ActionRow) => string = meetingLink): string {
  const status = { open: "NEEDS-ACTION", done: "COMPLETED", dismissed: "CANCELLED" } as const;
  const lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Wiss//Action items//HE", "CALSCALE:GREGORIAN"];
  for (const r of rows) {
    const description = [
      r.session_title ? `${r.session_title}` : null,
      r.owner_name ? `${r.owner_name}` : null,
      link(r),
    ]
      .filter(Boolean)
      .join("\n");
    lines.push(
      "BEGIN:VTODO",
      `UID:${r.id}@wiss`,
      `DTSTAMP:${icsStamp(now)}`,
      `CREATED:${icsStamp(new Date(r.created_at))}`,
      `SUMMARY:${icsText(r.text)}`,
      `DESCRIPTION:${icsText(description)}`,
      `URL:${link(r)}`,
      `STATUS:${status[r.status]}`,
      ...(r.due_date ? [`DUE;VALUE=DATE:${r.due_date.replace(/-/g, "")}`] : []),
      "END:VTODO",
    );
  }
  lines.push("END:VCALENDAR");
  return `${lines.map(foldIcsLine).join("\r\n")}\r\n`;
}

function exportResponse(rows: ActionRow[], format: "csv" | "ics", name: string): Response {
  if (format === "ics") {
    return new Response(toIcs(rows, new Date()), {
      headers: {
        "content-type": "text/calendar; charset=utf-8",
        "content-disposition": contentDisposition(`${name}.ics`),
        "cache-control": "private, no-store",
      },
    });
  }
  return new Response(toCsv(rows), {
    headers: {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": contentDisposition(`${name}.csv`),
      "cache-control": "private, no-store",
    },
  });
}

/** GET /action-items/export?format=csv|ics&status=&owner=me — the tasks page. */
export const GET_actionItemsExport = route(async ({ principal, url }) => {
  const format = field.enum({ format: url.searchParams.get("format") }, "format", ["csv", "ics"] as const, "csv");
  const rows = await withUser(principal.userId, (db) => listActionItems(db, principal.userId, url, 2000, {}));
  return exportResponse(rows, format, "action-items");
});

/** GET /sessions/:id/action-items/export?format=csv|ics — one meeting's items. */
export const GET_sessionActionItemsExport = route(async ({ principal, params, url }) => {
  const format = field.enum({ format: url.searchParams.get("format") }, "format", ["csv", "ics"] as const, "csv");
  const withAll = new URL(url);
  if (!withAll.searchParams.get("status")) withAll.searchParams.set("status", "all");
  const rows = await withUser(principal.userId, async (db) => {
    const readable = await db.maybe("select 1 from app.sessions where id = $1", [params.id]);
    if (!readable) throw problem.notFound("session");
    return listActionItems(db, principal.userId, withAll, 2000, { sessionId: params.id });
  });
  return exportResponse(rows, format, "action-items");
});
