import "server-only";
import { withUser, withServiceTx } from "../db";
import { route, readJson, field } from "../http";
import { problem, ProblemError } from "../problem";
import { requireAdmin } from "../auth";
import { readPlan } from "../quota";
import { audit } from "../audit";
import { drainSoon, enqueue, QUEUES } from "../jobs";
import { BUCKETS, putObject, signRead, removeObjects } from "../storage";
import { ulid } from "../crypto";
import { capabilities } from "../env";
import { ACCEPTED_DOCUMENT_EXTENSIONS, detectFormat, type DocumentFormat } from "../documents";
import {
  MEETING_TYPES,
  STYLES,
  describeContext,
  entitlementsFrom,
  handleFeedback,
  handleHelpNow,
  handleInterim,
  handleMute,
  handleSpeaking,
  handleWindow,
  loadContext,
  parseSegments,
  previewSuggestion,
} from "../realtime/pipeline";
import { openAssistantStream } from "../realtime/sse";
import { publish, runtime } from "../realtime/hub";
import { slidingWindow } from "../realtime/limits";
import { log } from "../log";
import { HELP_INTENTS } from "../realtime/prompts";
import { getLiveNotes, updateLiveNotes } from "../realtime/live-notes";

/**
 * Real-time assistant: configuration, knowledge base and the live channel.
 * §12, §16.2
 *
 * The live channel's transport is SSE plus POSTs rather than §12.1's
 * WebSocket; realtime/hub.ts says why. The trigger pipeline itself is in
 * realtime/pipeline.ts.
 */

const PROFILE_COLUMNS = `meeting_type, custom_meeting_type, business_context, context_is_draft, objective,
                         objective_is_draft, style, max_suggestions_per_5min, updated_at`;

export const KB_MAX_BYTES = 10 * 1024 * 1024;

export const GET_profile = route(async ({ principal }) =>
  withUser(principal.userId, async (db) => {
    const profile = await db.maybe(
      `select ${PROFILE_COLUMNS} from app.assistant_profiles where user_id = $1`,
      [principal.userId],
    );
    // name/size alongside filename/bytes: the screen reads the former, and a
    // new upload used to render with a blank name and size because the upload
    // answered with only the latter.
    const documents = await db.query(
      `select id, filename, filename as name, mime, bytes, bytes as size, format, approximate,
              indexed_at, index_error, created_at,
              case when index_error is not null then 'failed'
                   when indexed_at is not null then 'indexed'
                   -- A worker that died mid-job leaves neither mark; after half
                   -- an hour "Processing" is a lie, and the screen would poll
                   -- forever. Shown as failed so delete-and-reupload is offered.
                   when created_at < now() - interval '30 minutes' then 'failed'
                   else 'pending' end as index_status
         from app.kb_documents where workspace_id = $1 order by created_at desc`,
      [principal.workspaceId],
    );
    const plan = await readPlan(db, principal.planCode);
    return {
      profile,
      documents: documents.rows,
      entitled: entitlementsFrom(plan.features),
      // kb_documents is admin-writable (0007); a team member reads the list.
      can_manage_kb: principal.role === "admin",
      limits: { kb_max_bytes: KB_MAX_BYTES, kb_extensions: ACCEPTED_DOCUMENT_EXTENSIONS },
      capabilities: { retrieval: capabilities().retrieval, summarisation: capabilities().summarisation },
    };
  }),
);

const DRAFTABLE = ["business_context", "objective"] as const;
type Draftable = (typeof DRAFTABLE)[number];

/**
 * PUT /assistant/profile — contract C5, §12.5, FR-RTA-014.
 *
 *   mark_draft: true   the text sent for business_context / objective is stored
 *                      as a draft (onboarding seeding from the role answer).
 *   confirm: true      clears both draft flags; confirm: ["objective"] clears
 *                      only the named ones.
 *   neither            an edit keeps the field's flag as it was: editing a
 *                      draft does not silently promote it, and editing your
 *                      own text does not demote it.
 *
 * Clearing a field clears its flag — an empty draft has nothing to confirm.
 * Drafts never reach a prompt (realtime/pipeline.ts effectiveProfile).
 *
 * The previous handler set context_is_draft = false for any non-empty text
 * without `confirm`, so the placeholder onboarding wrote went straight into
 * the assistant's prompts — the exact defect FR-RTA-014 describes.
 */
