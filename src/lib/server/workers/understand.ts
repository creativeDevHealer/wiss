import "server-only";
import { withService, withServiceTx, withWorkspace } from "../db";
import { enqueue, idempotencyKey, QUEUES } from "../jobs";
import { failSession, transition } from "../sessions";
import { BUCKETS, getObject } from "../storage";
import { indexDocument, indexSession } from "../retrieval";
import { countWords, extractActionItems, loadSessionForSummary, storeSummary, summarise } from "../understand";
import { scheduleDelivery, notify } from "../notify";
import { LlmInvalidOutputError } from "../adapters/llm";
import { isSummaryLength, isSummaryTemplate, type SummaryLength } from "../prompts";
import { extractText } from "../documents";
import type { Handler, HandlerMap } from "./types";

/**
 * Understanding: summaries, action items, embeddings. §10, §11
 *
 * Split out of the former single workers.ts; the runner in ./index.ts merges
 * every module's handler map. See ./index.ts for the two rules that hold in
 * every handler (idempotent; every dead letter reaches a failure state).
 */

// ---------------------------------------------------------------------------
// Regeneration runs (0025). The row the workspace watches while a summary is
// being made — the only visible state a regeneration of a `ready` meeting has.
// ---------------------------------------------------------------------------

/** Marks the run running, creating one for an automatic run. Null when it already finished. */
async function startRun(
  workspaceId: string,
  sessionId: string,
  runId: string | undefined,
  settings: { template: string; length: SummaryLength },
  forced: boolean,
): Promise<string | null> {
  // Tenant predicate: session_id and workspace_id on every statement.
  return withWorkspace(workspaceId, async (db) => {
    if (runId) {
      const row = await db.maybe<{ id: string; status: string }>(
        "select id, status from app.summary_runs where id = $1 and session_id = $2 and workspace_id = $3",
        [runId, sessionId, workspaceId],
      );
      if (row?.status === "done") return null; // a redelivery after success
      if (row) {
        await db.query(
          `update app.summary_runs
              set status = 'running', started_at = now(), template = $3, length = $4, error_code = null
            where id = $1 and workspace_id = $2`,
          [runId, workspaceId, settings.template, settings.length],
        );
        return runId;
      }
    }
    const created = await db.one<{ id: string }>(
      `insert into app.summary_runs (session_id, workspace_id, template, length, status, forced, started_at)
       values ($1, $2, $3, $4, 'running', $5, now()) returning id`,
      [sessionId, workspaceId, settings.template, settings.length, forced],
    );
    return created.id;
  });
}

async function finishRun(
  workspaceId: string,
  runId: string,
  status: "done" | "failed" | "queued",
  errorCode: string | null,
  version: number | null = null,
  detail: string | null = null,
): Promise<void> {
  // Tenant predicate: the run id and its workspace.
  await withWorkspace(workspaceId, (db) =>
    db.query(
      `update app.summary_runs
          set status = $3, error_code = $4, version = coalesce($5, version), error_detail = $6,
              finished_at = case when $3 = 'queued' then null else now() end
        where id = $1 and workspace_id = $2`,
      [runId, workspaceId, status, errorCode, version, detail],
    ),
  );
}

/** The run's template, when a specialised one gave way to the general one. */
async function retemplateRun(workspaceId: string, runId: string, template: string): Promise<void> {
  // Tenant predicate: the run id and its workspace.
  await withWorkspace(workspaceId, (db) =>
    db.query("update app.summary_runs set template = $3 where id = $1 and workspace_id = $2", [runId, workspaceId, template]),
  );
}

/**
 * Fewer words than this and there is nothing to summarise: a meeting that never
 * started, or one line of "can you hear me?". Anything above it is summarised —
 * understand.ts explains why a short transcript is not held to the paraphrase
 * floor that would otherwise reject every summary of it.
 */
const MIN_SUMMARY_WORDS = 12;

