import "server-only";
import { createHash } from "node:crypto";
import { NextResponse } from "next/server";
import { withUser, withService, withServiceTx, type Db } from "../db";
import { route, publicRoute, readJson, field, clientIp } from "../http";
import { problem } from "../problem";
import { audit } from "../audit";
import { requireWriter } from "../auth";
import { capabilities, env } from "../env";
import { encryptSecret, decryptSecret, newToken } from "../crypto";
import { enqueueNow, idempotencyKey, QUEUES } from "../jobs";
import { notify } from "../notify";
import { cancelSessionIfUnshared, CANCELLABLE, type SessionStatus } from "../sessions";
import { meetingKey, parseMeetingUrl, type MeetingPlatform } from "../meetingLinks";
import { defaultEnd, EVENT_TITLE_MAX, eventJoinIntent, planEventEdit, type EventEdit } from "../../calendar";

/**
 * Integrations. §15, §16.2
 *
 * Token custody is the whole of this module's risk. Access and refresh tokens
 * are envelope-encrypted at rest (§4.5) and decrypted only where the provider
 * call is made. Nothing here returns a token to a client, logs one, or puts one
 * in an error message.
 *
 * §15.1, rule by rule:
 *   Refresh in one place   getAccessToken() refreshes under a row lock, so two
 *                          workers cannot race and invalidate each other's token.
 *   Fail visibly           a refresh the provider rejects marks the connection
 *                          `revoked` and tells the user auto-join has stopped
 *                          (integration.revoked, FR-INT-005).
 *   Revoke upstream        disconnecting calls the provider's revocation endpoint
 *                          first; one that fails is kept and retried by the
 *                          health job, and synced events are purged at once
 *                          (FR-INT-004).
 */

export type Kind = "google_calendar" | "zoom" | "whatsapp" | "microsoft";

interface Provider {
  authorizeUrl: string;
  tokenUrl: string;
  revokeUrl?: string;
  clientId?: string;
  clientSecret?: string;
  redirectUri?: string;
  scopes: string[];
  /**
   * Earlier OAuth clients whose connections still refresh. A refresh token is
   * honoured only by the client that issued it, so after a client migration a
   * connection made with the old one keeps working until its owner reconnects.
   */
  previousClients?: { clientId: string; clientSecret: string }[];
}

function provider(kind: Kind): Provider {
  switch (kind) {
    case "google_calendar":
      return {
        authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth",
        tokenUrl: "https://oauth2.googleapis.com/token",
        revokeUrl: "https://oauth2.googleapis.com/revoke",
        clientId: env.googleClientId,
        clientSecret: env.googleClientSecret,
        redirectUri: env.googleRedirectUri,
        // Read-only, deliberately. §15 — the product needs to know a meeting is
        // happening, not to be able to change anyone's calendar. calendar.readonly
        // rather than the narrower calendar.events.readonly because it is the
        // scope Google verified for this app; an unverified scope would bring
        // back the "unverified app" screen.
        scopes: [
          "https://www.googleapis.com/auth/calendar.readonly",
          "https://www.googleapis.com/auth/userinfo.email",
        ],
        previousClients:
          env.googleLegacyClientId && env.googleLegacyClientSecret
            ? [{ clientId: env.googleLegacyClientId, clientSecret: env.googleLegacyClientSecret }]
            : [],
      };
    case "zoom":
      return {
        authorizeUrl: "https://zoom.us/oauth/authorize",
        tokenUrl: "https://zoom.us/oauth/token",
        revokeUrl: "https://zoom.us/oauth/revoke",
        clientId: env.zoomClientId,
        clientSecret: env.zoomClientSecret,
        redirectUri: env.zoomRedirectUri,
        // FR-INT-010/011: the user's own identity and their own upcoming
        // meetings. No recordings, transcripts, chat or other users.
        scopes: ["meeting:read", "user:read"],
      };
    case "microsoft":
      return {
        authorizeUrl: "https://login.microsoftonline.com/common/oauth2/v2.0/authorize",
        tokenUrl: "https://login.microsoftonline.com/common/oauth2/v2.0/token",
        clientId: env.microsoftClientId,
        clientSecret: env.microsoftClientSecret,
        redirectUri: env.microsoftRedirectUri,
        // Delegated, read-only access. offline_access keeps background calendar
        // sync alive without broad application permissions or admin consent.
        scopes: ["offline_access", "User.Read", "Calendars.Read"],
      };
    default:
      throw problem.validation(`${kind} does not use OAuth.`);
  }
}

const OAUTH_KINDS: Kind[] = ["google_calendar", "zoom", "microsoft"];
const PROVIDER_LABEL: Record<Kind, string> = {
  google_calendar: "Google Calendar",
  zoom: "Zoom",
  whatsapp: "WhatsApp",
  microsoft: "Outlook Calendar",
};

function basicAuth(config: Provider): string {
  return `Basic ${Buffer.from(`${config.clientId}:${config.clientSecret}`).toString("base64")}`;
}

/**
 * A same-origin path to come back to after the provider's consent screen.
 * C18: onboarding sends its own step. Anything else — an absolute URL, a
 * protocol-relative `//evil.com`, a backslash trick — is refused.
 */
export function safeReturnTo(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const v = value.trim();
  if (!v || v.length > 500) return null;
  if (!/^\/(?![/\\])/.test(v)) return null;
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\\]/.test(v)) return null;
  return v;
}

export const GET_list = route(async ({ principal }) =>
  withUser(principal.userId, async (db) => {
    const rows = await db.query(
      `select kind, external_account, scopes, status, last_sync_at, last_error,
              token_expires_at, status = 'active' as connected,
              (status = 'active' and refresh_token_enc is null and token_expires_at is not null
                 and token_expires_at < now() + interval '3 days') as expiring
         from app.integrations where user_id = $1`,
      [principal.userId],
    );
    const caps = capabilities();
    return {
      data: rows.rows,
      available: OAUTH_KINDS,
      configured: {
        google_calendar: caps.googleCalendar,
        zoom: caps.zoom,
        microsoft: caps.microsoft,
        whatsapp: caps.whatsapp,
      },
    };
  }),
);