export const PUT_profile = route(async ({ principal, request }) => {
  const body = await readJson(request);
  const markDraft = field.bool(body, "mark_draft", false);
  const confirmed = new Set<Draftable>(
    body.confirm === true
      ? DRAFTABLE
      : Array.isArray(body.confirm)
        ? (body.confirm.filter((f) => (DRAFTABLE as readonly unknown[]).includes(f)) as Draftable[])
        : [],
  );

  return withUser(principal.userId, async (db) => {
    const sets: string[] = ["updated_at = now()"];
    const values: unknown[] = [principal.userId];
    const set = (column: string, value: unknown) => {
      values.push(value);
      sets.push(`${column} = $${values.length}`);
    };

    if ("meeting_type" in body) set("meeting_type", field.enum(body, "meeting_type", MEETING_TYPES));
    const custom = field.optionalString(body, "custom_meeting_type", { max: 120 });
    if (custom !== undefined) set("custom_meeting_type", custom);
    if ("style" in body) set("style", field.enum(body, "style", STYLES));
    if ("max_suggestions_per_5min" in body) {
      set("max_suggestions_per_5min", field.int(body, "max_suggestions_per_5min", { min: 0, max: 10 }));
    }

    const draftable: [Draftable, "context_is_draft" | "objective_is_draft", number][] = [
      ["business_context", "context_is_draft", 4000],
      ["objective", "objective_is_draft", 2000],
    ];
    for (const [name, flag, max] of draftable) {
      const text = field.optionalString(body, name, { max });
      if (text !== undefined) {
        set(name, text);
        if (!text) set(flag, false);
        else if (markDraft) set(flag, true);
        else if (confirmed.has(name)) set(flag, false);
        // otherwise: the flag stays as it was (C5)
      } else if (confirmed.has(name)) {
        set(flag, false);
      }
    }

    // The row is created at registration; this covers an account from before.
    await db.query("insert into app.assistant_profiles (user_id) values ($1) on conflict (user_id) do nothing", [
      principal.userId,
    ]);
    const row = await db.maybe(
      `update app.assistant_profiles set ${sets.join(", ")} where user_id = $1 returning ${PROFILE_COLUMNS}`,
      values,
    );
    if (!row) throw problem.notFound("assistant profile");

    await audit({
      actorUserId: principal.userId,
      workspaceId: principal.workspaceId,
      action: "settings.changed",
      metadata: { surface: "assistant", mark_draft: markDraft, confirmed: [...confirmed] },
    });
    return row;
  });
});

// ---------------------------------------------------------------------------
// Knowledge base. FR-RTA-020–024
// ---------------------------------------------------------------------------
const MIME_BY_FORMAT: Record<DocumentFormat, string> = {
  text: "text/plain",
  csv: "text/csv",
  json: "application/json",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  pdf: "application/pdf",
  doc: "application/msword",
};

/**
 * POST /assistant/kb — accepted by documents.ts's detectFormat, which reads
 * the extension where the browser's MIME type is unhelpful. The old check
 * matched the MIME type alone and so refused CSV from Windows, which sends
 * `application/vnd.ms-excel`. Text is extracted and indexed by the embed
 * worker through documents.extractText — PDF, DOCX, and legacy .doc
 * approximately (said so on the document).
 */