/**
 * No summary, but the meeting is not lost: its recording and transcript are
 * complete, so it becomes `ready` without one — the state a meeting reaches
 * with auto-summarise off — and the summary panel shows the run's reason with
 * "Try again". A meeting already `ready` keeps whatever summary it has.
 */
async function readyWithoutSummary(
  workspaceId: string,
  sessionId: string,
  runId: string,
  code: string,
  detail: string | null = null,
): Promise<void> {
  await finishRun(workspaceId, runId, "failed", code, null, detail);
  // Tenant predicate: the session's primary key from the job payload.
  await withServiceTx((db) => transition(db, sessionId, ["summarising", "transcribed"], "ready"));
}

// ---------------------------------------------------------------------------
// understand.summarise — §10
// ---------------------------------------------------------------------------
const summariseSession: Handler = async (payload, job) => {
  const sessionId = payload.session_id!;

  const loaded = await loadSessionForSummary(sessionId);
  if (!loaded) return { skipped: "session_gone" };
  const workspaceId = loaded.session.workspace_id;

  // A regeneration names its template and length; the automatic run takes the
  // session's and the owner's settings (FR-SUM-005, FR-SUM-007).
  const settings = {
    template: isSummaryTemplate(payload.template) ? payload.template : loaded.settings.template,
    length: isSummaryLength(payload.length) ? payload.length : loaded.settings.length,
  };
  const runId = await startRun(workspaceId, sessionId, payload.run_id as string | undefined, settings, payload.forced === true);
  if (runId === null) return { skipped: "run_already_done" };

  if (!loaded.utterances.length) {
    await finishRun(workspaceId, runId, "failed", "media_empty");
    await failSession(sessionId, "media_empty", "no utterances to summarise");
    return { failed: "media_empty" };
  }

  const words = countWords(loaded.utterances);
  if (words < MIN_SUMMARY_WORDS) {
    await readyWithoutSummary(workspaceId, sessionId, runId, "too_short");
    return { skipped: "too_short", words };
  }

  const summariseWith = (template: string) =>
    summarise({
      title: loaded.session.title.trim() || "Meeting",
      template,
      length: settings.length,
      language: loaded.session.language,
      durationSeconds: loaded.session.duration_seconds ?? 0,
      participants: loaded.participants.map((p) => p.display_name),
      utterances: loaded.utterances,
      // §19.3: validation samples carry the ids, so an alert points at meetings.
      context: { workspaceId, sessionId },
    });

  let summary;
  let actions;
  try {
    // Independent reads of the same transcript: parallel work keeps the two
    // model calls from consuming the serverless window back to back. Settle
    // both before handling an error so no late rejection escapes the worker.
    const results = await Promise.allSettled([
      (async () => {
        try {
          return await summariseWith(settings.template);
        } catch (err) {
          if (!(err instanceof LlmInvalidOutputError) || settings.template === "general") throw err;
          console.warn(`[summarise] ${sessionId}: ${settings.template} template refused, trying general: ${err.detail.slice(0, 200)}`);
          settings.template = "general";
          await retemplateRun(workspaceId, runId, "general");
          return summariseWith("general");
        }
      })(),
      extractActionItems({
        language: loaded.session.language,
        startedAt: loaded.session.started_at,
        participants: loaded.participants,
        utterances: loaded.utterances,
        context: { workspaceId, sessionId },
      }),
    ]);
    if (results[0].status === "rejected") throw results[0].reason;
    if (results[1].status === "rejected") throw results[1].reason;
    summary = results[0].value;
    actions = results[1].value;
  } catch (err) {
    if (err instanceof LlmInvalidOutputError) {
      // §10.2 step 5: nothing is stored, and the failure has its own code — on
      // the run, which carries the reason to the screen. The meeting is not
      // failed for it: a summary that did not hold up is not a lost meeting.
      await readyWithoutSummary(workspaceId, sessionId, runId, "llm_invalid_output", err.detail.slice(0, 500));
      console.warn(`[summarise] ${sessionId}: ${err.detail.slice(0, 300)}`);
      return { failed: "llm_invalid_output" };
    }
    // Transport, rate limit, configuration: the queue's retry policy decides,
    // and the dead letter maps to llm_failed (below). The run says which.
    const last = job.attempts >= job.max_attempts;
    await finishRun(workspaceId, runId, last ? "failed" : "queued", last ? "llm_failed" : null);
    throw err;
  }

  const stored = await storeSummary(workspaceId, sessionId, settings, summary, actions);
  await finishRun(workspaceId, runId, "done", null, stored.version);

  // Tenant predicate: the session's primary key from the job payload.
  const reachedReady = await withServiceTx(async (db) => {
    const moved = await transition(db, sessionId, ["summarising", "transcribed"], "ready");
    await enqueue(
      db,
      QUEUES.embed,
      { session_id: sessionId, workspace_id: workspaceId },
      { key: idempotencyKey(QUEUES.embed, ["summary", sessionId, String(stored.version)]) },
    );
    return moved !== null;
  });

  // "Your summary is ready" is news once. A regeneration the user started
  // from the workspace does not notify them again.
  if (reachedReady) {
    await notify(loaded.session.owner_user_id, {
      kind: "ready",
      title: "session.ready",
      // The name the summary just gave an untitled meeting, when it gave one:
      // the title loaded before summarising is the empty one it replaced.
      body: stored.title ?? loaded.session.title,
      sessionId,
      workspaceId,
    });
  }

  // Delivery is enqueued, never sent from inside a transaction. §17 And only
  // when the new version is the primary one: §10.5 keeps a user-edited summary
  // as the one that goes out, so a regeneration offered alongside it is not
  // mailed to anyone.
  const delivery = stored.isPrimary
    ? await scheduleDelivery(sessionId, stored.version)
    : { queued: 0, skipped: ["an edited or adopted version is primary"] };

  return {
    version: stored.version,
    template: settings.template,
    length: settings.length,
    key_points: summary.value.key_points.length,
    actions: actions.items.length,
    named: stored.title !== null,
    delivery,
  };
};

