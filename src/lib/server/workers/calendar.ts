import "server-only";
import { withService, withServiceTx, type Db } from "../db";
import { enqueue, idempotencyKey, QUEUES } from "../jobs";
import { cancelSession, estimateSeconds } from "../sessions";
import { hold as holdQuota } from "../quota";
import { getAccessToken } from "../api/integrations";
import { firstMeetingLink, meetingKey, parseMeetingUrl, type MeetingTarget } from "../meetingLinks";
import { capabilities, env } from "../env";
import { notify } from "../notify";
import { audit } from "../audit";
import { ProblemError } from "../problem";
import type { Handler, HandlerMap } from "./types";

/**
 * Calendar: delta sync, Zoom's own meeting list, and the T−90 s dispatch scan.
 * §8.1, §8.2, FR-CAP-001–006, FR-INT-010, FR-INT-017
 *
 * Sync upserts every event and *recomputes* what the scanner needs from it on
 * every pass: a later decline, a meeting made all-day, a link added to the
 * description all change the intent (the previous upsert never updated
 * join_intent, so a decline after the first sync still got a bot). The user's
 * own choices — a skip, a forced join — live in their own columns and survive.
 *
 * Attendee names are neither requested nor stored (owner decision: the
 * integration reads upcoming meetings and join links only). Speaker names come
 * from the meeting itself — the bot provider and the recogniser.
 */

type SyncKind = "google_calendar" | "zoom";

interface IntegrationRow {
  id: string;
  user_id: string;
  workspace_id: string;
  kind: SyncKind;
  sync_cursor: string | null;
}

/** One invitee, without a name: see the header. */
export interface Attendee {
  email: string | null;
  organizer: boolean;
  self: boolean;
  response: string | null;
}

export interface NormalisedEvent {
  externalId: string;
  cancelled: boolean;
  title: string | null;
  startsAt: string;
  endsAt: string | null;
  isAllDay: boolean;
  conferenceUrl: string | null;
  target: MeetingTarget | null;
  selfResponse: string | null;
  attendees: Attendee[];
  organizerEmail: string | null;
}

const WINDOW_BACK_MS = 86_400_000;
const WINDOW_AHEAD_MS = 30 * 86_400_000;
const RESCHEDULE_THRESHOLD_MS = 5 * 60_000;

// ---------------------------------------------------------------------------
// Normalisation — pure, so each provider's shape can be checked on its own.
// ---------------------------------------------------------------------------

/**
 * One Google Calendar event. §8.1: conferencing metadata first, then location,
 * then description — a large share of real invitations paste the link into
 * the body, and Teams links almost always arrive that way (FR-INT-017).
 */
export function normaliseGoogleEvent(item: Record<string, unknown>): NormalisedEvent | null {
  const id = typeof item.id === "string" ? item.id : null;
  if (!id) return null;
  const start = (item.start ?? {}) as { dateTime?: string; date?: string };
  const end = (item.end ?? {}) as { dateTime?: string; date?: string };
  const cancelled = item.status === "cancelled";
  const startsAt = start.dateTime ?? start.date ?? null;
  if (!startsAt && !cancelled) return null;

  const entryPoints =
    ((item.conferenceData as { entryPoints?: { uri?: string; entryPointType?: string }[] } | undefined)?.entryPoints ?? []);
  const videoUri = entryPoints.find((e) => e.entryPointType === "video")?.uri ?? null;
  const target = firstMeetingLink(
    videoUri,
    typeof item.hangoutLink === "string" ? item.hangoutLink : null,
    typeof item.location === "string" ? item.location : null,
    typeof item.description === "string" ? item.description : null,
  );

  const organizer = (item.organizer ?? {}) as { email?: string; self?: boolean };
  const attendees: Attendee[] = ((item.attendees ?? []) as Record<string, unknown>[])
    // Meeting rooms are attendees in Google's model and people in nobody's.
    .filter((a) => !a.resource)
    .map((a) => ({
      email: typeof a.email === "string" ? a.email.toLowerCase() : null,
      organizer: !!a.organizer,
      self: !!a.self,
      response: typeof a.responseStatus === "string" ? a.responseStatus : null,
    }));
  const selfResponse =
    attendees.find((a) => a.self)?.response ?? (organizer.self ? "accepted" : attendees.length ? null : "accepted");

  return {
    externalId: id,
    cancelled,
    title: typeof item.summary === "string" ? item.summary : null,
    startsAt: startsAt ?? new Date().toISOString(),
    endsAt: end.dateTime ?? end.date ?? null,
    isAllDay: !start.dateTime && !!start.date,
    // An unclassifiable conferencing link is kept (platform 'other', no
    // intent) — those rows are what improving the patterns starts from.
    conferenceUrl: target?.meetingUrl ?? videoUri,
    target,
    selfResponse,
    attendees,
    organizerEmail: typeof organizer.email === "string" ? organizer.email.toLowerCase() : null,
  };
}