export const POST_kb = route(
  async ({ principal, request }) => {
    // Writes are admin-only (RLS enforces it); refusing first gives the real
    // reason instead of an internal_error after the storage write.
    requireAdmin(principal);
    const form = await request.formData().catch(() => null);
    const file = form?.get("file");
    if (!(file instanceof File)) throw problem.validation("Expected a file field.");
    if (file.size === 0) throw problem.validation("The file is empty.", { code: "file_empty" });
    if (file.size > KB_MAX_BYTES) {
      throw new ProblemError("payload_too_large", `Files must be at most ${KB_MAX_BYTES / 1024 / 1024} MB.`, {
        max_bytes: KB_MAX_BYTES,
      });
    }
    const ext = (file.name.split(".").pop() ?? "").toLowerCase();
    const format = detectFormat(file.type || "application/octet-stream", file.name);
    if (!format || !ACCEPTED_DOCUMENT_EXTENSIONS.includes(ext)) {
      throw new ProblemError("unsupported_media_type", "Unsupported document type.", {
        accepted: ACCEPTED_DOCUMENT_EXTENSIONS,
      });
    }

    const plan = await withUser(principal.userId, (db) => readPlan(db, principal.planCode));
    if (!entitlementsFrom(plan.features).kb) throw problem.planRequired("kb");

    // Stored before the row is written: if the insert fails, an orphan object is
    // recoverable, whereas a row pointing at nothing is not.
    const documentId = ulid();
    const key = `${principal.workspaceId}/kb/${documentId}`;
    const mime = MIME_BY_FORMAT[format];
    const bytes = Buffer.from(await file.arrayBuffer());
    const stored = await putObject(BUCKETS.kb, key, bytes, mime);
    const approximate = format === "doc";

    const row = await withUser(principal.userId, (db) =>
      db.one<{ id: string; created_at: string }>(
        `insert into app.kb_documents
           (id, workspace_id, filename, mime, bytes, storage_key, uploaded_by, format, approximate)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9) returning id, created_at`,
        [documentId, principal.workspaceId, file.name.slice(0, 300), mime, stored.bytes, key, principal.userId, format, approximate],
      ),
    );

    // Tenant predicate: the job payload is the RLS-inserted document and the caller's workspace.
    await withServiceTx((db) =>
      enqueue(db, QUEUES.embed, { kind: "kb", document_id: row.id, workspace_id: principal.workspaceId }),
    );
    // Index now, not at the next cron tick: "Processing" that waits a minute
    // for the queue reads as a hang on the screen.
    drainSoon([QUEUES.embed]);

    const name = file.name.slice(0, 300);
    return {
      id: row.id,
      filename: name,
      name,
      bytes: stored.bytes,
      size: stored.bytes,
      mime,
      format,
      approximate,
      index_status: "pending",
      indexed_at: null,
      index_error: null,
      created_at: row.created_at,
    };
  },
  { status: 201 },
);

/** DELETE /assistant/kb/:id — the document and its embeddings. [FR-RTA-023] */
export const DELETE_kb = route(async ({ principal, params }) => {
  const doc = await withUser(principal.userId, async (db) => {
    const row = await db.maybe<{ storage_key: string }>(
      "delete from app.kb_documents where id = $1 and workspace_id = $2 returning storage_key",
      [params.id, principal.workspaceId],
    );
    if (!row) throw problem.notFound("document");
    // The embeddings cascade on kb_document_id, so there is no second delete to
    // forget — a document whose text survived in the index would keep informing
    // suggestions after the user removed it.
    return row;
  });

  await removeObjects(BUCKETS.kb, [doc.storage_key]);
  return { ok: true };
});

export const GET_kbUrl = route(async ({ principal, params }) => {
  const doc = await withUser(principal.userId, async (db) => {
    const row = await db.maybe<{ storage_key: string; filename: string }>(
      "select storage_key, filename from app.kb_documents where id = $1 and workspace_id = $2",
      [params.id, principal.workspaceId],
    );
    if (!row) throw problem.notFound("document");
    return row;
  });
  const url = await signRead(BUCKETS.kb, doc.storage_key);
  await audit({
    actorUserId: principal.userId,
    workspaceId: principal.workspaceId,
    action: "kb.url_issued",
    targetType: "kb_document",
    targetId: params.id,
  });
  return { url, filename: doc.filename };
});

