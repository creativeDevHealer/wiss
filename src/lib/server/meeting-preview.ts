import "server-only";
import type { Db } from "./db";
import type { SessionRow } from "./sessions";
import { readLivePreview } from "./live-preview";
import type { LiveNotesSnapshot } from "../live-notes";
import type { MeetingPreview } from "../meeting-preview";
import { viewAllows, type ViewLevel } from "./sharing";

/** Read-only projection after the caller has validated RLS access or a share token. */
export async function readMeetingPreview(db: Db, session: SessionRow, view: ViewLevel): Promise<MeetingPreview> {
  const row = await db.maybe<{ notes: LiveNotesSnapshot | null }>(
    "select notes from app.live_notes where session_id = $1 and workspace_id = $2",
    [session.id, session.workspace_id],
  );
  // No assistant history, source hashes, lease tokens or generation endpoints.
  const notes = row?.notes ? {
    summary: row.notes.summary, key_points: row.notes.key_points, decisions: row.notes.decisions,
    action_items: row.notes.action_items, open_questions: row.notes.open_questions,
    as_of_ms: row.notes.as_of_ms, updated_at: row.notes.updated_at, revision: row.notes.revision,
  } : null;
  const feed = viewAllows(view, "transcript") ? await readLivePreview(db, session, true) : null;
  return {
    status: session.status, view, notes,
    active: ["joining", "waiting_room", "capturing"].includes(session.status)
      && !session.leave_requested_at && !session.provider_completed_at && !session.ended_at,
    replace: true, segments: feed?.segments ?? [], insights: feed?.insights ?? null,
    live_available: feed?.live_available ?? true,
  };
}