/** One upcoming Zoom meeting from GET /users/me/meetings. FR-INT-010 */
export function normaliseZoomMeeting(m: Record<string, unknown>): NormalisedEvent | null {
  if (m.id === undefined || m.id === null || typeof m.start_time !== "string") return null;
  const joinUrl = typeof m.join_url === "string" ? m.join_url : null;
  const parsed = joinUrl ? parseMeetingUrl(joinUrl) : null;
  const minutes = typeof m.duration === "number" ? m.duration : 60;
  return {
    externalId: `zoom:${m.id}`,
    cancelled: false,
    title: typeof m.topic === "string" ? m.topic : null,
    startsAt: m.start_time,
    endsAt: new Date(Date.parse(m.start_time) + minutes * 60_000).toISOString(),
    isAllDay: false,
    conferenceUrl: joinUrl,
    target: parsed?.ok ? parsed.target : null,
    // The user's own listing: they host it.
    selfResponse: "accepted",
    attendees: [],
    organizerEmail: null,
  };
}

/** §8.1 join_intent ← auto-join on ∧ a joinable platform ∧ not all-day ∧ not declined. FR-CAP-005 */
export function computeJoinIntent(event: NormalisedEvent, joinMode: string): boolean {
  return joinMode === "all" && !!event.target && !event.isAllDay && event.selfResponse !== "declined";
}

// ---------------------------------------------------------------------------
// Applying events
// ---------------------------------------------------------------------------
interface PendingCancel {
  sessionId: string;
  eventId: string;
  reason: "reschedule" | "declined" | "removed";
}