// ---------------------------------------------------------------------------
// The live channel. §12.1
// ---------------------------------------------------------------------------

/** GET /sessions/:id/assistant — what the live page needs to decide what to show. */
export const GET_sessionAssistant = route(async ({ principal, params }) => {
  const ctx = await loadContext(principal, params.id);
  return describeContext(ctx, runtime(params.id).muted);
});

/**
 * PATCH /sessions/:id/assistant {enabled} — switches the assistant on or off
 * for the owner's meeting. FR-RTA-001, FR-RTA-016
 */
export const PATCH_sessionAssistant = route(async ({ principal, params, request }) => {
  const body = await readJson(request);
  if (typeof body.enabled !== "boolean") throw problem.validation("enabled must be true or false.", { field: "enabled" });
  const ctx = await loadContext(principal, params.id);
  if (!ctx.canWrite) throw problem.forbidden("Only the meeting's owner can change this.");
  if (body.enabled && !ctx.entitled.assistant) throw problem.planRequired("assistant");

  const row = await withUser(principal.userId, (db) =>
    db.maybe<{ assistant_enabled: boolean }>(
      "update app.sessions set assistant_enabled = $2 where id = $1 and owner_user_id = $3 returning assistant_enabled",
      [params.id, body.enabled, principal.userId],
    ),
  );
  if (!row) throw problem.notFound("session");
  publish(params.id, { type: "state", data: { assistant_enabled: row.assistant_enabled } });
  return { assistant_enabled: row.assistant_enabled };
});

/** GET /sessions/:id/assistant/stream — server → client, as SSE. */
export const GET_assistantStream = route(async ({ principal, params, request }) =>
  openAssistantStream(principal, params.id, request),
);

export const GET_liveNotes = route(async ({ principal, params }) => getLiveNotes(principal, params.id));

const EVENT_TYPES = ["window", "help_now", "summarise_now", "live_notes", "feedback", "mute_suggestions", "speaking", "window_diag"] as const;

/**
 * POST /sessions/:id/assistant/events — client → server, one message per
 * request, named as in §12.1. Suggestions produced here are also returned in
 * the response, so a client whose stream is on another instance (or
 * reconnecting) still gets them; it de-duplicates by id.
 */
export const POST_assistantEvent = route(async ({ principal, params, request }) => {
  const body = await readJson(request);
  const t = field.enum(body, "t", EVENT_TYPES);
  const sessionId = params.id;

  switch (t) {
    case "live_notes": {
      slidingWindow(`live-notes:${principal.userId}`, 6, 60);
      return updateLiveNotes(principal, sessionId, parseSegments(body.segments));
    }
    case "window": {
      const outcome = await handleWindow(principal, sessionId, {
        segments: parseSegments(body.segments),
        speakingMs: typeof body.speaking_ms === "number" ? body.speaking_ms : undefined,
        muted: body.muted === true,
      });
      return outcome.fired ? { fired: true, suggestion: outcome.suggestion } : { fired: false, reason: outcome.reason };
    }
    case "help_now": {
      slidingWindow(`help:${principal.userId}`, 12, 60);
      // What to answer (the default) or what to ask — the floating window offers both.
      const intent = field.enum(body, "intent", HELP_INTENTS, "answer");
      const outcome = await handleHelpNow(principal, sessionId, { segments: parseSegments(body.segments), intent });
      return outcome.fired ? { fired: true, suggestion: outcome.suggestion } : { fired: false, reason: outcome.reason };
    }
    case "summarise_now": {
      slidingWindow(`recap:${principal.userId}`, 6, 60);
      return handleInterim(principal, sessionId, { segments: parseSegments(body.segments) });
    }
    case "feedback": {
      const id = field.string(body, "id", { max: 26 });
      const v = field.int(body, "v", { min: -1, max: 1 });
      if (v === 0) throw problem.validation("v must be -1 or 1.", { field: "v" });
      return handleFeedback(principal, sessionId, id, v as 1 | -1);
    }
    case "mute_suggestions":
      return handleMute(principal, sessionId, field.bool(body, "on", true));
    case "speaking":
      return handleSpeaking(principal, sessionId, field.int(body, "ms", { min: 0, max: 3_600_000 }));
    case "window_diag": {
      // Why the chat link's tab could not open the floating window on its own:
      // browser state only, as flags and short tokens. Written to the log.
      slidingWindow(`window-diag:${principal.userId}`, 6, 60);
      const flag = (key: string) => (typeof body[key] === "boolean" ? body[key] : null);
      const token = (key: string, max: number) =>
        typeof body[key] === "string" ? String(body[key]).replace(/[^\w .;:/()-]/g, "").slice(0, max) : null;
      log.info("assistant window diagnostics", {
        session_id: sessionId,
        user_id: principal.userId,
        stage: token("stage", 24),
        opened: flag("opened"),
        error: token("error", 40),
        activation: flag("activation"),
        been_active: flag("been_active"),
        visible: flag("visible"),
        focused: flag("focused"),
        native_open: flag("native_open"),
        pip_api: flag("pip_api"),
        history: typeof body.history === "number" ? Math.min(99, Math.max(0, Math.trunc(body.history))) : null,
        ms_since_load: typeof body.ms_since_load === "number" ? Math.min(600_000, Math.max(0, Math.trunc(body.ms_since_load))) : null,
        ua: token("ua", 200),
      });
      return { logged: true };
    }
  }
});

