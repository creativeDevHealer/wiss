import "server-only";
import type { Db } from "./db";
import { problem, ProblemError } from "./problem";

/**
 * A meeting's general access and view level (0053). FR-MTG-005
 *
 *   access  restricted  only the people it was shared with (A4) — and folder
 *                       grants (A3), which are the admin's tool, not this one
 *           workspace   and everyone in the meeting's workspace (A5)
 *           link        and anyone holding the meeting's general link
 *
 *   view    summary     the summary and the action items
 *           transcript  and the transcript
 *           full        and the recording
 *
 * The view level binds everyone who reads the meeting without being able to
 * change it — every reader but its owner and the admins of its workspace (A1,
 * A2), who always see all of it. The database states the same rule for its
 * own reads (transcript_session_ids, media_session_ids); this module is the
 * server's half, for what RLS cannot see: signed media URLs, the export and
 * clip jobs, and the anonymous public view.
 */

export const SHARE_ACCESS = ["restricted", "workspace", "link"] as const;
export type ShareAccess = (typeof SHARE_ACCESS)[number];

export const VIEW_LEVELS = ["summary", "transcript", "full"] as const;
export type ViewLevel = (typeof VIEW_LEVELS)[number];

const RANK: Record<ViewLevel, number> = { summary: 0, transcript: 1, full: 2 };

/** Whether a reader at `level` may see what `need` covers. */
export function viewAllows(level: ViewLevel, need: ViewLevel): boolean {
  return RANK[level] >= RANK[need];
}

/** A stored value as a level; anything unknown reads as the narrowest. */
export function asViewLevel(value: unknown): ViewLevel {
  return (VIEW_LEVELS as readonly unknown[]).includes(value) ? (value as ViewLevel) : "summary";
}

/**
 * The caller's level on an app.sessions row, as a select expression: `full`
 * for A1 and A2, the meeting's own share_view for everyone else.
 */
export const VIEW_LEVEL_SQL =
  "(case when id in (select app.writable_session_ids()) then 'full' else share_view end)";

/** The caller's level on one meeting, through RLS — null when they cannot read it. */
export async function readViewLevel(db: Db, sessionId: string): Promise<ViewLevel | null> {
  const row = await db.maybe<{ level: string }>(
    `select ${VIEW_LEVEL_SQL} as level from app.sessions where id = $1`,
    [sessionId],
  );
  return row ? asViewLevel(row.level) : null;
}

/**
 * Refuses a request that needs more than the caller's level. 403 with
 * `code: view_restricted`, so the client can say "the owner shared the summary
 * only" rather than "something went wrong".
 */
export function requireView(level: ViewLevel | null, need: ViewLevel): ViewLevel {
  if (!level) throw problem.notFound("session");
  if (!viewAllows(level, need)) {
    throw new ProblemError("forbidden", `This meeting is shared with you at the "${level}" level.`, {
      code: "view_restricted",
      view_level: level,
    });
  }
  return level;
}