/** POST /integrations/:kind/connect {return_to?} → {authorize_url, state} */
export const POST_connect = route(async ({ principal, params, url, request }) => {
  const kind = field.enum({ kind: params.kind }, "kind", OAUTH_KINDS);
  const config = provider(kind);
  if (!config.clientId || !config.clientSecret || !config.redirectUri) {
    throw problem.notConfigured(`${kind} (client id/secret/redirect)`);
  }

  const body = (request.headers.get("content-type") ?? "").includes("application/json")
    ? await readJson(request).catch(() => ({}) as Record<string, unknown>)
    : ({} as Record<string, unknown>);
  // Same-origin paths only. This value comes back as the redirect after the
  // provider's consent screen, and "@evil.com" appended to the app's URL is a
  // redirect to evil.com.
  const next =
    safeReturnTo(body.return_to) ??
    safeReturnTo(url.searchParams.get("return_to")) ??
    safeReturnTo(url.searchParams.get("next")) ??
    "/settings?tab=integrations";

  const { token: state } = newToken();
  const codeVerifier = kind === "microsoft" ? newToken().token : null;
  await withService((db) =>
    // Service pool: oauth_states is revoked from the API role so a compromised
    // request path cannot enumerate in-flight authorisations. §5.3
    db.query(
      `insert into app.oauth_states (state, user_id, workspace_id, kind, redirect_to, code_verifier, expires_at)
       values ($1,$2,$3,$4,$5,$6, now() + interval '10 minutes')`,
      [state, principal.userId, principal.workspaceId, kind, next, codeVerifier],
    ),
  );

  const authorize = new URL(config.authorizeUrl);
  authorize.searchParams.set("client_id", config.clientId);
  authorize.searchParams.set("redirect_uri", config.redirectUri);
  authorize.searchParams.set("response_type", "code");
  authorize.searchParams.set("state", state);
  if (kind === "google_calendar") {
    authorize.searchParams.set("scope", config.scopes.join(" "));
    // Without these two, Google returns a refresh token only on the very first
    // authorisation — and a reconnect then silently produces an integration
    // that stops working in an hour.
    authorize.searchParams.set("access_type", "offline");
    authorize.searchParams.set("prompt", "consent");
  } else if (kind === "microsoft") {
    authorize.searchParams.set("scope", config.scopes.join(" "));
    authorize.searchParams.set("prompt", "select_account");
    authorize.searchParams.set("response_mode", "query");
    authorize.searchParams.set(
      "code_challenge",
      createHash("sha256").update(codeVerifier!).digest("base64url"),
    );
    authorize.searchParams.set("code_challenge_method", "S256");
  }
  return { authorize_url: authorize.toString(), state };
});

/** Where the callback sends the browser: the stored return path, re-checked, plus a flag. */
function redirectTarget(stored: string | null | undefined, extra: Record<string, string>): string {
  const home = new URL(env.appUrl);
  let target = new URL(safeReturnTo(stored) ?? "/settings?tab=integrations", home);
  if (target.origin !== home.origin) target = new URL("/settings?tab=integrations", home);
  for (const [k, v] of Object.entries(extra)) target.searchParams.set(k, v);
  return target.toString();
}

/**
 * GET /oauth/:kind/callback
 *
 * Only ever an integration connection: Supabase Auth owns Google sign-in as of
 * migration 0011 and returns to /api/v1/auth/callback. §15
 */
export const GET_callback = publicRoute(async ({ params, url, principal }) => {
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  const error = url.searchParams.get("error");
  const kind = field.enum({ kind: params.kind }, "kind", OAUTH_KINDS);

  if (error) {
    // The user declined on the provider's screen. Send them back where they came from.
    const stored = state
      ? await withService((db) =>
          // Service pool: the one-time OAuth state names the flow being abandoned; consumed here.
          db.maybe<{ redirect_to: string | null }>(
            "delete from app.oauth_states where state = $1 and kind = $2 returning redirect_to",
            [state, kind],
          ),
        )
      : null;
    // Microsoft names the cause (admin consent required, tenant blocked, …) only
    // as an AADSTS code in error_description; the code alone is safe to show.
    const aadsts = url.searchParams.get("error_description")?.match(/AADSTS\d{4,6}/)?.[0];
    return NextResponse.redirect(
      redirectTarget(stored?.redirect_to, { error: error.slice(0, 60), kind, ...(aadsts ? { error_code: aadsts } : {}) }),
    );
  }
  if (!code || !state) throw problem.validation("Missing code or state.");

  // Service pool: the one-time OAuth state authorises; it is then bound to the caller's account below.
  const pending = await withService((db) =>
    db.maybe<{ user_id: string; workspace_id: string; kind: Kind; redirect_to: string; code_verifier: string | null }>(
      `delete from app.oauth_states
        where state = $1 and kind = $2 and expires_at > now()
        returning user_id, workspace_id, kind, redirect_to, code_verifier`,
      [state, kind],
    ),
  );
  // A state that is unknown, expired or already used is a CSRF attempt or a
  // replayed callback. Neither should produce a connected integration.
  if (!pending) throw problem.validation("This authorisation link is invalid or has expired.");

  // The state belongs to the account that started the connection, and the
  // callback must come back in that account's browser. Without this check,
  // someone could start a connection, send the consent link to a victim, and
  // have the victim's calendar tokens land in the sender's account.
  if (!principal || principal.userId !== pending.user_id) {
    return NextResponse.redirect(redirectTarget(pending.redirect_to, { error: "account_mismatch", kind }));
  }

  const tokens = await exchange(kind, code, pending.code_verifier);
  // Zoom's deauthorization webhook names the account by Zoom user id, so the
  // connection keeps it — without it, removal from Zoom's side has no row to
  // find (FR-INT-013).
  const zoomAccount = kind === "zoom" ? await fetchZoomAccount(tokens.access_token) : null;
  const microsoftAccount = kind === "microsoft" ? await fetchMicrosoftProfile(tokens.access_token) : null;
  const account =
    kind === "google_calendar"
      ? (await fetchGoogleProfile(tokens.access_token)).email
      : kind === "microsoft"
        ? (microsoftAccount?.email ?? "Microsoft")
        : (zoomAccount?.email ?? "zoom");

  // Tenant predicate: user and workspace from the consumed state, which matches the caller.
  await withServiceTx(async (db) => {
    await db.query(
      `insert into app.integrations
         (user_id, workspace_id, kind, external_account, scopes,
          access_token_enc, refresh_token_enc, token_expires_at, status, external_user_id)
       values ($1,$2,$3,$4,$5,$6,$7, now() + make_interval(secs => $8), 'active', $9)
       on conflict (user_id, kind) do update
         set external_account = excluded.external_account,
             external_user_id = coalesce(excluded.external_user_id,
                                         app.integrations.external_user_id),
             scopes = excluded.scopes,
             access_token_enc = excluded.access_token_enc,
             -- A refresh token is only returned on first consent for some
             -- providers; keep the one we hold rather than nulling it.
             refresh_token_enc = coalesce(excluded.refresh_token_enc,
                                          app.integrations.refresh_token_enc),
             token_expires_at = excluded.token_expires_at,
             status = 'active',
             last_error = null,
             expiry_warned_at = null`,
      [
        pending.user_id,
        pending.workspace_id,
        kind,
        account,
        provider(kind).scopes,
        encryptSecret(tokens.access_token),
        encryptSecret(tokens.refresh_token ?? null),
        tokens.expires_in ?? 3600,
        zoomAccount?.id ?? microsoftAccount?.id ?? null,
      ],
    );
  });

  await audit({
    actorUserId: pending.user_id,
    workspaceId: pending.workspace_id,
    action: "integration.connected",
    targetType: "integration",
    metadata: { kind, account },
  });

  // First sync now, not at the next five-minute tick: the user is looking.
  await enqueueNow(QUEUES.calendarSync, { user_id: pending.user_id, kind }, { key: `${QUEUES.calendarSync}|connect|${pending.user_id}|${kind}|${Date.now()}` });
  return NextResponse.redirect(redirectTarget(pending.redirect_to, { connected: kind }));
});