/** POST /assistant/preview — FR-RTA-011's "try it" on the configuration screen. */
export const POST_preview = route(async ({ principal, request }) => {
  slidingWindow(`preview:${principal.userId}`, 10, 60);
  const body = await readJson(request);
  return previewSuggestion(principal, {
    meetingType: field.enum(body, "meeting_type", MEETING_TYPES, "general"),
    customMeetingType: field.optionalString(body, "custom_meeting_type", { max: 120 }) ?? "",
    style: field.enum(body, "style", STYLES, "professional"),
    objective: field.optionalString(body, "objective", { max: 2000 }) ?? "",
    businessContext: field.optionalString(body, "business_context", { max: 4000 }) ?? "",
  });
});

// ---------------------------------------------------------------------------
// Earlier request/response endpoints, kept for existing callers. Both now run
// the same pipeline as the live channel, with its gates.
// ---------------------------------------------------------------------------

/** POST /assistant/suggest {session_id, window|segments, force} */
export const POST_suggest = route(async ({ principal, request }) => {
  const body = await readJson(request);
  const sessionId = field.string(body, "session_id", { max: 26 });
  const segments = parseSegments(body.segments, body.window);
  const force = field.bool(body, "force", false);
  const outcome = force
    ? await handleHelpNow(principal, sessionId, { segments })
    : await handleWindow(principal, sessionId, { segments });
  return outcome.fired
    ? { should_suggest: true, ...outcome.suggestion }
    : { should_suggest: false, reason: outcome.reason };
});

/** POST /assistant/recap {session_id, window|segments} — gated on live_interim. FR-RTA-004 */
export const POST_recap = route(async ({ principal, request }) => {
  const body = await readJson(request);
  const sessionId = field.string(body, "session_id", { max: 26 });
  const result = await handleInterim(principal, sessionId, { segments: parseSegments(body.segments, body.window) });
  return { points: result.points };
});

/** POST /assistant/suggestions/:id/feedback — the signal that tunes cadence. */
export const POST_suggestionFeedback = route(async ({ principal, params, request }) => {
  const body = await readJson(request);
  const value = field.int(body, "feedback", { min: -1, max: 1 });
  if (value === 0) throw problem.validation("feedback must be -1 or 1.");

  return withUser(principal.userId, async (db) => {
    const row = await db.maybe(
      `update app.suggestions set feedback = $2 where id = $1
         and session_id in (select id from app.sessions where owner_user_id = $3)
       returning id`,
      [params.id, value, principal.userId],
    );
    if (!row) throw problem.notFound("suggestion");
    return { ok: true };
  });
});