async function upsertEvent(
  db: Db,
  integration: IntegrationRow,
  event: NormalisedEvent,
  joinMode: string,
): Promise<PendingCancel | null> {
  const intent = computeJoinIntent(event, joinMode);
  const row = await db.maybe<{
    id: string;
    prev_starts_at: Date | null;
    dispatched_session_id: string | null;
    join_intent: boolean;
    join_cancelled_at: Date | null;
  }>(
    `with prev as (
       select starts_at from app.calendar_events
        where integration_id = $3 and external_event_id = $4 and user_id = $1)
     insert into app.calendar_events
       (user_id, workspace_id, integration_id, external_event_id, title, starts_at, ends_at,
        conference_url, platform, is_all_day, self_response, join_intent, attendees,
        organizer_email, meeting_key, updated_at)
     values ($1,$2,$3,$4,$5,$6::timestamptz,$7::timestamptz,$8,$9,$10,$11,$12,$13,$14,$15, now())
     on conflict (integration_id, external_event_id) do update
       set title = excluded.title, starts_at = excluded.starts_at, ends_at = excluded.ends_at,
           conference_url = excluded.conference_url, platform = excluded.platform,
           is_all_day = excluded.is_all_day, self_response = excluded.self_response,
           join_intent = excluded.join_intent or app.calendar_events.join_forced,
           attendees = excluded.attendees, organizer_email = excluded.organizer_email,
           meeting_key = excluded.meeting_key,
           -- A moved meeting is a fresh chance: earlier refusals do not carry over.
           skip_reason = case when app.calendar_events.starts_at <> excluded.starts_at
                              then null else app.calendar_events.skip_reason end,
           missed_at = case when app.calendar_events.starts_at <> excluded.starts_at
                            then null else app.calendar_events.missed_at end,
           updated_at = now()
     returning id, (select starts_at from prev) as prev_starts_at, dispatched_session_id,
               join_intent, join_cancelled_at`,
    [
      integration.user_id,
      integration.workspace_id,
      integration.id,
      event.externalId,
      event.title,
      event.startsAt,
      event.endsAt,
      event.conferenceUrl,
      event.target?.platform ?? (event.conferenceUrl ? "other" : null),
      event.isAllDay,
      event.selfResponse,
      intent,
      JSON.stringify(event.attendees),
      event.organizerEmail,
      event.target ? meetingKey(event.target) : null,
    ],
  );
  if (!row?.dispatched_session_id) return null;

  // §8.1 rescheduling: a session already dispatched for the old time is
  // cancelled and the event re-dispatched at the new one — unless capture has
  // begun, in which case the move is ignored and the capture stands.
  const moved =
    row.prev_starts_at && Math.abs(new Date(row.prev_starts_at).getTime() - Date.parse(event.startsAt)) > RESCHEDULE_THRESHOLD_MS;
  if (moved) return { sessionId: row.dispatched_session_id, eventId: row.id, reason: "reschedule" };
  // Declined (or made all-day, or the link removed) after the bot was sent.
  if (!row.join_intent || row.join_cancelled_at) {
    return { sessionId: row.dispatched_session_id, eventId: row.id, reason: "declined" };
  }
  return null;
}

async function removeEvent(db: Db, integration: IntegrationRow, externalId: string): Promise<PendingCancel | null> {
  const row = await db.maybe<{ id: string; dispatched_session_id: string | null }>(
    `delete from app.calendar_events
      where integration_id = $1 and external_event_id = $2 and user_id = $3
      returning id, dispatched_session_id`,
    [integration.id, externalId, integration.user_id],
  );
  return row?.dispatched_session_id ? { sessionId: row.dispatched_session_id, eventId: row.id, reason: "removed" } : null;
}

/** Cancels sessions a sync made pointless, after its transaction committed. */
async function applyCancellations(integration: IntegrationRow, pending: PendingCancel[]): Promise<number> {
  let cancelled = 0;
  for (const p of pending) {
    const row = await cancelSession(p.sessionId, { reason: p.reason }).catch((err) => {
      console.warn(`[calendar_sync] cancel ${p.sessionId}:`, (err as Error).message);
      return null;
    });
    if (!row) continue;
    cancelled++;
    if (p.reason === "reschedule") {
      // Free the event so the scanner dispatches it at its new time.
      await withService((db) =>
        // Tenant predicate: the integration owner's own event.
        db.query(
          `update app.calendar_events set dispatched_session_id = null
            where id = $1 and user_id = $2 and dispatched_session_id = $3`,
          [p.eventId, integration.user_id, p.sessionId],
        ),
      );
    }
  }
  return cancelled;
}

// ---------------------------------------------------------------------------
// Providers
// ---------------------------------------------------------------------------
/**
 * Google's partial-response selector for events.list: the fields
 * normaliseGoogleEvent reads and nothing else, so attendee display names are
 * never requested, let alone stored.
 */
export const GOOGLE_EVENT_FIELDS =
  "items(id,status,summary,start,end,hangoutLink,location,description," +
  "conferenceData(entryPoints(uri,entryPointType)),organizer(email,self)," +
  "attendees(email,organizer,self,responseStatus,resource)),nextPageToken,nextSyncToken";