// ---------------------------------------------------------------------------
// Upstream revocation. FR-INT-004, §15.1
// ---------------------------------------------------------------------------

/**
 * Revokes a grant at the provider. `ok` means the grant is gone — revoked now,
 * or already invalid (a 4xx for a token the provider no longer knows is the
 * outcome wanted, and retrying it would never succeed). Network errors, 429s
 * and 5xx are failures the caller keeps and retries.
 *
 *   Google   the refresh token (revoking it revokes the whole grant); the
 *            access token only when no refresh token is held.
 *   Zoom     the access token, with Basic client credentials.
 */
export async function revokeUpstream(
  kind: Kind,
  token: { value: string; type: "access" | "refresh" },
): Promise<{ ok: boolean; error?: string }> {
  if (kind !== "google_calendar" && kind !== "zoom") return { ok: true };
  const config = provider(kind);
  if (!config.revokeUrl) return { ok: true };
  try {
    const res = await fetch(config.revokeUrl, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        ...(kind === "zoom" && config.clientId && config.clientSecret ? { authorization: basicAuth(config) } : {}),
      },
      body: new URLSearchParams({ token: token.value }),
      signal: AbortSignal.timeout(20_000),
    });
    if (res.ok) return { ok: true };
    if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) {
      // Already invalid, or never valid: nothing left to revoke.
      return { ok: true };
    }
    return { ok: false, error: `revoke ${res.status}` };
  } catch (err) {
    return { ok: false, error: (err as Error).message.slice(0, 200) };
  }
}

/** DELETE /integrations/:kind — revokes upstream, then purges synced data. */
export const DELETE_disconnect = route(async ({ principal, params }) => {
  const kind = field.enum({ kind: params.kind }, "kind", ["google_calendar", "zoom", "microsoft", "whatsapp"] as const);

  // Tenant predicate: the caller's own user id and the integration kind.
  const row = await withService((db) =>
    db.maybe<{ id: string; workspace_id: string; access_token_enc: Buffer | null; refresh_token_enc: Buffer | null }>(
      "select id, workspace_id, access_token_enc, refresh_token_enc from app.integrations where user_id = $1 and kind = $2",
      [principal.userId, kind],
    ),
  );
  if (!row) throw problem.notFound("integration");

  let revocation: "not_applicable" | "revoked" | "pending" = "not_applicable";
  if (kind !== "whatsapp" && kind !== "microsoft") {
    const refresh = decryptSecret(row.refresh_token_enc);
    const access = decryptSecret(row.access_token_enc);
    // Google: the refresh token revokes the whole grant. Zoom revokes by access token.
    const token =
      kind === "google_calendar"
        ? refresh
          ? { value: refresh, type: "refresh" as const }
          : access
            ? { value: access, type: "access" as const }
            : null
        : access
          ? { value: access, type: "access" as const }
          : null;
    if (token) {
      // Revoked upstream first. A local delete alone leaves a live grant on the
      // provider that the user believes they have removed.
      const result = await revokeUpstream(kind, token);
      revocation = result.ok ? "revoked" : "pending";
      if (!result.ok) {
        // Tenant predicate: the caller's own user and workspace; the health job retries it.
        await withService((db) =>
          db.query(
            `insert into app.pending_revocations (user_id, workspace_id, kind, token_enc, token_type, last_error, next_attempt_at)
             values ($1,$2,$3,$4,$5,$6, now() + interval '10 minutes')`,
            [principal.userId, row.workspace_id, kind, encryptSecret(token.value), token.type, result.error ?? null],
          ),
        );
      }
    }
  }

  // Tenant predicate: the integration id from the caller-scoped read above.
  await withServiceTx(async (db) => {
    await db.query("delete from app.calendar_events where integration_id = $1 and user_id = $2", [row.id, principal.userId]);
    await db.query("delete from app.integrations where id = $1 and user_id = $2", [row.id, principal.userId]);
  });

  await audit({
    actorUserId: principal.userId,
    workspaceId: principal.workspaceId,
    action: "integration.disconnected",
    metadata: { kind, revocation },
  });
  return { ok: true, revocation };
});

// ---------------------------------------------------------------------------
// Calendar
// ---------------------------------------------------------------------------

/**
 * GET /calendar/events
 *
 * `join_intent` is the *effective* intent — the event's intent with the user's
 * per-meeting skip applied — so every reader agrees on whether the bot is
 * going (FR-CAP-003). The raw pieces come alongside for the widget: the skip,
 * a forced join, why the scanner held back, and the dispatched session's
 * status.
 *
 * Synced and manual meetings alike (0046), with whatever the user edited in
 * Wiss already in place: `source` is the calendar a meeting came from, or
 * "manual"; `editable` says the day panel may change its title, time and link
 * (an all-day event has no time to change); `edited` that a synced meeting
 * differs from the provider's. A meeting deleted in Wiss is hidden and never
 * listed. `from` and `to` bound the start; the month view asks for one month.
 */
const CALENDAR_RANGE_MAX_MS = 62 * 86_400_000;

