import "server-only";
import { withService, withServiceTx, lockWorkspace, type Db } from "../db";
import { enqueue, idempotencyKey, QUEUES } from "../jobs";
import { cancelSessionIfUnshared } from "../sessions";
import { findExistingSession, incrementalMoveRemoves, sessionConcludedFreesEvent } from "../calendar-rules";
import { hold as holdQuota } from "../quota";
import { getAccessToken } from "../api/integrations";
import { firstMeetingLink, meetingKey, meetingKeyOfUrl, parseMeetingUrl, type MeetingTarget } from "../meetingLinks";
import { eventJoinIntent, mergeSyncedEvent, syncWindowKey, syncWindowStart, type StoredEvent } from "../../calendar";
import { capabilities, env } from "../env";
import { notify } from "../notify";
import { audit } from "../audit";
import { log } from "../log";
import { ProblemError } from "../problem";
import type { Handler, HandlerMap } from "./types";

/**
 * Calendar: delta sync, Zoom's own meeting list, and the dispatch scan (BOT_JOIN_LEAD_SECONDS before each start).
 * §8.1, §8.2, FR-CAP-001–006, FR-INT-010, FR-INT-017
 *
 * Sync upserts every event and *recomputes* what the scanner needs from it on
 * every pass: a later decline, a meeting made all-day, a link added to the
 * description all change the intent (the previous upsert never updated
 * join_intent, so a decline after the first sync still got a bot). The user's
 * own choices — a skip, a forced join — live in their own columns and survive.
 *
 * So do the user's edits (0046). A title, time or link changed in Wiss is never
 * written to the provider (FR-INT-002), so the provider keeps listing the old
 * value; mergeSyncedEvent (lib/calendar.ts) keeps the edit instead. A meeting
 * deleted in Wiss is hidden, not deleted, so the next sync cannot bring it back.
 *
 * The listing reaches back to the start of the previous month, so the month
 * view shows meetings that already happened (SYNC_WINDOW). Those are shown and
 * never dispatched: the scan takes only events whose start Wiss knew in time
 * (start_known_at, 0046), so a backfill can neither send a bot late nor record
 * a "missed" dispatch for a meeting nobody could have joined.
 *
 * Attendee names are neither requested nor stored (owner decision: the
 * integration reads upcoming meetings and join links only). Speaker names come
 * from the meeting itself — the bot provider and the recogniser.
 */

type SyncKind = "google_calendar" | "zoom" | "microsoft";