async function listGoogle(
  integration: IntegrationRow,
  token: string,
): Promise<{ items: Record<string, unknown>[]; nextSyncToken: string | null; full: boolean }> {
  let cursor = integration.sync_cursor;
  let restarted = false;
  const items: Record<string, unknown>[] = [];
  let pageToken: string | undefined;
  let nextSyncToken: string | null = null;

  for (let page = 0; page < 40; page++) {
    const params = new URLSearchParams({
      singleEvents: "true",
      showDeleted: "true",
      maxResults: "250",
      // Only what normaliseGoogleEvent reads — attendees without displayName.
      fields: GOOGLE_EVENT_FIELDS,
    });
    if (cursor) {
      params.set("syncToken", cursor);
    } else {
      params.set("timeMin", new Date(Date.now() - WINDOW_BACK_MS).toISOString());
      params.set("timeMax", new Date(Date.now() + WINDOW_AHEAD_MS).toISOString());
    }
    if (pageToken) params.set("pageToken", pageToken);

    const res = await fetch(`https://www.googleapis.com/calendar/v3/calendars/primary/events?${params}`, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(30_000),
    });
    if (res.status === 410 && cursor && !restarted) {
      // The sync token expired: a full resync of the forward window only. §8.1
      cursor = null;
      restarted = true;
      items.length = 0;
      pageToken = undefined;
      continue;
    }
    if (!res.ok) throw new Error(`calendar list ${res.status}`);
    const json = (await res.json()) as { items?: Record<string, unknown>[]; nextPageToken?: string; nextSyncToken?: string };
    items.push(...(json.items ?? []));
    if (json.nextPageToken) {
      pageToken = json.nextPageToken;
      continue;
    }
    nextSyncToken = json.nextSyncToken ?? null;
    break;
  }
  return { items, nextSyncToken, full: !cursor };
}

async function listZoom(token: string): Promise<Record<string, unknown>[]> {
  const out: Record<string, unknown>[] = [];
  let next = "";
  for (let page = 0; page < 20; page++) {
    const params = new URLSearchParams({ type: "upcoming", page_size: "100" });
    if (next) params.set("next_page_token", next);
    const res = await fetch(`https://api.zoom.us/v2/users/me/meetings?${params}`, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) throw new Error(`zoom meetings ${res.status}`);
    const json = (await res.json()) as { meetings?: Record<string, unknown>[]; next_page_token?: string };
    out.push(...(json.meetings ?? []));
    next = json.next_page_token ?? "";
    if (!next) break;
  }
  return out;
}