export const GET_calendarEvents = route(async ({ principal, url }) => {
  const from = url.searchParams.get("from") ?? new Date(Date.now() - 6 * 3600_000).toISOString();
  const to = url.searchParams.get("to") ?? new Date(Date.now() + 30 * 86_400_000).toISOString();
  if (Number.isNaN(Date.parse(from)) || Number.isNaN(Date.parse(to))) {
    throw problem.validation("from and to are ISO timestamps.");
  }
  if (Date.parse(to) - Date.parse(from) > CALENDAR_RANGE_MAX_MS) {
    throw problem.validation("from and to may be at most 62 days apart.", { field: "to" });
  }

  return withUser(principal.userId, async (db) => {
    const rows = await db.query(
      `select e.id, e.external_event_id, e.title, e.starts_at, e.ends_at, e.conference_url, e.platform,
              e.is_all_day, e.self_response,
              (e.join_intent and e.join_cancelled_at is null) as join_intent,
              e.join_forced, e.join_cancelled_at, e.skip_reason, e.missed_at, e.dispatched_session_id,
              jsonb_array_length(coalesce(e.attendees, '[]'::jsonb)) as attendee_count,
              case when e.origin = 'manual' then 'manual' else i.kind::text end as source,
              not e.is_all_day as editable,
              (e.title_overridden or e.time_overridden or e.link_overridden) as edited,
              s.status as session_status, s.failure_code as session_failure_code,
              (s.status = 'capturing' and (s.provider_completed_at is not null or s.leave_requested_at is not null)) as session_saving
         from app.calendar_events e
         left join app.integrations i on i.id = e.integration_id
         left join app.sessions s on s.id = e.dispatched_session_id
        where e.user_id = $1 and e.hidden_at is null
          and e.starts_at between $2::timestamptz and $3::timestamptz
        order by e.starts_at`,
      [principal.userId, from, to],
    );
    return { data: rows.rows };
  });
});

/**
 * POST /calendar/events/:id/skip
 *
 * Cancels the bot for one meeting, leaving the default intact. FR-CAP-003
 * `join_cancelled_at` rather than clearing `join_intent`, so a later sync that
 * re-reads the event does not resurrect the join the user declined. A bot
 * already dispatched but not yet recording is recalled.
 */
export const POST_calendarSkip = route(async ({ principal, params }) => {
  const row = await withUser(principal.userId, async (db) => {
    const event = await db.maybe<{ id: string; join_cancelled_at: Date; dispatched_session_id: string | null }>(
      `update app.calendar_events set join_cancelled_at = now(), join_forced = false
        where id = $1 and user_id = $2
        returning id, join_cancelled_at, dispatched_session_id`,
      [params.id, principal.userId],
    );
    if (!event) throw problem.notFound("calendar event");
    const session = event.dispatched_session_id
      ? await db.maybe<{ status: SessionStatus }>("select status from app.sessions where id = $1", [event.dispatched_session_id])
      : null;
    return { ...event, session_status: session?.status ?? null };
  });

  let sessionStatus = row.session_status;
  if (row.dispatched_session_id && sessionStatus && CANCELLABLE.includes(sessionStatus)) {
    // Dispatch dedupe is workspace-wide, so another member's event may ride
    // this very session. This member skipping THEIR copy (already recorded
    // above as join_cancelled_at) must not recall a bot the others still
    // need: riders are counted inside the cancel's own transaction, under
    // the dispatch lock, and either way this member's event is unbound.
    const recall = await recallBot(row.dispatched_session_id, sessionStatus, "user", principal.userId, row.id);
    if (recall.cancelled) sessionStatus = "cancelled";
  }
  return { id: row.id, join_cancelled_at: row.join_cancelled_at, join_intent: false, session_status: sessionStatus };
});

/**
 * POST /calendar/events/:id/join — the bot should join this one after all.
 * Stored as `join_forced`, which survives the next sync recomputing the event's
 * own intent. A session cancelled by an earlier skip is let go, so the scanner
 * can dispatch afresh.
 */
export const POST_calendarJoin = route(async ({ principal, params }) =>
  withUser(principal.userId, async (db) => {
    const row = await db.maybe<{ id: string; dispatched_session_id: string | null }>(
      `update app.calendar_events
          set join_intent = true, join_forced = true, join_cancelled_at = null, skip_reason = null
        where id = $1 and user_id = $2
        returning id, dispatched_session_id`,
      [params.id, principal.userId],
    );
    if (!row) throw problem.notFound("calendar event");
    if (row.dispatched_session_id) {
      await db.query(
        `update app.calendar_events set dispatched_session_id = null
          where id = $1 and user_id = $2
            and dispatched_session_id in (select id from app.sessions where status in ('cancelled','failed'))`,
        [row.id, principal.userId],
      );
    }
    return { id: row.id, join_intent: true };
  }),
);

// ---------------------------------------------------------------------------
// Meetings added, edited and deleted in Wiss. FR-CAP-001, FR-INT-002
//
// The rail's day panel adds a meeting by hand, edits one, or deletes one. None
// of it reaches Google or Zoom: the integrations are read-only toward the
// provider (FR-INT-002). A manual meeting is a calendar_events row of origin
// 'manual' (0046) and joins the same dispatch scan as a synced one. An edit to
// a synced meeting marks the fields it changed as overridden, and the sync keeps
// them (mergeSyncedEvent). A deleted synced meeting is hidden with its bot
// cancelled, so the next sync cannot bring it back. Every statement runs under
// the caller's RLS, which admits their own events and nothing else
// (calendar_events_own, 0007).
// ---------------------------------------------------------------------------

/** One budget for adding, editing and deleting meetings, per user. */
const EVENT_EDIT_LIMIT = { limit: 60, windowSeconds: 600 };

/** How far from today a meeting may be placed: a year either way. */
const EVENT_HORIZON_MS = 366 * 86_400_000;

function eventTime(body: Record<string, unknown>, name: string): string {
  const raw = field.string(body, name, { max: 40 });
  const at = Date.parse(raw);
  if (!Number.isFinite(at) || Math.abs(at - Date.now()) > EVENT_HORIZON_MS) {
    throw problem.validation(`${name} must be an ISO timestamp within a year of today.`, { field: name });
  }
  return new Date(at).toISOString();
}

interface EventLink {
  url: string | null;
  platform: MeetingPlatform | null;
  key: string | null;
}

/**
 * The meeting link, classified exactly as the join dialog and the sync
 * classify it (meetingLinks.ts). Empty or null means no link; anything that is
 * not a Zoom, Meet or Teams meeting is refused with the parser's code.
 */
