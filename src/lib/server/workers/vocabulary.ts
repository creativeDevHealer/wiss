import "server-only";
import { withService, withWorkspace } from "../db";
import { QUEUES } from "../jobs";
import { suggestTerms, tokensAdded } from "../vocabulary";
import type { Handler, HandlerMap } from "./types";

/**
 * maintenance.vocabulary_harvest — FR-ASR-006
 *
 * Words people corrected in transcripts since the last run become vocabulary
 * suggestions for their workspace. A correction is almost always a name or a
 * term the recogniser got wrong — the exact thing custom vocabulary fixes —
 * and the settings screen offers each for one-click acceptance. Nothing is
 * added to the recogniser's vocabulary without a person accepting it.
 */

const MARK = "vocabulary.harvest";

const harvestCorrections: Handler = async () => {
  const mark = await withService((db) =>
    // tenancy: exempt — the harvest's own watermark row, not tenant data.
    db.maybe<{ mark: Date }>("select mark from app.pipeline_marks where name = $1", [MARK]),
  );
  const since = mark?.mark ?? new Date(Date.now() - 7 * 86_400_000);

  const rows = await withService((db) =>
    // tenancy: exempt — corrected utterances across workspaces; each row carries its workspace, and suggestions are written per workspace below.
    db.query<{ workspace_id: string; text: string; text_original: string; edited_at: Date }>(
      `select workspace_id, text, text_original, edited_at
         from app.utterances
        where text_original is not null and edited_at > $1
        order by edited_at
        limit 2000`,
      [since],
    ),
  );

  const byWorkspace = new Map<string, string[]>();
  let newest = since;
  for (const row of rows.rows) {
    const added = tokensAdded(row.text_original, row.text);
    if (added.length) byWorkspace.set(row.workspace_id, [...(byWorkspace.get(row.workspace_id) ?? []), ...added]);
    if (row.edited_at > newest) newest = row.edited_at;
  }

  let suggested = 0;
  for (const [workspaceId, terms] of byWorkspace) {
    // Tenant predicate: workspace_id on every statement suggestTerms issues.
    suggested += await withWorkspace(workspaceId, (db) => suggestTerms(db, workspaceId, terms, "correction"));
  }

  await withService((db) =>
    // tenancy: exempt — the harvest's own watermark row, not tenant data.
    db.query(
      `insert into app.pipeline_marks (name, mark) values ($1, $2)
       on conflict (name) do update set mark = excluded.mark, updated_at = now()`,
      [MARK, newest],
    ),
  );
  return { scanned: rows.rows.length, workspaces: byWorkspace.size, suggested };
};

export const vocabularyHandlers: HandlerMap = {
  [QUEUES.vocabularyHarvest]: { run: harvestCorrections },
};