// ---------------------------------------------------------------------------
// maintenance.calendar_sync — every 5 min per active integration. §8.1
// ---------------------------------------------------------------------------
async function syncOne(integration: IntegrationRow): Promise<{ events: number; cancelled: number }> {
  const token = await getAccessToken(integration.id);
  if (!token) return { events: 0, cancelled: 0 };

  // Tenant predicate: the integration owner's own preferences row.
  const prefs = await withService((db) =>
    db.maybe<{ join_mode: string }>("select join_mode from app.user_preferences where user_id = $1", [integration.user_id]),
  );
  const joinMode = prefs?.join_mode ?? "all";

  let events: NormalisedEvent[];
  let nextCursor: string | null = null;
  let fullListing: boolean;
  if (integration.kind === "google_calendar") {
    const listed = await listGoogle(integration, token.token);
    events = listed.items.map(normaliseGoogleEvent).filter((e): e is NormalisedEvent => e !== null);
    nextCursor = listed.nextSyncToken;
    fullListing = listed.full;
  } else {
    events = (await listZoom(token.token)).map(normaliseZoomMeeting).filter((e): e is NormalisedEvent => e !== null);
    fullListing = true;
  }

  const horizon = Date.now() + WINDOW_AHEAD_MS;
  const pending: PendingCancel[] = [];
  // Tenant predicate: user, workspace and integration ids from the integration row, on every statement.
  await withServiceTx(async (db) => {
    const seen: string[] = [];
    for (const event of events) {
      if (event.cancelled) {
        const c = await removeEvent(db, integration, event.externalId);
        if (c) pending.push(c);
        continue;
      }
      const at = Date.parse(event.startsAt);
      if (!Number.isFinite(at) || at > horizon || at < Date.now() - WINDOW_BACK_MS) continue;
      seen.push(event.externalId);
      const c = await upsertEvent(db, integration, event, joinMode);
      if (c) pending.push(c);
    }

    if (fullListing) {
      // A full listing is the whole truth for its window: anything upcoming
      // that is no longer in it was cancelled or deleted upstream.
      const gone = await db.query<{ id: string; dispatched_session_id: string | null }>(
        `delete from app.calendar_events
          where integration_id = $1 and user_id = $2 and starts_at > now()
            and not (external_event_id = any($3::text[]))
          returning id, dispatched_session_id`,
        [integration.id, integration.user_id, seen],
      );
      for (const g of gone.rows) {
        if (g.dispatched_session_id) pending.push({ sessionId: g.dispatched_session_id, eventId: g.id, reason: "removed" });
      }
    }

    // The provider's new token is stored in the same transaction as the changes it covers. §8.1
    await db.query(
      `update app.integrations
          set sync_cursor = coalesce($3, sync_cursor), last_sync_at = now(), last_error = null
        where id = $1 and user_id = $2`,
      [integration.id, integration.user_id, nextCursor],
    );
  });

  const cancelled = await applyCancellations(integration, pending);
  // No vocabulary harvest from invitations: names are not read (see the header).
  return { events: events.length, cancelled };
}

const syncCalendars: Handler = async (payload) => {
  const onlyUser = typeof payload.user_id === "string" ? payload.user_id : null;
  const onlyKind = payload.kind === "google_calendar" || payload.kind === "zoom" ? payload.kind : null;

  const integrations = await withService((db) =>
    // tenancy: exempt — calendar sync sweep over active integrations; each row carries its own user and workspace.
    db.query<IntegrationRow>(
      `select id, user_id, workspace_id, kind::text as kind, sync_cursor from app.integrations
        where kind in ('google_calendar','zoom') and status = 'active'
          and ($1::char(26) is null or user_id = $1)
          and ($2::text is null or kind::text = $2)
        order by coalesce(last_sync_at, 'epoch') limit 25`,
      [onlyUser, onlyKind],
    ),
  );

  let synced = 0;
  let cancelled = 0;
  for (const integration of integrations.rows) {
    try {
      const r = await syncOne(integration);
      synced++;
      cancelled += r.cancelled;
    } catch (err) {
      console.error("[calendar_sync]", integration.id, err instanceof Error ? err.message : err);
      await withService((db) =>
        // Tenant predicate: the integration id from the sweep row.
        db.query("update app.integrations set last_error = $2 where id = $1", [
          integration.id,
          `sync: ${(err instanceof Error ? err.message : String(err)).slice(0, 200)}`,
        ]),
      ).catch(() => {});
    }
  }
  return { integrations: integrations.rows.length, synced, cancelled };
};

// ---------------------------------------------------------------------------
// The T−90 s dispatch scan. §8.2, FR-CAP-002/004/006, NFR-023
// ---------------------------------------------------------------------------
interface DueEvent {
  id: string;
  user_id: string;
  workspace_id: string;
  title: string | null;
  conference_url: string;
  meeting_key: string | null;
  starts_at: Date;
  ends_at: Date | null;
  features: Record<string, boolean> | null;
  max_session_seconds: number;
  language: string;
}