function eventLink(body: Record<string, unknown>): EventLink {
  const raw = field.optionalString(body, "conference_url", { max: 2000 });
  if (!raw) return { url: null, platform: null, key: null };
  const parsed = parseMeetingUrl(raw);
  if (!parsed.ok) {
    throw problem.validation("conference_url must be a Zoom, Google Meet or Microsoft Teams meeting link.", {
      field: "conference_url",
      code: parsed.code,
    });
  }
  return { url: parsed.target.meetingUrl, platform: parsed.target.platform, key: meetingKey(parsed.target) };
}

/** The caller's auto-join preference, as the sync reads it (join_mode 'all'). */
async function joinsAll(db: Db, userId: string): Promise<boolean> {
  const prefs = await db.maybe<{ join_mode: string }>("select join_mode from app.user_preferences where user_id = $1", [
    userId,
  ]);
  return (prefs?.join_mode ?? "all") === "all";
}

/**
 * Recalls a bot sent for a meeting since moved, relinked or deleted — unless
 * capture has begun, or another member's calendar event still rides the same
 * session (workspace-wide dedupe): one member's edit must never take the bot
 * away from the rest. Riders are counted in the cancel's own transaction,
 * under the dispatch scan's workspace lock (sessions.cancelSessionIfUnshared).
 *
 * Whether cancelled or merely blocked by riders, the EDITING member's own
 * event is unbound, so their meeting is dispatched afresh at its new time or
 * link — a mover left bound to the old-time bot would never get the new one.
 * An error cancels and unbinds nothing: fail closed, keep the bot.
 */
export async function recallBot(
  sessionId: string | null,
  status: SessionStatus | null,
  reason: "user" | "reschedule",
  actorUserId: string,
  exceptEventId: string | null = null,
): Promise<{ cancelled: boolean; freed: boolean }> {
  if (!sessionId || !status || !CANCELLABLE.includes(status)) return { cancelled: false, freed: false };
  let out: Awaited<ReturnType<typeof cancelSessionIfUnshared>>;
  try {
    out = await cancelSessionIfUnshared(sessionId, exceptEventId, { reason, actorUserId });
  } catch (err) {
    console.warn(`[calendar] recall ${sessionId}:`, (err as Error).message);
    return { cancelled: false, freed: false };
  }
  const freed = !!out.row || out.blocked;
  if (freed && exceptEventId) {
    await withUser(actorUserId, (db) =>
      db.query(
        `update app.calendar_events set dispatched_session_id = null
          where id = $1 and user_id = $2 and dispatched_session_id = $3`,
        [exceptEventId, actorUserId, sessionId],
      ),
    );
  }
  return { cancelled: !!out.row, freed };
}

/** POST /calendar/events {title, starts_at, ends_at?, conference_url?} — a meeting added by hand. */
export const POST_calendarEvent = route(
  async ({ principal, request }) => {
    const body = await readJson(request);
    const title = field.string(body, "title", { max: EVENT_TITLE_MAX });
    const startsAt = eventTime(body, "starts_at");
    const endsAt = body.ends_at === undefined || body.ends_at === null ? defaultEnd(startsAt) : eventTime(body, "ends_at");
    if (Date.parse(endsAt) <= Date.parse(startsAt)) {
      throw problem.validation("ends_at must be after starts_at.", { field: "ends_at" });
    }
    const link = eventLink(body);

    const row = await withUser(principal.userId, async (db) => {
      // The rule a synced meeting follows (§8.1): a joinable link and the
      // auto-join preference. The scan then applies the plan's auto_join.
      const intent = eventJoinIntent(
        { platform: link.platform, isAllDay: false, selfResponse: "accepted" },
        await joinsAll(db, principal.userId),
      );
      return db.one<{ id: string; starts_at: Date }>(
        `insert into app.calendar_events
           (user_id, workspace_id, origin, title, starts_at, ends_at, conference_url, platform,
            is_all_day, self_response, join_intent, meeting_key, updated_at)
         values ($1, $2, 'manual', $3, $4::timestamptz, $5::timestamptz, $6, $7, false, 'accepted', $8, $9, now())
         returning id, starts_at`,
        [principal.userId, principal.workspaceId, title, startsAt, endsAt, link.url, link.platform, intent, link.key],
      );
    });

    await audit({
      actorUserId: principal.userId,
      workspaceId: principal.workspaceId,
      action: "calendar.event_created",
      targetType: "calendar_event",
      targetId: row.id,
      ip: clientIp(request),
      metadata: { platform: link.platform },
    });
    return {
      id: row.id,
      source: "manual",
      title,
      starts_at: row.starts_at,
      ends_at: endsAt,
      conference_url: link.url,
      platform: link.platform,
      editable: true,
    };
  },
  { status: 201, rateLimit: EVENT_EDIT_LIMIT },
);

/**
 * PATCH /calendar/events/:id {title?, starts_at?, conference_url?}
 *
 * Changes a meeting in Wiss only. On a synced meeting each field the edit
 * actually changes is marked overridden (0046), and the sync keeps it from then
 * on. A new start keeps the meeting's length and — like a meeting the provider
 * moved (§8.1) — clears earlier refusals, counts as known from now, and
 * recalls a bot already sent for the old time or link unless capture has begun.
 */
