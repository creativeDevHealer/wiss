import "server-only";
import { withUser, withServiceTx } from "../db";
import { route, readJson, field, clientIp } from "../http";
import { problem } from "../problem";
import { requireWriter } from "../auth";
import { audit } from "../audit";
import { enqueue, idempotencyKey, QUEUES } from "../jobs";
import { normaliseForStorage } from "../hebrew";

/** Transcript, speaker and summary edits. §16.2 */

/**
 * PATCH /utterances/:id
 *
 * Preserves `text_original` and flags the summary stale. §10.5: a transcript
 * edit does not silently invalidate a summary — the session records that a newer
 * transcript exists and the interface offers regeneration.
 *
 * The edit is stored in the §9.4 storage form, like every recogniser's output,
 * so search treats a corrected line exactly as it treats an uncorrected one.
 */
export const PATCH_utterance = route(async ({ principal, params, request }) => {
  requireWriter(principal);
  const body = await readJson(request);
  const text = normaliseForStorage(field.string(body, "text", { max: 10_000 }));
  if (!text) throw problem.validation("text cannot be empty.", { field: "text" });

  const row = await withUser(principal.userId, async (db) => {
    const updated = await db.maybe<{ id: string; session_id: string; workspace_id: string; text: string }>(
      `update app.utterances
          set text = $2,
              -- Written once. A second edit must not overwrite the recogniser's
              -- output with the first edit, or the original is lost for good.
              text_original = coalesce(text_original, text),
              edited_by = $3,
              edited_at = now()
        where id = $1
        returning id, session_id, workspace_id, text`,
      [params.id, text, principal.userId],
    );
    if (!updated) throw problem.notFound("utterance");

    await db.query("update app.sessions set summary_stale = true where id = $1", [updated.session_id]);
    return updated;
  });

  // The transcript changed, so the index must too, or search keeps returning
  // the recogniser's mistake.
  // Tenant predicate: the job payload comes from the utterance updated under RLS above.
  await withServiceTx((db) =>
    enqueue(
      db,
      QUEUES.embed,
      { session_id: row.session_id, workspace_id: row.workspace_id },
      { key: idempotencyKey(QUEUES.embed, ["session", row.session_id, Date.now()]), delaySeconds: 30 },
    ),
  );

  await audit({
    actorUserId: principal.userId,
    workspaceId: principal.workspaceId,
    action: "transcript.edited",
    targetType: "session",
    targetId: row.session_id,
    ip: clientIp(request),
    metadata: { utterance_id: params.id },
  });
  return { ok: true, text: row.text, summary_stale: true };
});

/** PATCH /participants/:id — renames a speaker across the whole session. FR-ASR-013 */
export const PATCH_participant = route(async ({ principal, params, request }) => {
  requireWriter(principal);
  const body = await readJson(request);

  return withUser(principal.userId, async (db) => {
    const sets: string[] = [];
    const values: unknown[] = [params.id];
    const displayName = field.optionalString(body, "display_name", { max: 200 });
    if (displayName !== undefined) {
      if (!displayName) throw problem.validation("display_name cannot be empty.", { field: "display_name" });
      values.push(normaliseForStorage(displayName));
      sets.push(`display_name = $${values.length}`);
    }
    if ("email" in body) {
      const email = body.email === null || body.email === "" ? null : field.optionalString(body, "email", { max: 320 });
      if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
        throw problem.validation("email is not an address.", { field: "email" });
      }
      values.push(email ?? null);
      sets.push(`email = $${values.length}`);
    }
    if (!sets.length) throw problem.validation("No writable fields in the request.");

    const row = await db.maybe(
      `update app.participants set ${sets.join(", ")} where id = $1
        returning id, display_name, email, speaker_label, is_organiser, user_id`,
      values,
    );
    if (!row) throw problem.notFound("participant");
    return row;
  });
});

// ---------------------------------------------------------------------------
// Summaries
// ---------------------------------------------------------------------------

const SUMMARY_COLUMNS = `
  id, session_id, version, template, length, overview, overview_citations, key_points,
  decisions, open_questions, sections, model, prompt_version, generated_at, edited_at,
  adopted_at, id = app.primary_summary_id(session_id) as is_primary`;

type Block = { text: string; citations: string[]; person?: string };