interface IntegrationRow {
  id: string;
  user_id: string;
  workspace_id: string;
  kind: SyncKind;
  external_account: string | null;
  sync_cursor: string | null;
  /** The window the stored cursor was issued for (0046). */
  sync_window: string | null;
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

interface GraphDateTime {
  dateTime?: string;
  timeZone?: string;
}

/** Microsoft Graph returns UTC calendar values without a trailing Z. */
function graphInstant(value: GraphDateTime | undefined): string | null {
  const raw = value?.dateTime;
  if (!raw) return null;
  const withZone = /Z$|[+-]\d\d:\d\d$/.test(raw)
    ? raw
    : value?.timeZone?.toUpperCase() === "UTC"
      ? `${raw}Z`
      : raw;
  const parsed = Date.parse(withZone);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : withZone;
}

function graphResponse(value: unknown): string | null {
  switch (value) {
    case "organizer":
    case "accepted":
      return "accepted";
    case "tentativelyAccepted":
      return "tentative";
    case "declined":
      return "declined";
    case "notResponded":
      return "needs_action";
    default:
      return null;
  }
}

/** One occurrence from Microsoft Graph's calendarView endpoint. */
export function normaliseMicrosoftEvent(
  item: Record<string, unknown>,
  ownerEmail: string | null = null,
): NormalisedEvent | null {
  const id = typeof item.id === "string" ? item.id : null;
  if (!id) return null;
  const startsAt = graphInstant(item.start as GraphDateTime | undefined);
  const endsAt = graphInstant(item.end as GraphDateTime | undefined);
  const cancelled = item.isCancelled === true;
  if (!startsAt && !cancelled) return null;

  const onlineMeeting = (item.onlineMeeting ?? {}) as { joinUrl?: string };
  const location = (item.location ?? {}) as { displayName?: string };
  const body = (item.body ?? {}) as { content?: string };
  const target = firstMeetingLink(
    typeof onlineMeeting.joinUrl === "string" ? onlineMeeting.joinUrl : null,
    typeof item.onlineMeetingUrl === "string" ? item.onlineMeetingUrl : null,
    typeof location.displayName === "string" ? location.displayName : null,
    typeof body.content === "string" ? body.content : null,
    typeof item.bodyPreview === "string" ? item.bodyPreview : null,
  );

  const organizer = (item.organizer ?? {}) as { emailAddress?: { address?: string } };
  const organizerEmail = organizer.emailAddress?.address?.toLowerCase() ?? null;
  const own = ownerEmail?.toLowerCase() ?? null;
  const attendees: Attendee[] = ((item.attendees ?? []) as Record<string, unknown>[])
    .filter((a) => a.type !== "resource" && a.type !== "room")
    .map((a) => {
      const address = (a.emailAddress as { address?: string } | undefined)?.address?.toLowerCase() ?? null;
      return {
        email: address,
        organizer: !!address && address === organizerEmail,
        self: !!address && address === own,
        response: graphResponse((a.status as { response?: unknown } | undefined)?.response),
      };
    });

  return {
    externalId: `microsoft:${id}`,
    cancelled,
    title: typeof item.subject === "string" ? item.subject : null,
    startsAt: startsAt ?? new Date().toISOString(),
    endsAt,
    isAllDay: item.isAllDay === true,
    // Like the Google path (above): an unsupported platform's link is KEPT
    // with platform 'other', so the rail can show "no bot for this platform"
    // instead of silently showing no meeting link at all.
    conferenceUrl:
      target?.meetingUrl ??
      (typeof onlineMeeting.joinUrl === "string" && onlineMeeting.joinUrl ? onlineMeeting.joinUrl : null) ??
      (typeof item.onlineMeetingUrl === "string" && item.onlineMeetingUrl ? item.onlineMeetingUrl : null),
    target,
    selfResponse: graphResponse((item.responseStatus as { response?: unknown } | undefined)?.response),
    attendees,
    organizerEmail,
  };
}

/** §8.1 join_intent ← auto-join on ∧ a joinable platform ∧ not all-day ∧ not declined. FR-CAP-005 */
export function computeJoinIntent(event: NormalisedEvent, joinMode: string): boolean {
  return eventJoinIntent(
    { platform: event.target?.platform ?? null, isAllDay: event.isAllDay, selfResponse: event.selfResponse },
    joinMode === "all",
  );
}

// ---------------------------------------------------------------------------
// Applying events
// ---------------------------------------------------------------------------
interface PendingCancel {
  sessionId: string;
  eventId: string;
  reason: "reschedule" | "declined" | "removed";
}

/**
 * The stored rows a listing touches, with what the user edited in each —
 * locked for the transaction, so an edit committed between this read and the
 * upsert cannot be overwritten by the provider's value it replaced.
 */
async function loadStored(db: Db, integration: IntegrationRow, externalIds: string[]): Promise<Map<string, StoredEvent>> {
  const stored = new Map<string, StoredEvent>();
  if (externalIds.length === 0) return stored;
  const rows = await db.query<{
    external_event_id: string;
    title: string | null;
    starts_at: Date;
    ends_at: Date | null;
    conference_url: string | null;
    platform: string | null;
    meeting_key: string | null;
    title_overridden: boolean;
    time_overridden: boolean;
    link_overridden: boolean;
    hidden: boolean;
  }>(
    `select external_event_id, title, starts_at, ends_at, conference_url, platform::text as platform, meeting_key,
            title_overridden, time_overridden, link_overridden, hidden_at is not null as hidden
       from app.calendar_events
      where integration_id = $1 and user_id = $2 and external_event_id = any($3::text[])
      for update`,
    [integration.id, integration.user_id, externalIds],
  );
  for (const r of rows.rows) {
    stored.set(r.external_event_id, {
      title: r.title,
      startsAt: new Date(r.starts_at).toISOString(),
      endsAt: r.ends_at ? new Date(r.ends_at).toISOString() : null,
      conferenceUrl: r.conference_url,
      platform: r.platform,
      meetingKey: r.meeting_key,
      titleOverridden: r.title_overridden,
      timeOverridden: r.time_overridden,
      linkOverridden: r.link_overridden,
      hidden: r.hidden,
    });
  }
  return stored;
}

async function upsertEvent(
  db: Db,
  integration: IntegrationRow,
  event: NormalisedEvent,
  stored: StoredEvent | null,
  joinAll: boolean,
): Promise<PendingCancel | null> {
  const merged = mergeSyncedEvent(
    stored,
    {
      title: event.title,
      startsAt: event.startsAt,
      endsAt: event.endsAt,
      conferenceUrl: event.conferenceUrl,
      platform: event.target?.platform ?? (event.conferenceUrl ? "other" : null),
      meetingKey: event.target ? meetingKey(event.target) : null,
      isAllDay: event.isAllDay,
      selfResponse: event.selfResponse,
    },
    joinAll,
  );
  const row = await db.maybe<{
    id: string;
    dispatched_session_id: string | null;
    join_intent: boolean;
    join_cancelled_at: Date | null;
  }>(
    `insert into app.calendar_events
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
           -- A moved meeting is a fresh chance: earlier refusals do not carry
           -- over, and its new start is known from now (0046).
           skip_reason = case when app.calendar_events.starts_at <> excluded.starts_at
                              then null else app.calendar_events.skip_reason end,
           missed_at = case when app.calendar_events.starts_at <> excluded.starts_at
                            then null else app.calendar_events.missed_at end,
           start_known_at = case when app.calendar_events.starts_at <> excluded.starts_at
                                 then now() else app.calendar_events.start_known_at end,
           updated_at = now()
     returning id, dispatched_session_id, join_intent, join_cancelled_at`,
    [
      integration.user_id,
      integration.workspace_id,
      integration.id,
      event.externalId,
      merged.title,
      merged.startsAt,
      merged.endsAt,
      merged.conferenceUrl,
      merged.platform,
      event.isAllDay,
      event.selfResponse,
      merged.joinIntent,
      JSON.stringify(event.attendees),
      event.organizerEmail,
      merged.meetingKey,
    ],
  );
  if (!row?.dispatched_session_id) return null;

  // §8.1 rescheduling: a session already dispatched for the old time is
  // cancelled and the event re-dispatched at the new one — unless capture has
  // begun, in which case the move is ignored and the capture stands.
  const moved =
    stored && Math.abs(Date.parse(stored.startsAt) - Date.parse(merged.startsAt)) > RESCHEDULE_THRESHOLD_MS;
  // A new meeting link is a new meeting: the bot sent to the old one is
  // recalled and the event dispatched again to the new link. (A link removed
  // altogether drops the join intent and is handled as declined below.)
  const relinked = !!stored?.meetingKey && !!merged.meetingKey && stored.meetingKey !== merged.meetingKey;
  if (moved || relinked) return { sessionId: row.dispatched_session_id, eventId: row.id, reason: "reschedule" };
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
export async function applyCancellations(integration: IntegrationRow, pending: PendingCancel[]): Promise<number> {
  let cancelled = 0;
  for (const p of pending) {
    // Workspace-wide dedupe means another member's event may ride the same
    // session. This member declining, deleting or moving THEIR copy must not
    // recall a bot the others still need. The riders check and the cancel
    // run in ONE transaction under the dispatch scan's workspace lock
    // (cancelSessionIfUnshared); an error cancels nothing and unbinds
    // nothing — verification that cannot run keeps the bot (fail closed).
    let outcome: Awaited<ReturnType<typeof cancelSessionIfUnshared>>;
    try {
      outcome = await cancelSessionIfUnshared(p.sessionId, p.eventId, { reason: p.reason });
    } catch (err) {
      console.warn(`[calendar_sync] cancel ${p.sessionId}:`, (err as Error).message);
      continue;
    }
    if (outcome.blocked) {
      log.info("calendar cancel skipped: other events still ride the session", {
        session_id: p.sessionId,
        event_id: p.eventId,
      });
      await withService((db) =>
        // Tenant predicate: the integration owner's own event.
        db.query(
          `update app.calendar_events set dispatched_session_id = null
            where id = $1 and user_id = $2 and dispatched_session_id = $3`,
          [p.eventId, integration.user_id, p.sessionId],
        ),
      );
      continue;
    }
    const row = outcome.row;
    let free = false;
    if (row) {
      cancelled++;
      // Rescheduled: dispatched again at the new time or link. Declined: free
      // too, so accepting again brings the bot back (the scan only dispatches
      // events whose intent is on and that the user has not skipped).
      free = p.reason === "reschedule" || p.reason === "declined";
    } else if (p.reason === "reschedule") {
      // Nothing to cancel because the bound session is past cancelling. The
      // new time still deserves a bot whenever that session's capture has
      // CONCLUDED — failed, cancelled, or finished (ready and every
      // post-capture stage). A recurring Zoom-list meeting shares one
      // external id across occurrences, so each new occurrence arrives as a
      // "move"; binding it forever to the first occurrence's finished session
      // meant exactly one bot, ever. Only a capture still under way is left
      // bound — the move does not stop it.
      const status = await withService((db) =>
        // Tenant predicate: the session the integration owner's own event points at.
        db.maybe<{ status: string }>("select status::text as status from app.sessions where id = $1", [p.sessionId]),
      );
      free = sessionConcludedFreesEvent(status?.status ?? null);
    }
    if (free) {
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
  windowKey: string,
): Promise<{ items: Record<string, unknown>[]; nextSyncToken: string | null; full: boolean }> {
  // A token issued for another window — or on another day, when the window
  // ended a day earlier (syncWindowKey) — keeps listing that window's changes
  // and never what this one adds, so it is set aside: the window is listed in
  // full once, and the token that listing returns belongs to it.
  let cursor = integration.sync_window === windowKey ? integration.sync_cursor : null;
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
      params.set("timeMin", syncWindowStart());
      params.set("timeMax", new Date(Date.now() + WINDOW_AHEAD_MS).toISOString());
    }
    if (pageToken) params.set("pageToken", pageToken);

    const res = await fetch(`https://www.googleapis.com/calendar/v3/calendars/primary/events?${params}`, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(30_000),
    });
    if (res.status === 410 && cursor && !restarted) {
      // The sync token expired: a full resync of the window. §8.1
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

export const MICROSOFT_EVENT_FIELDS =
  "id,subject,start,end,isAllDay,isCancelled,responseStatus,organizer,attendees," +
  "onlineMeeting,onlineMeetingUrl,location,body,bodyPreview";

/** A bounded calendar view expands recurring meetings into concrete occurrences. */
export async function listMicrosoft(token: string): Promise<Record<string, unknown>[]> {
  const params = new URLSearchParams({
    startDateTime: syncWindowStart(),
    endDateTime: new Date(Date.now() + WINDOW_AHEAD_MS).toISOString(),
    "$select": MICROSOFT_EVENT_FIELDS,
    "$top": "250",
  });
  let next: string | null = `https://graph.microsoft.com/v1.0/me/calendarView?${params}`;
  const out: Record<string, unknown>[] = [];
  for (let page = 0; next && page < 40; page++) {
    const url = new URL(next);
    if (url.protocol !== "https:" || url.hostname !== "graph.microsoft.com") {
      throw new Error("microsoft calendar returned an invalid next link");
    }
    const res = await fetch(url, {
      headers: {
        authorization: `Bearer ${token}`,
        prefer: 'outlook.timezone="UTC"',
      },
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) throw new Error(`microsoft calendar ${res.status}`);
    const json = (await res.json()) as {
      value?: Record<string, unknown>[];
      "@odata.nextLink"?: string;
    };
    out.push(...(json.value ?? []));
    next = json["@odata.nextLink"] ?? null;
  }
  return out;
}

// ---------------------------------------------------------------------------
// maintenance.calendar_sync — every 5 min per active integration, and on
// demand from the rail (POST /calendar/sync). §8.1
// ---------------------------------------------------------------------------
async function syncOne(integration: IntegrationRow): Promise<{ events: number; cancelled: number }> {
  const token = await getAccessToken(integration.id);
  if (!token) return { events: 0, cancelled: 0 };

  // Tenant predicate: the integration owner's own preferences row.
  const prefs = await withService((db) =>
    db.maybe<{ join_mode: string }>("select join_mode from app.user_preferences where user_id = $1", [integration.user_id]),
  );
  const joinAll = (prefs?.join_mode ?? "all") === "all";

  // Read once, so the token is stored against the day its listing ran on.
  const windowKey = syncWindowKey();
  let events: NormalisedEvent[];
  let nextCursor: string | null = null;
  let fullListing: boolean;
  if (integration.kind === "google_calendar") {
    const listed = await listGoogle(integration, token.token, windowKey);
    events = listed.items.map(normaliseGoogleEvent).filter((e): e is NormalisedEvent => e !== null);
    nextCursor = listed.nextSyncToken;
    fullListing = listed.full;
  } else if (integration.kind === "zoom") {
    events = (await listZoom(token.token)).map(normaliseZoomMeeting).filter((e): e is NormalisedEvent => e !== null);
    fullListing = true;
  } else {
    events = (await listMicrosoft(token.token))
      .map((event) => normaliseMicrosoftEvent(event, integration.external_account))
      .filter((e): e is NormalisedEvent => e !== null);
    fullListing = true;
  }

  const horizon = Date.now() + WINDOW_AHEAD_MS;
  const windowStart = Date.parse(syncWindowStart());
  // An incremental listing reports changes anywhere in the calendar; only the
  // window is kept.
  const inWindow = new Set(
    events.filter((e) => {
      if (e.cancelled) return false;
      const at = Date.parse(e.startsAt);
      return Number.isFinite(at) && at <= horizon && at >= windowStart;
    }),
  );
  const pending: PendingCancel[] = [];
  // Tenant predicate: user, workspace and integration ids from the integration row, on every statement.
  await withServiceTx(async (db) => {
    const stored = await loadStored(db, integration, [...inWindow].map((e) => e.externalId));
    const seen: string[] = [];
    for (const event of events) {
      if (event.cancelled) {
        const c = await removeEvent(db, integration, event.externalId);
        if (c) pending.push(c);
        continue;
      }
      if (!inWindow.has(event)) {
        // An incremental change that moved the event BEYOND the horizon must
        // take its stored row with it: the row kept the old time, stayed
        // eligible, and a bot was sent to the meeting's old slot until the
        // next day's full listing. Only the beyond-horizon move is removed —
        // an edit to a past event must not delete its history.
        if (incrementalMoveRemoves(Date.parse(event.startsAt), horizon, fullListing)) {
          const c = await removeEvent(db, integration, event.externalId);
          if (c) pending.push(c);
        }
        continue;
      }
      seen.push(event.externalId);
      const c = await upsertEvent(db, integration, event, stored.get(event.externalId) ?? null, joinAll);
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

    // The provider's new token is stored in the same transaction as the changes
    // it covers (§8.1), with the window it belongs to. After a full Google
    // listing it replaces the old one outright: that one was for another window.
    // An incremental listing keeps the stored window: its token is still the
    // one the full listing was issued, and must lapse with that listing's day.
    await db.query(
      `update app.integrations
          set sync_cursor = case when $4::boolean then $3 else coalesce($3, sync_cursor) end,
              sync_window = case when $4::boolean then $5 else sync_window end,
              last_sync_at = now(), last_error = null${await hasSyncAttemptColumn() ? ", last_sync_attempt_at = now()" : ""}
        where id = $1 and user_id = $2`,
      [integration.id, integration.user_id, nextCursor, fullListing && integration.kind === "google_calendar", windowKey],
    );
  });

  const cancelled = await applyCancellations(integration, pending);
  // No vocabulary harvest from invitations: names are not read (see the header).
  return { events: events.length, cancelled };
}

/**
 * Whether app.integrations.last_sync_attempt_at exists yet (its migration is
 * applied separately from the deploy). Probed once per process; until it
 * exists the sweep keeps the old ordering and failure handling.
 */
let syncAttemptColumn: Promise<boolean> | null = null;
function hasSyncAttemptColumn(): Promise<boolean> {
  syncAttemptColumn ??= withService((db) =>
    // tenancy: exempt — schema introspection, no tenant rows involved.
    db.maybe(
      `select 1 as present from information_schema.columns
        where table_schema = 'app' and table_name = 'integrations' and column_name = 'last_sync_attempt_at'`,
    ),
  )
    .then((r) => !!r)
    .catch(() => false);
  return syncAttemptColumn;
}

const syncCalendars: Handler = async (payload) => {
  const onlyUser = typeof payload.user_id === "string" ? payload.user_id : null;
  const onlyKind =
    payload.kind === "google_calendar" || payload.kind === "zoom" || payload.kind === "microsoft"
      ? payload.kind
      : null;

  // Rotation is by last ATTEMPT where the column exists (failures rotate
  // too), by last success until its migration runs.
  const attemptCol = await hasSyncAttemptColumn();
  const integrations = await withService((db) =>
    // tenancy: exempt — calendar sync sweep over active integrations; each row carries its own user and workspace.
    db.query<IntegrationRow>(
      `select id, user_id, workspace_id, kind::text as kind, external_account, sync_cursor, sync_window from app.integrations
        where kind in ('google_calendar','zoom','microsoft') and status = 'active'
          and ($1::char(26) is null or user_id = $1)
          and ($2::text is null or kind::text = $2)
        order by ${attemptCol ? "coalesce(last_sync_attempt_at, last_sync_at, 'epoch')" : "coalesce(last_sync_at, 'epoch')"} limit 25`,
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
      // The ATTEMPT rotates to the back of the sweep queue, so 25 permanently
      // failing integrations cannot occupy every tick and starve the rest —
      // while last_sync_at stays what the product shows: the last SUCCESSFUL
      // sync. Until the attempt column's migration runs, only the error is
      // recorded (the old behaviour).
      const attemptCol = await hasSyncAttemptColumn();
      await withService((db) =>
        // Tenant predicate: the integration id from the sweep row.
        db.query(
          attemptCol
            ? "update app.integrations set last_error = $2, last_sync_attempt_at = now() where id = $1"
            : "update app.integrations set last_error = $2 where id = $1",
          [integration.id, `sync: ${(err instanceof Error ? err.message : String(err)).slice(0, 200)}`],
        ),
      ).catch(() => {});
    }
  }
  return { integrations: integrations.rows.length, synced, cancelled };
};

// ---------------------------------------------------------------------------
// The dispatch scan, BOT_JOIN_LEAD_SECONDS before each start. §8.2, FR-CAP-002/004/006, NFR-023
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

/**
 * How far apart a calendar event's start and an existing session's scheduled
 * time may be for the event to take that session instead of a bot of its own,
 * while that session's bot is not yet in the meeting. A recurring link is the
 * same meeting every week; only a session for this occurrence (or one joined
 * by hand just before it) is the same meeting. A bot already recording in the
 * room is taken whatever its time (dispatchEvent).
 */
const LINK_WINDOW_SECONDS = 15 * 60;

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
   and e.hidden_at is null
   -- Only a meeting Wiss knew about in time (0046). One first seen after it
   -- began — the past the sync now imports, or a meeting entered for earlier
   -- today — is never dispatched late and never recorded as missed.
   and e.start_known_at <= e.starts_at + interval '5 minutes'
   -- A meeting set aside as "not in the plan" is eligible again once the plan
   -- includes auto-join (an upgrade, or a plan change such as 0045); until then
   -- it stays out, so the scan doesn't mark it again on every tick.
   and (e.skip_reason is null or e.skip_reason = 'quota'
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
      await lockWorkspace(db, event.workspace_id);

      // One meeting, one bot (FR-CAP-006, NFR-023): the same meeting may be in
      // Google Calendar and in Zoom's own list, or already joined by link.
      // Only a session whose bot can still record *this* meeting counts. Any
      // session of the last four hours used to: one already finished, or whose
      // bot had been asked to leave, or an earlier occurrence of a recurring
      // link, took the event and left the meeting with no bot at all.
      // A bot already recording in the room counts whenever it was sent (by
      // link well before the start, or for the meeting before on the same
      // link): a second bot would record alongside it and post the link again.
      //
      // WORKSPACE-wide, not per owner: two members invited to the same
      // meeting used to each get a bot — two bots visibly in the room, two
      // quota holds, two charges. The workspace lock above serialises this,
      // so the first member's dispatch wins and the second's event links to
      // it. Known cost until session sharing covers it: the second member
      // sees the meeting handled but may not open the recording themself.
      const candidates = await db.query<{ id: string; status: string; join_url: string | null; listed_key: string | null }>(
        `select s.id, s.status, s.join_url, c.meeting_key as listed_key
           from app.sessions s
           left join app.calendar_events c on c.id = s.calendar_event_id and c.user_id = s.owner_user_id
          where s.workspace_id = $1 and s.source = 'bot'
            and s.deleted_at is null
            and s.status in ('scheduled','dispatching','joining','waiting_room','capturing')
            and s.provider_completed_at is null and s.leave_requested_at is null
            and s.created_at > now() - interval '4 hours'
            and (s.status = 'capturing'
                 or s.scheduled_at between $2::timestamptz - make_interval(secs => $3)
                                       and $2::timestamptz + make_interval(secs => $3))
          order by s.created_at desc limit 25`,
        [event.workspace_id, event.starts_at, LINK_WINDOW_SECONDS],
      );
      // Compared as meetings, not as text: a link joined by hand is stored as
      // parsed, the calendar's as listed, and the two rarely match exactly.
      const key = event.meeting_key ?? meetingKeyOfUrl(event.conference_url);
      const existing = findExistingSession(candidates.rows, event.conference_url, key, meetingKeyOfUrl);
      if (existing) {
        await db.query("update app.calendar_events set dispatched_session_id = $2, skip_reason = null where id = $1 and user_id = $3", [
          event.id,
          existing.id,
          event.user_id,
        ]);
        // Said every time: a meeting that ends up without a bot is traced
        // from here to the session that took its place.
        log.info("calendar event linked to an existing session", {
          event_id: event.id,
          session_id: existing.id,
          session_status: existing.status,
        });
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
        event.max_session_seconds,
        true,
      );
      await db.query("update app.calendar_events set dispatched_session_id = $2, skip_reason = null where id = $1 and user_id = $3", [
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
      const marked = await withService((db) =>
        // Tenant predicate: the event's own id and owner; notify once, but retry
        // during the join window if a previous reservation is released.
        db.query("update app.calendar_events set skip_reason = 'quota' where id = $1 and user_id = $2 and skip_reason is distinct from 'quota' returning id", [event.id, event.user_id]),
      );
      if (marked.rowCount) await notify(event.user_id, {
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

export interface DispatchScan {
  due: number;
  /** Per dispatchEvent outcome: dispatched, linked, skipped:<why>. */
  outcomes: Record<string, number>;
  missed: number;
}

/** Finds events due for dispatch (BOT_JOIN_LEAD_SECONDS before the start), and records the ones that were missed. §17.5 */
export async function scanDispatchDue(): Promise<DispatchScan> {
  const due = await withService((db) =>
    // tenancy: exempt — the dispatch sweep spans every workspace; each row carries its own workspace and owner, re-checked by the joins.
    db.query<DueEvent>(
      `select e.id, e.user_id, e.workspace_id, e.title, e.conference_url, e.meeting_key, e.starts_at, e.ends_at,
              p.features, p.max_session_seconds, coalesce(pr.language::text, 'he') as language
       ${ELIGIBLE}
         and e.starts_at between now() - interval '5 minutes' and now() + make_interval(secs => $1)
       order by case when e.skip_reason = 'quota' then 1 else 0 end, e.starts_at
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
                       and e.skip_reason is distinct from 'quota'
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

  const scan = { due: due.rows.length, outcomes, missed: missed.rows.length };
  // Only when there was something to do, so the minute's tick stays quiet.
  // Tracing a late or absent bot starts with what the scan did about its event.
  if (scan.due || scan.missed) log.info("calendar dispatch scan", { ...scan, bots_configured: capabilities().bots });
  return scan;
}

export const calendarHandlers: HandlerMap = {
  [QUEUES.calendarSync]: { run: syncCalendars },
  // The dispatch scanner also rides every runOnce tick (see ./index.ts).
  [QUEUES.captureScan + ".dispatch"]: { run: scanDispatchDue },
};