export const PATCH_calendarEvent = route(
  async ({ principal, params, request }) => {
    const body = await readJson(request);
    const edit: EventEdit = {};
    if ("title" in body) edit.title = field.string(body, "title", { max: EVENT_TITLE_MAX });
    if ("starts_at" in body) edit.startsAt = eventTime(body, "starts_at");
    const link = "conference_url" in body ? eventLink(body) : null;

    const out = await withUser(principal.userId, async (db) => {
      const current = await db.maybe<{
        id: string;
        origin: "sync" | "manual";
        title: string | null;
        starts_at: Date;
        ends_at: Date | null;
        conference_url: string | null;
        platform: string | null;
        meeting_key: string | null;
        is_all_day: boolean;
        self_response: string | null;
      }>(
        `select id, origin, title, starts_at, ends_at, conference_url, platform::text as platform, meeting_key,
                is_all_day, self_response
           from app.calendar_events
          where id = $1 and user_id = $2 and hidden_at is null
          for update`,
        [params.id, principal.userId],
      );
      if (!current) throw problem.notFound("calendar event");
      if (current.is_all_day) throw problem.conflict("An all-day event has no time to edit.", { field: "starts_at" });

      // The same meeting pasted again, spelled differently, is not a change.
      if (link && !(link.key && link.key === current.meeting_key)) edit.conferenceUrl = link.url;
      const plan = planEventEdit(
        {
          title: current.title,
          startsAt: new Date(current.starts_at).toISOString(),
          endsAt: current.ends_at ? new Date(current.ends_at).toISOString() : null,
          conferenceUrl: current.conference_url,
        },
        edit,
      );
      const platform = plan.changed.link ? (link?.platform ?? null) : current.platform;
      const key = plan.changed.link ? (link?.key ?? null) : current.meeting_key;
      const synced = current.origin === "sync";
      const intent = eventJoinIntent(
        { platform, isAllDay: false, selfResponse: current.self_response },
        await joinsAll(db, principal.userId),
      );

      const row = await db.one<{
        id: string;
        title: string | null;
        starts_at: Date;
        ends_at: Date | null;
        conference_url: string | null;
        platform: string | null;
        dispatched_session_id: string | null;
      }>(
        `update app.calendar_events
            set title = $3, starts_at = $4::timestamptz, ends_at = $5::timestamptz,
                conference_url = $6, platform = $7, meeting_key = $8,
                join_intent = $9 or join_forced,
                title_overridden = title_overridden or $10,
                time_overridden = time_overridden or $11,
                link_overridden = link_overridden or $12,
                skip_reason = case when $13 then null else skip_reason end,
                missed_at = case when $13 then null else missed_at end,
                start_known_at = case when $13 then now() else start_known_at end,
                updated_at = now()
          where id = $1 and user_id = $2
          returning id, title, starts_at, ends_at, conference_url, platform::text as platform, dispatched_session_id`,
        [
          current.id,
          principal.userId,
          plan.title,
          plan.startsAt,
          plan.endsAt,
          plan.conferenceUrl,
          platform,
          key,
          intent,
          synced && plan.changed.title,
          synced && plan.changed.time,
          synced && plan.changed.link,
          plan.changed.time,
        ],
      );
      const session =
        row.dispatched_session_id && (plan.changed.time || plan.changed.link)
          ? await db.maybe<{ status: SessionStatus }>("select status from app.sessions where id = $1", [
              row.dispatched_session_id,
            ])
          : null;
      return { row, changed: plan.changed, synced, sessionStatus: session?.status ?? null };
    });

    // Cancelled or blocked-by-riders alike, recallBot unbinds this event so
    // the scan dispatches the meeting afresh at its new time or link.
    await recallBot(out.row.dispatched_session_id, out.sessionStatus, "reschedule", principal.userId, out.row.id);

    const fields = (Object.keys(out.changed) as (keyof typeof out.changed)[]).filter((k) => out.changed[k]);
    if (fields.length) {
      await audit({
        actorUserId: principal.userId,
        workspaceId: principal.workspaceId,
        action: "calendar.event_changed",
        targetType: "calendar_event",
        targetId: out.row.id,
        ip: clientIp(request),
        metadata: { fields, origin: out.synced ? "sync" : "manual" },
      });
    }
    return {
      id: out.row.id,
      title: out.row.title,
      starts_at: out.row.starts_at,
      ends_at: out.row.ends_at,
      conference_url: out.row.conference_url,
      platform: out.row.platform,
    };
  },
  { rateLimit: EVENT_EDIT_LIMIT },
);

/**
 * DELETE /calendar/events/:id
 *
 * A manual meeting is deleted. A synced one is hidden instead — the provider
 * still lists it, and the next sync would insert it again — with its join
 * cancelled. Either way a bot already sent is recalled unless it is recording.
 */
export const DELETE_calendarEvent = route(
  async ({ principal, params, request }) => {
    const out = await withUser(principal.userId, async (db) => {
      const current = await db.maybe<{ id: string; origin: "sync" | "manual"; dispatched_session_id: string | null }>(
        `select id, origin, dispatched_session_id from app.calendar_events
          where id = $1 and user_id = $2 and hidden_at is null
          for update`,
        [params.id, principal.userId],
      );
      if (!current) throw problem.notFound("calendar event");
      const session = current.dispatched_session_id
        ? await db.maybe<{ status: SessionStatus }>("select status from app.sessions where id = $1", [
            current.dispatched_session_id,
          ])
        : null;
      if (current.origin === "manual") {
        await db.query("delete from app.calendar_events where id = $1 and user_id = $2", [current.id, principal.userId]);
      } else {
        await db.query(
          `update app.calendar_events
              set hidden_at = now(), join_intent = false, join_forced = false,
                  join_cancelled_at = coalesce(join_cancelled_at, now()), updated_at = now()
            where id = $1 and user_id = $2`,
          [current.id, principal.userId],
        );
      }
      return { ...current, sessionStatus: session?.status ?? null };
    });

    await recallBot(out.dispatched_session_id, out.sessionStatus, "user", principal.userId, out.id);
    await audit({
      actorUserId: principal.userId,
      workspaceId: principal.workspaceId,
      action: "calendar.event_removed",
      targetType: "calendar_event",
      targetId: out.id,
      ip: clientIp(request),
      metadata: { origin: out.origin },
    });
    return { ok: true, outcome: out.origin === "manual" ? "deleted" : "hidden" };
  },
  { rateLimit: EVENT_EDIT_LIMIT },
);

/**
 * POST /calendar/events/:id/session — a meeting page for a past calendar
 * meeting that was never recorded.
 *
 * The dashboard and My Meetings list such a meeting as a failed row; opening
 * it needs a session to open. This creates one: the caller's own meeting only,
 * once it is over, as a bot meeting failed with `not_recorded` — title, times,
 * platform and link from the calendar, and nothing else. No quota is held or
 * consumed (nothing was captured) and nobody is notified (nothing happened).
 * The event is marked dispatched to it, so the lists show the session once,
 * as a failed meeting, and no longer the calendar row.
 *
 * Idempotent: the event row is locked, and a second press returns the session
 * the first one created. A meeting still running is refused — the bot may yet
 * be sent to it.
 */