/** Events a calendar can dispatch: the live, writing members' ones. */
const ELIGIBLE = `
  from app.calendar_events e
  -- The calendar was connected by someone who may since have left, been made
  -- a viewer, or deleted their account, or whose workspace is gone. Their
  -- meetings must not keep recording into — and charging — it.
  join app.workspaces w on w.id = e.workspace_id and w.deleted_at is null
  join app.users u on u.id = e.user_id and u.deleted_at is null
  join app.memberships m on m.workspace_id = e.workspace_id and m.user_id = e.user_id
                        and m.accepted_at is not null and m.revoked_at is null
                        and m.role <> 'viewer'
  join app.plans p on p.code = w.plan_code
  left join app.user_preferences pr on pr.user_id = e.user_id
 where e.join_intent
   and e.join_cancelled_at is null
   and e.dispatched_session_id is null
   -- A meeting set aside as "not in the plan" is eligible again once the plan
   -- includes auto-join (an upgrade, or a plan change such as 0045); until then
   -- it stays out, so the scan doesn't mark it again on every tick.
   and (e.skip_reason is null
        or (e.skip_reason = 'plan' and coalesce((p.features ->> 'auto_join')::boolean, false)))
   and e.conference_url is not null
   and e.platform in ('zoom','meet','teams')
   and not e.is_all_day`;

async function dispatchEvent(event: DueEvent): Promise<string> {
  // Calendar auto-join is a plan feature; link join (FR-INT-016) is not.
  if (!event.features?.auto_join) {
    await withService((db) =>
      // Tenant predicate: the event's own id and owner.
      db.query("update app.calendar_events set skip_reason = 'plan' where id = $1 and user_id = $2", [event.id, event.user_id]),
    );
    return "skipped:plan";
  }

  try {
    // Tenant predicate: the event's workspace and owner, re-checked by the eligibility joins; every statement carries them.
    return await withServiceTx(async (db) => {
      // Claim the event; a concurrent tick skips it rather than dispatching twice.
      const claimed = await db.maybe(
        `select id from app.calendar_events
          where id = $1 and user_id = $2 and dispatched_session_id is null
          for update skip locked`,
        [event.id, event.user_id],
      );
      if (!claimed) return "skipped:claimed";

      // One meeting, one bot (FR-CAP-006, NFR-023): the same meeting may be in
      // Google Calendar and in Zoom's own list, or already joined by link.
      const existing = await db.maybe<{ id: string }>(
        `select s.id from app.sessions s
          where s.owner_user_id = $1 and s.workspace_id = $2 and s.source = 'bot'
            and s.status not in ('failed','cancelled','deleted')
            and s.created_at > now() - interval '4 hours'
            and (s.join_url = $3
                 or ($4::text is not null and s.calendar_event_id in
                      (select c.id from app.calendar_events c
                        where c.user_id = $1 and c.meeting_key = $4)))
          order by s.created_at desc limit 1`,
        [event.user_id, event.workspace_id, event.conference_url, event.meeting_key],
      );
      if (existing) {
        await db.query("update app.calendar_events set dispatched_session_id = $2 where id = $1 and user_id = $3", [
          event.id,
          existing.id,
          event.user_id,
        ]);
        return "linked";
      }

      const target = parseMeetingUrl(event.conference_url);
      const session = await db.one<{ id: string }>(
        `insert into app.sessions
           (workspace_id, owner_user_id, title, source, platform, join_url, language, status,
            scheduled_at, calendar_event_id, assistant_enabled)
         values ($1,$2,$3,'bot',$4,$5,$6,'scheduled',$7,$8,$9)
         returning id`,
        [
          event.workspace_id,
          event.user_id,
          event.title ?? "",
          target.ok ? target.target.platform : "other",
          event.conference_url,
          event.language === "en" ? "en" : "he",
          event.starts_at,
          event.id,
          // ADR-03: the assistant rides along only where the plan pays for it.
          !!event.features?.assistant,
        ],
      );
      // §14.3: checked and held under the workspace lock, in the transaction
      // that creates the session. Throws quota_exceeded, which rolls it all back.
      await holdQuota(
        db,
        event.workspace_id,
        session.id,
        estimateSeconds(event.starts_at, event.ends_at, event.max_session_seconds),
      );
      await db.query("update app.calendar_events set dispatched_session_id = $2 where id = $1 and user_id = $3", [
        event.id,
        session.id,
        event.user_id,
      ]);
      await enqueue(
        db,
        QUEUES.captureDispatch,
        { session_id: session.id, workspace_id: event.workspace_id },
        { key: idempotencyKey(QUEUES.captureDispatch, [session.id]) },
      );
      return "dispatched";
    });
  } catch (err) {
    if (err instanceof ProblemError && err.code === "quota_exceeded") {
      // FR-CAP-004: suppressed, and said so — not a bot that joins and cannot be paid for.
      await withService((db) =>
        // Tenant predicate: the event's own id and owner.
        db.query("update app.calendar_events set skip_reason = 'quota' where id = $1 and user_id = $2", [event.id, event.user_id]),
      );
      await notify(event.user_id, {
        kind: "billing",
        title: "quota.exhausted",
        body: event.title ?? "",
        workspaceId: event.workspace_id,
      });
      return "skipped:quota";
    }
    throw err;
  }
}

