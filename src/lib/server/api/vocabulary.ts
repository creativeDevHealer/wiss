import "server-only";
import { withUser } from "../db";
import { route, readJson, field } from "../http";
import { problem } from "../problem";
import { requireWriter } from "../auth";
import { audit } from "../audit";
import { readPlan, requireFeature } from "../quota";
import { cleanTerm, MAX_TERMS_PER_WORKSPACE, termKey } from "../vocabulary";

/**
 * Custom vocabulary. FR-ASR-005, FR-ASR-006
 *
 * The workspace's key terms, and the suggestions harvested from corrected
 * transcripts (calendar names are no longer read). Reading is open to every member (the
 * settings screen explains what the plan does or does not include); adding a
 * term needs the `custom_vocab` feature, because that is what injects it into
 * the recogniser.
 */

export const GET_vocabulary = route(async ({ principal }) =>
  withUser(principal.userId, async (db) => {
    const plan = await readPlan(db, principal.planCode);
    const terms = await db.query(
      `select id, term, source, created_at from app.vocabulary_terms
        where workspace_id = $1 order by lower(term)`,
      [principal.workspaceId],
    );
    const suggestions = await db.query(
      `select s.id, s.term, s.source, s.occurrences, s.last_seen_at
         from app.vocabulary_suggestions s
        where s.workspace_id = $1 and s.accepted_at is null and s.dismissed_at is null
          and not exists (select 1 from app.vocabulary_terms t
                           where t.workspace_id = s.workspace_id and t.term_key = s.term_key)
        order by s.occurrences desc, s.last_seen_at desc
        limit 30`,
      [principal.workspaceId],
    );
    return {
      entitled: !!plan.features?.custom_vocab,
      max_terms: MAX_TERMS_PER_WORKSPACE,
      data: terms.rows,
      suggestions: suggestions.rows,
    };
  }),
);

async function addTerm(
  userId: string,
  workspaceId: string,
  planCode: string,
  raw: string,
  source: "manual" | "suggestion",
) {
  const term = cleanTerm(raw);
  if (!term) throw problem.validation("A term is 1–60 characters and contains a letter.", { field: "term" });
  const key = termKey(term);
  return withUser(userId, async (db) => {
    await requireFeature(db, planCode, "custom_vocab");
    const count = await db.one<{ n: number }>(
      "select count(*)::int as n from app.vocabulary_terms where workspace_id = $1",
      [workspaceId],
    );
    if (count.n >= MAX_TERMS_PER_WORKSPACE) {
      throw problem.conflict(`The vocabulary holds at most ${MAX_TERMS_PER_WORKSPACE} terms.`, {
        max_terms: MAX_TERMS_PER_WORKSPACE,
      });
    }
    const inserted = await db.maybe<{ id: string; term: string; source: string; created_at: Date }>(
      `insert into app.vocabulary_terms (workspace_id, term, term_key, source, created_by)
       values ($1,$2,$3,$4,$5)
       on conflict (workspace_id, term_key) do nothing
       returning id, term, source, created_at`,
      [workspaceId, term, key, source, userId],
    );
    const row =
      inserted ??
      (await db.one<{ id: string; term: string; source: string; created_at: Date }>(
        "select id, term, source, created_at from app.vocabulary_terms where workspace_id = $1 and term_key = $2",
        [workspaceId, key],
      ));
    await db.query(
      `update app.vocabulary_suggestions set accepted_at = coalesce(accepted_at, now())
        where workspace_id = $1 and term_key = $2`,
      [workspaceId, key],
    );
    return { row, created: !!inserted };
  });
}

export const POST_vocabulary = route(
  async ({ principal, request }) => {
    requireWriter(principal);
    const body = await readJson(request);
    const { row, created } = await addTerm(
      principal.userId,
      principal.workspaceId,
      principal.planCode,
      field.string(body, "term", { max: 200 }),
      "manual",
    );
    if (created) {
      await audit({
        actorUserId: principal.userId,
        workspaceId: principal.workspaceId,
        action: "vocabulary.changed",
        targetType: "vocabulary_term",
        targetId: row.id,
        metadata: { op: "added" },
      });
    }
    return row;
  },
  { status: 201, idempotent: true },
);

export const DELETE_vocabulary = route(async ({ principal, params }) => {
  requireWriter(principal);
  const removed = await withUser(principal.userId, (db) =>
    db.maybe<{ id: string }>(
      "delete from app.vocabulary_terms where id = $1 and workspace_id = $2 returning id",
      [params.id, principal.workspaceId],
    ),
  );
  if (!removed) throw problem.notFound("vocabulary term");
  await audit({
    actorUserId: principal.userId,
    workspaceId: principal.workspaceId,
    action: "vocabulary.changed",
    targetType: "vocabulary_term",
    targetId: removed.id,
    metadata: { op: "removed" },
  });
  return { ok: true };
});

export const POST_acceptSuggestion = route(async ({ principal, params }) => {
  requireWriter(principal);
  const suggestion = await withUser(principal.userId, (db) =>
    db.maybe<{ term: string }>(
      `select term from app.vocabulary_suggestions
        where id = $1 and workspace_id = $2 and dismissed_at is null`,
      [params.id, principal.workspaceId],
    ),
  );
  if (!suggestion) throw problem.notFound("suggestion");
  const { row } = await addTerm(principal.userId, principal.workspaceId, principal.planCode, suggestion.term, "suggestion");
  await audit({
    actorUserId: principal.userId,
    workspaceId: principal.workspaceId,
    action: "vocabulary.changed",
    targetType: "vocabulary_term",
    targetId: row.id,
    metadata: { op: "accepted_suggestion" },
  });
  return row;
});

export const POST_dismissSuggestion = route(async ({ principal, params }) => {
  requireWriter(principal);
  const row = await withUser(principal.userId, (db) =>
    db.maybe<{ id: string }>(
      `update app.vocabulary_suggestions set dismissed_at = now()
        where id = $1 and workspace_id = $2 returning id`,
      [params.id, principal.workspaceId],
    ),
  );
  if (!row) throw problem.notFound("suggestion");
  return { ok: true };
});