// ---------------------------------------------------------------------------
// understand.embed — §11.1
// ---------------------------------------------------------------------------
const embedContent: Handler = async (payload) => {
  if (payload.kind === "kb") {
    const documentId = payload.document_id as string;
    // Tenant predicate: the document id from the job payload.
    const doc = await withService((db) =>
      db.maybe<{ storage_key: string; workspace_id: string; mime: string; filename: string }>(
        "select storage_key, workspace_id, mime, filename from app.kb_documents where id = $1",
        [documentId],
      ),
    );
    if (!doc) return { skipped: "document_gone" };

    try {
      const bytes = await getObject(BUCKETS.kb, doc.storage_key);
      const { text } = await extractText(bytes, doc.mime, doc.filename);
      if (!text.trim()) {
        // Tenant predicate: the document id from the job payload.
        await withService((db) =>
          db.query("update app.kb_documents set index_error = $2 where id = $1", [
            documentId,
            "no extractable text",
          ]),
        );
        return { skipped: "no_text" };
      }
      const chunks = await indexDocument(doc.workspace_id, documentId, text);
      return { document_id: documentId, chunks };
    } catch (err) {
      // The failure is recorded on the document, so the assistant screen can
      // say which file did not index instead of silently ignoring it.
      // Tenant predicate: the document id from the job payload.
      await withService((db) =>
        db.query("update app.kb_documents set index_error = $2 where id = $1", [
          documentId,
          String(err).slice(0, 500),
        ]),
      );
      throw err;
    }
  }

  const chunks = await indexSession(payload.workspace_id!, payload.session_id!);
  return { session_id: payload.session_id, chunks };
};

export const understandHandlers: HandlerMap = {
  [QUEUES.summarise]: { run: summariseSession, deadLetterCode: "llm_failed" },
  [QUEUES.embed]: { run: embedContent },
};