export const POST_calendarSession = route(
  async ({ principal, params, request }) => {
    requireWriter(principal);
    const out = await withUser(principal.userId, async (db) => {
      const event = await db.maybe<{
        id: string;
        workspace_id: string;
        title: string | null;
        starts_at: Date;
        ends_at: Date | null;
        conference_url: string | null;
        platform: string | null;
        is_all_day: boolean;
        over: boolean;
        dispatched_session_id: string | null;
      }>(
        `select id, workspace_id, title, starts_at, ends_at, conference_url, platform::text as platform,
                is_all_day, coalesce(ends_at, starts_at) <= now() as over, dispatched_session_id
           from app.calendar_events
          where id = $1 and user_id = $2 and hidden_at is null
          for update`,
        [params.id, principal.userId],
      );
      if (!event) throw problem.notFound("calendar event");
      if (event.dispatched_session_id) return { sessionId: event.dispatched_session_id, created: false, platform: event.platform };
      if (event.is_all_day) throw problem.conflict("An all-day event is not a meeting.", { code: "all_day" });
      if (!event.over) throw problem.conflict("The meeting has not ended yet.", { code: "not_ended" });

      // One opened earlier whose link to the event was since let go (a forced
      // join frees a failed session) is the same meeting, not a second one.
      const earlier = await db.maybe<{ id: string }>(
        `select id from app.sessions
          where calendar_event_id = $1 and owner_user_id = $2 and failure_code = 'not_recorded'
            and deleted_at is null
          order by created_at desc limit 1`,
        [event.id, principal.userId],
      );
      let sessionId = earlier?.id ?? null;
      if (!sessionId) {
        const prefs = await db.maybe<{ language: string }>(
          "select language::text as language from app.user_preferences where user_id = $1",
          [principal.userId],
        );
        const row = await db.one<{ id: string }>(
          `insert into app.sessions
             (workspace_id, owner_user_id, title, source, platform, join_url, language, status,
              failure_code, scheduled_at, started_at, ended_at, calendar_event_id)
           values ($1,$2,$3,'bot',$4,$5,$6,'failed','not_recorded',$7::timestamptz,$7::timestamptz,$8::timestamptz,$9)
           returning id`,
          [
            event.workspace_id,
            principal.userId,
            event.title ?? "",
            event.platform,
            event.conference_url,
            prefs?.language === "en" ? "en" : "he",
            event.starts_at,
            event.ends_at,
            event.id,
          ],
        );
        sessionId = row.id;
      }
      await db.query("update app.calendar_events set dispatched_session_id = $3 where id = $1 and user_id = $2", [
        event.id,
        principal.userId,
        sessionId,
      ]);
      return { sessionId, created: !earlier, platform: event.platform };
    });

    if (out.created) {
      await audit({
        actorUserId: principal.userId,
        workspaceId: principal.workspaceId,
        action: "session.created",
        targetType: "session",
        targetId: out.sessionId,
        ip: clientIp(request),
        metadata: { created_via: "calendar", calendar_event_id: params.id, failure_code: "not_recorded", platform: out.platform },
      });
    }
    return { session_id: out.sessionId, created: out.created };
  },
  { rateLimit: EVENT_EDIT_LIMIT },
);

/**
 * POST /calendar/sync — "sync now" for the caller's own connected calendars.
 *
 * Enqueues the ordinary maintenance.calendar_sync job (workers/calendar.ts),
 * one per connected Google Calendar, Microsoft calendar or Zoom, scoped to the caller. The key is
 * fixed per user and calendar, and a job leaves the queue only once it has run,
 * so pressing again while one is waiting adds nothing. `requested_at` is the
 * server's clock: the rail waits for last_sync_at (GET /integrations) to pass it.
 */
export const POST_calendarSync = route(
  async ({ principal }) => {
    const rows = await withUser(principal.userId, (db) =>
      db.query<{ kind: "google_calendar" | "zoom" | "microsoft" }>(
        `select kind::text as kind from app.integrations
          where user_id = $1 and status = 'active' and kind in ('google_calendar','zoom','microsoft')`,
        [principal.userId],
      ),
    );
    if (rows.rows.length === 0) throw problem.conflict("No calendar is connected.", { code: "not_connected" });

    const requestedAt = new Date().toISOString();
    let queued = 0;
    for (const { kind } of rows.rows) {
      const added = await enqueueNow(
        QUEUES.calendarSync,
        { user_id: principal.userId, kind },
        { key: idempotencyKey(QUEUES.calendarSync, ["now", principal.userId, kind]) },
      );
      if (added) queued++;
    }
    return { kinds: rows.rows.map((r) => r.kind), queued, requested_at: requestedAt };
  },
  { rateLimit: { limit: 10, windowSeconds: 300 } },
);

// ---------------------------------------------------------------------------
// Token exchange and refresh
// ---------------------------------------------------------------------------
interface TokenResponse {
  access_token: string;
  refresh_token?: string;
  expires_in?: number;
}

async function exchange(kind: Kind, code: string, codeVerifier: string | null): Promise<TokenResponse> {
  const config = provider(kind);
  const res = await fetch(config.tokenUrl, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      ...(kind === "zoom" ? { authorization: basicAuth(config) } : {}),
    },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: config.redirectUri!,
      ...(kind === "google_calendar" || kind === "microsoft"
        ? { client_id: config.clientId!, client_secret: config.clientSecret! }
        : {}),
      ...(kind === "microsoft" ? { scope: config.scopes.join(" "), code_verifier: codeVerifier ?? "" } : {}),
    }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) {
    // The provider's body can contain the code we just sent; do not surface it.
    throw problem.conflict(`The provider rejected the authorisation (${res.status}).`);
  }
  return (await res.json()) as TokenResponse;
}

function oauthError(body: string): { error?: string; reason?: string } {
  try {
    return JSON.parse(body) as { error?: string; reason?: string };
  } catch {
    return {};
  }
}

/**
 * Whether a refresh was refused because the token belongs to a different OAuth
 * client — the next client in `previousClients` may be the one that issued it.
 * Not `invalid_client`: that is this deployment's own credential being wrong.
 */
export function wrongClient(status: number, body: string): boolean {
  return (status === 400 || status === 401) && oauthError(body).error === "unauthorized_client";
}

/** Whether a refresh response means the grant is gone, as opposed to a transient or config fault. */
export function refreshRejected(kind: Kind, status: number, body: string): boolean {
  if (status !== 400 && status !== 401) return false;
  const parsed = oauthError(body);
  if (parsed.error === "invalid_grant") return true;
  // Issued to a client this deployment no longer holds: only a reconnect mends
  // it, and leaving the row active would sync nothing without saying so.
  if (wrongClient(status, body)) return true;
  // Zoom answers an expired or revoked refresh token with invalid_request / "Invalid Token!".
  return kind === "zoom" && /invalid token/i.test(parsed.reason ?? body);
}