/** Finds events due for dispatch at T−90 s, and records the ones that were missed. §17.5 */
export const scanDispatchDue: Handler = async () => {
  const due = await withService((db) =>
    // tenancy: exempt — the dispatch sweep spans every workspace; each row carries its own workspace and owner, re-checked by the joins.
    db.query<DueEvent>(
      `select e.id, e.user_id, e.workspace_id, e.title, e.conference_url, e.meeting_key, e.starts_at, e.ends_at,
              p.features, p.max_session_seconds, coalesce(pr.language::text, 'he') as language
       ${ELIGIBLE}
         and e.starts_at between now() - interval '5 minutes' and now() + make_interval(secs => $1)
       order by e.starts_at
       limit 25`,
      [env.botJoinLeadSeconds],
    ),
  );

  const outcomes: Record<string, number> = {};
  if (capabilities().bots) {
    for (const event of due.rows) {
      try {
        const outcome = await dispatchEvent(event);
        outcomes[outcome] = (outcomes[outcome] ?? 0) + 1;
      } catch (err) {
        console.error("[dispatch_scan]", event.id, err instanceof Error ? err.message : err);
      }
    }
  }

  // NFR-023: a missed meeting cannot be recovered, so a missed dispatch is
  // recorded — once — for the alert that pages someone.
  const missed = await withService((db) =>
    // tenancy: exempt — missed-dispatch sweep across workspaces; each row carries its own tenant for the audit entry.
    db.query<{ id: string; user_id: string; workspace_id: string; starts_at: Date }>(
      `update app.calendar_events set missed_at = now()
        where id in (select e.id ${ELIGIBLE}
                       and e.missed_at is null
                       and e.starts_at < now() - interval '5 minutes'
                       and e.starts_at > now() - interval '2 days'
                     limit 100)
        returning id, user_id, workspace_id, starts_at`,
    ),
  );
  for (const m of missed.rows) {
    console.error(
      JSON.stringify({ level: "error", msg: "bot dispatch missed", event_id: m.id, workspace_id: m.workspace_id, starts_at: m.starts_at }),
    );
    await audit({
      workspaceId: m.workspace_id,
      actorUserId: m.user_id,
      action: "capture.dispatch_missed",
      targetType: "calendar_event",
      targetId: m.id,
      metadata: { starts_at: m.starts_at, bots_configured: capabilities().bots },
    });
  }

  return { due: due.rows.length, outcomes, missed: missed.rows.length };
};

export const calendarHandlers: HandlerMap = {
  [QUEUES.calendarSync]: { run: syncCalendars },
  // The dispatch scanner also rides every runOnce tick (see ./index.ts).
  [QUEUES.captureScan + ".dispatch"]: { run: scanDispatchDue },
};