/** A list of cited blocks, as the editor sends it. Citations are kept as given; text is required. */
function blockList(value: unknown, name: string): Block[] {
  if (!Array.isArray(value) || value.length > 40) {
    throw problem.validation(`${name} must be a list of at most 40 items.`, { field: name });
  }
  return value.map((item, i) => {
    const b = item as Record<string, unknown>;
    if (!b || typeof b.text !== "string" || !b.text.trim() || b.text.length > 1000) {
      throw problem.validation(`${name}[${i}].text is required (1–1000 characters).`, { field: name });
    }
    const citations = Array.isArray(b.citations) ? b.citations.filter((c): c is string => typeof c === "string") : [];
    const out: Block = { text: b.text.trim(), citations };
    if (typeof b.person === "string") out.person = b.person.slice(0, 80);
    return out;
  });
}

/**
 * PATCH /summaries/:id — a user edit.
 *
 * Sets `edited_at`, which makes this version primary (0025's
 * primary_summary_id) and protects it from regeneration: §10.5 says the edited
 * copy is usually the one that was sent to a client, so a new generation is
 * offered alongside it rather than replacing it.
 */
export const PATCH_summary = route(async ({ principal, params, request }) => {
  requireWriter(principal);
  const body = await readJson(request);

  return withUser(principal.userId, async (db) => {
    const sets: string[] = ["edited_at = now()"];
    const values: unknown[] = [params.id];
    values.push(principal.userId);
    sets.push(`edited_by = $${values.length}`);

    const overview = field.optionalString(body, "overview", { max: 5000 });
    if (overview !== undefined) {
      if (!overview) throw problem.validation("overview cannot be empty.", { field: "overview" });
      values.push(overview);
      sets.push(`overview = $${values.length}`);
    }
    for (const key of ["key_points", "decisions", "open_questions"] as const) {
      if (key in body) {
        values.push(JSON.stringify(blockList(body[key], key)));
        sets.push(`${key} = $${values.length}`);
      }
    }
    if ("sections" in body) {
      const raw = body.sections;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        throw problem.validation("sections must be an object of lists.", { field: "sections" });
      }
      const sections = Object.fromEntries(
        Object.entries(raw as Record<string, unknown>)
          .filter(([k]) => /^[a-z_]{1,40}$/.test(k))
          .map(([k, v]) => [k, blockList(v, `sections.${k}`)]),
      );
      values.push(JSON.stringify(sections));
      sets.push(`sections = $${values.length}`);
    }

    const row = await db.maybe(
      `update app.summaries set ${sets.join(", ")} where id = $1 returning ${SUMMARY_COLUMNS}`,
      values,
    );
    if (!row) throw problem.notFound("summary");

    await audit({
      actorUserId: principal.userId,
      workspaceId: principal.workspaceId,
      action: "summary.edited",
      targetType: "summary",
      targetId: params.id,
    });
    return row;
  });
});

/** GET /summaries/:id — a specific version, for the version history. FR-SUM-004 */
export const GET_summary = route(async ({ principal, params }) =>
  withUser(principal.userId, async (db) => {
    const row = await db.maybe(`select ${SUMMARY_COLUMNS} from app.summaries where id = $1`, [params.id]);
    if (!row) throw problem.notFound("summary");
    return row;
  }),
);

/**
 * POST /summaries/:id/adopt — makes a version the one shown, sent and
 * exported. §10.5: the user decides when a regeneration replaces their edited
 * copy; nothing replaces it on its own.
 */
export const POST_adoptSummary = route(async ({ principal, params, request }) => {
  requireWriter(principal);
  const row = await withUser(principal.userId, async (db) => {
    // The write policy admits only a meeting the caller may write (A1/A2).
    const updated = await db.maybe<{ id: string; session_id: string; workspace_id: string; version: number }>(
      "update app.summaries set adopted_at = now() where id = $1 returning id, session_id, workspace_id, version",
      [params.id],
    );
    if (!updated) throw problem.notFound("summary");
    return updated;
  });

  // The embedded summary follows the primary version. §11.1
  // Tenant predicate: the payload comes from the summary updated under RLS above.
  await withServiceTx((db) =>
    enqueue(
      db,
      QUEUES.embed,
      { session_id: row.session_id, workspace_id: row.workspace_id },
      { key: idempotencyKey(QUEUES.embed, ["summary", row.session_id, row.id, Date.now()]) },
    ),
  );

  await audit({
    actorUserId: principal.userId,
    workspaceId: principal.workspaceId,
    action: "summary.adopted",
    targetType: "summary",
    targetId: row.id,
    ip: clientIp(request),
    metadata: { session_id: row.session_id, version: row.version },
  });
  return { id: row.id, version: row.version, primary: true };
});