/**
 * A live access token for an integration, refreshed if it expires within
 * `minValiditySeconds`. The one place tokens are refreshed (§15.1): the row is
 * locked for the duration, so a concurrent caller waits and then reads the
 * token this one wrote rather than spending the refresh token a second time.
 *
 * Returns null when there is no usable token. A rejected refresh marks the
 * integration revoked and notifies its owner; a transient failure records the
 * error and leaves the status alone, so one bad minute at the provider does
 * not disconnect anyone.
 */
export async function getAccessToken(
  integrationId: string,
  options: { minValiditySeconds?: number } = {},
): Promise<{ token: string; kind: Kind } | null> {
  const margin = Math.max(60, options.minValiditySeconds ?? 60) * 1000;
  let revoked: { user_id: string; workspace_id: string; kind: Kind; why: string } | null = null;

  // Tenant predicate: the integration's primary key; every caller passes an id it has already scoped.
  const result = await withServiceTx(async (db) => {
    const row = await db.maybe<{
      user_id: string;
      workspace_id: string;
      kind: Kind;
      access_token_enc: Buffer | null;
      refresh_token_enc: Buffer | null;
      token_expires_at: Date | null;
      status: string;
    }>(
      `select user_id, workspace_id, kind, access_token_enc, refresh_token_enc, token_expires_at, status
         from app.integrations where id = $1 for update`,
      [integrationId],
    );
    if (!row || row.status !== "active") return null;

    const valid = row.token_expires_at && row.token_expires_at.getTime() - Date.now() > margin;
    if (valid) {
      const token = decryptSecret(row.access_token_enc);
      if (token) return { token, kind: row.kind };
    }

    const refresh = decryptSecret(row.refresh_token_enc);
    if (!refresh) {
      if (row.token_expires_at && row.token_expires_at.getTime() > Date.now()) {
        const token = decryptSecret(row.access_token_enc);
        if (token) return { token, kind: row.kind };
      }
      await db.query("update app.integrations set status = 'expired', last_error = $2 where id = $1", [
        integrationId,
        "token expired and no refresh token is held; reconnect required",
      ]);
      revoked = { user_id: row.user_id, workspace_id: row.workspace_id, kind: row.kind, why: "expired" };
      return null;
    }

    const config = provider(row.kind);
    // The current client first; an earlier one only when the current client is
    // told the token is not its own.
    const clients = [{ clientId: config.clientId!, clientSecret: config.clientSecret! }, ...(config.previousClients ?? [])];
    let res!: Response;
    let body = "";
    try {
      for (const client of clients) {
        res = await fetch(config.tokenUrl, {
          method: "POST",
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            ...(row.kind === "zoom" ? { authorization: basicAuth(config) } : {}),
          },
          body: new URLSearchParams({
            grant_type: "refresh_token",
            refresh_token: refresh,
            ...(row.kind === "google_calendar" || row.kind === "microsoft"
              ? { client_id: client.clientId, client_secret: client.clientSecret }
              : {}),
            ...(row.kind === "microsoft" ? { scope: config.scopes.join(" ") } : {}),
          }),
          signal: AbortSignal.timeout(20_000),
        });
        if (res.ok) break;
        body = (await res.text().catch(() => "")).slice(0, 500);
        if (!wrongClient(res.status, body)) break;
      }
    } catch (err) {
      await db.query("update app.integrations set last_error = $2 where id = $1", [
        integrationId,
        `refresh unreachable: ${(err as Error).message.slice(0, 120)}`,
      ]);
      return null;
    }

    if (!res.ok) {
      if (refreshRejected(row.kind, res.status, body)) {
        // The user revoked access on their side, or the grant lapsed. Mark it
        // and say so — silent failure here looks like the product not working.
        await db.query("update app.integrations set status = 'revoked', last_error = $2 where id = $1", [
          integrationId,
          `refresh rejected (${res.status})`,
        ]);
        revoked = { user_id: row.user_id, workspace_id: row.workspace_id, kind: row.kind, why: "revoked" };
      } else {
        await db.query("update app.integrations set last_error = $2 where id = $1", [
          integrationId,
          `refresh failed (${res.status})`,
        ]);
      }
      return null;
    }

    const tokens = (await res.json()) as TokenResponse;
    await db.query(
      `update app.integrations
          set access_token_enc = $2,
              refresh_token_enc = coalesce($3, refresh_token_enc),
              token_expires_at = now() + make_interval(secs => $4),
              status = 'active', last_error = null, expiry_warned_at = null
        where id = $1`,
      [integrationId, encryptSecret(tokens.access_token), encryptSecret(tokens.refresh_token ?? null), tokens.expires_in ?? 3600],
    );
    return { token: tokens.access_token, kind: row.kind };
  });

  const lost = revoked as { user_id: string; workspace_id: string; kind: Kind; why: string } | null;
  if (lost) {
    await notify(lost.user_id, {
      kind: "failed",
      title: "integration.revoked",
      body: PROVIDER_LABEL[lost.kind],
      workspaceId: lost.workspace_id,
    });
  }
  return result;
}

/** The previous entry point, kept for callers that pass a Db; the refresh runs in its own locked transaction. */
export async function accessTokenFor(_db: Db, integrationId: string): Promise<{ token: string; kind: Kind } | null> {
  return getAccessToken(integrationId);
}

/**
 * The Google account a calendar connection belongs to, for display in settings.
 * An integration has to name the account it connected, which can differ from
 * the Google account the user signed in with.
 */
async function fetchGoogleProfile(token: string): Promise<{ email: string }> {
  const res = await fetch("https://www.googleapis.com/oauth2/v3/userinfo", {
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw problem.conflict("Could not read the Google profile.");
  return (await res.json()) as { email: string };
}

/** The connected Zoom account: its email for display, its id for Zoom's webhooks. */
async function fetchZoomAccount(token: string): Promise<{ email: string; id: string | null }> {
  const res = await fetch("https://api.zoom.us/v2/users/me", {
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) return { email: "zoom", id: null };
  const json = (await res.json()) as { email?: string; id?: string };
  return { email: json.email ?? "zoom", id: json.id ?? null };
}

/** The Microsoft account shown in settings and retained for audit context. */
async function fetchMicrosoftProfile(token: string): Promise<{ email: string; id: string | null }> {
  const res = await fetch("https://graph.microsoft.com/v1.0/me?$select=id,mail,userPrincipalName", {
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) return { email: "Microsoft", id: null };
  const json = (await res.json()) as { id?: string; mail?: string; userPrincipalName?: string };
  return { email: json.mail ?? json.userPrincipalName ?? "Microsoft", id: json.id ?? null };
}
