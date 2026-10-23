/**
 * The decision rules of calendar dispatch and bot lifecycle, extracted pure
 * so the two-member scenarios are testable without a database. [pipeline]
 * The workers and routes call these; the SQL around them only fetches the
 * inputs and applies the outcome.
 */

/** A session in one of these is still before/at capture; everything else concluded. */
export const LIVE_SESSION_STATUSES = ["scheduled", "dispatching", "joining", "waiting_room", "capturing"] as const;

/**
 * A moved event frees its binding only when the bound session CONCLUDED
 * (failed, cancelled, ready or any post-capture stage). A capture under way
 * stays bound — the move does not stop it.
 */
export function sessionConcludedFreesEvent(status: string | null | undefined): boolean {
  return !status || !LIVE_SESSION_STATUSES.includes(status as (typeof LIVE_SESSION_STATUSES)[number]);
}

/**
 * One member's decline, delete or move must never recall a bot another
 * member still needs: a dispatched session may be cancelled by an
 * event-driven path only while NO other calendar event actively rides it
 * (join intent on, not cancelled). The caller counts those other events.
 */
export function mayCancelSharedSession(otherActiveReferences: number): boolean {
  return otherActiveReferences === 0;
}

/**
 * An incremental sync change may REMOVE a stored event only when the change
 * moved it beyond the sync horizon; a full listing handles its own window,
 * and edits to past events must never delete history.
 */
export function incrementalMoveRemoves(startsAtMs: number, horizonMs: number, fullListing: boolean): boolean {
  return !fullListing && Number.isFinite(startsAtMs) && startsAtMs > horizonMs;
}

/**
 * The forced collection ladder after a bot asked to leave: wait out the
 * recording grace, then force-collect; if forcing keeps throwing (provider
 * purged the bot — 404 on every call), exit to a failed session after twice
 * the window rather than staying in `capturing` forever.
 */
export function forcedCollectAction(
  sinceLeaveMs: number,
  graceSeconds: number,
): "wait" | "force" | "fail_if_force_throws" {
  const windowMs = (graceSeconds + 600) * 1000;
  if (sinceLeaveMs <= windowMs) return "wait";
  return sinceLeaveMs > 2 * windowMs ? "fail_if_force_throws" : "force";
}

export interface DispatchCandidate {
  id: string;
  join_url: string | null;
  listed_key: string | null;
  parsed_key?: string | null;
}

/**
 * One meeting, one bot: whether an already-live session in the workspace is
 * THIS event's meeting — by exact join URL, or by meeting key against the
 * key its own calendar event listed or the key parsed from its join URL.
 */
export function findExistingSession<T extends DispatchCandidate>(
  candidates: readonly T[],
  conferenceUrl: string | null,
  key: string | null,
  parseKey: (url: string | null) => string | null,
): T | undefined {
  return candidates.find(
    (s) =>
      (conferenceUrl !== null && s.join_url === conferenceUrl) ||
      (key !== null && (s.listed_key === key || parseKey(s.join_url) === key)),
  );
}
