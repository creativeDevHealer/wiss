import "server-only";
import { NextResponse } from "next/server";
import { withUser, withService, withServiceTx, type Db } from "../db";
import { route, publicRoute, readJson, field } from "../http";
import { problem } from "../problem";
import { audit } from "../audit";
import { capabilities, env } from "../env";
import { encryptSecret, decryptSecret, newToken } from "../crypto";
import { enqueueNow, QUEUES } from "../jobs";
import { notify } from "../notify";
import { cancelSession, CANCELLABLE, type SessionStatus } from "../sessions";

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
        // happening, not to be able to change anyone's calendar.
        scopes: [
          "https://www.googleapis.com/auth/calendar.events.readonly",
          "https://www.googleapis.com/auth/userinfo.email",
        ],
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
    default:
      throw problem.validation(`${kind} does not use OAuth.`);
  }
}

const OAUTH_KINDS: Kind[] = ["google_calendar", "zoom"];
const PROVIDER_LABEL: Record<Kind, string> = {
  google_calendar: "Google Calendar",
  zoom: "Zoom",
  whatsapp: "WhatsApp",
  microsoft: "Microsoft",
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
      configured: { google_calendar: caps.googleCalendar, zoom: caps.zoom, whatsapp: caps.whatsapp },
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
  await withService((db) =>
    // Service pool: oauth_states is revoked from the API role so a compromised
    // request path cannot enumerate in-flight authorisations. §5.3
    db.query(
      `insert into app.oauth_states (state, user_id, workspace_id, kind, redirect_to, expires_at)
       values ($1,$2,$3,$4,$5, now() + interval '10 minutes')`,
      [state, principal.userId, principal.workspaceId, kind, next],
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
    return NextResponse.redirect(redirectTarget(stored?.redirect_to, { error: error.slice(0, 60), kind }));
  }
  if (!code || !state) throw problem.validation("Missing code or state.");

  // Service pool: the one-time OAuth state authorises; it is then bound to the caller's account below.
  const pending = await withService((db) =>
    db.maybe<{ user_id: string; workspace_id: string; kind: Kind; redirect_to: string }>(
      `delete from app.oauth_states
        where state = $1 and kind = $2 and expires_at > now()
        returning user_id, workspace_id, kind, redirect_to`,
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

  const tokens = await exchange(kind, code);
  // Zoom's deauthorization webhook names the account by Zoom user id, so the
  // connection keeps it — without it, removal from Zoom's side has no row to
  // find (FR-INT-013).
  const zoomAccount = kind === "zoom" ? await fetchZoomAccount(tokens.access_token) : null;
  const account =
    kind === "google_calendar" ? (await fetchGoogleProfile(tokens.access_token)).email : (zoomAccount?.email ?? "zoom");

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
        zoomAccount?.id ?? null,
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
  const kind = field.enum({ kind: params.kind }, "kind", ["google_calendar", "zoom", "whatsapp"] as const);

  // Tenant predicate: the caller's own user id and the integration kind.
  const row = await withService((db) =>
    db.maybe<{ id: string; workspace_id: string; access_token_enc: Buffer | null; refresh_token_enc: Buffer | null }>(
      "select id, workspace_id, access_token_enc, refresh_token_enc from app.integrations where user_id = $1 and kind = $2",
      [principal.userId, kind],
    ),
  );
  if (!row) throw problem.notFound("integration");

  let revocation: "not_applicable" | "revoked" | "pending" = "not_applicable";
  if (kind !== "whatsapp") {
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
 */
export const GET_calendarEvents = route(async ({ principal, url }) => {
  const from = url.searchParams.get("from") ?? new Date(Date.now() - 6 * 3600_000).toISOString();
  const to = url.searchParams.get("to") ?? new Date(Date.now() + 30 * 86_400_000).toISOString();
  if (Number.isNaN(Date.parse(from)) || Number.isNaN(Date.parse(to))) {
    throw problem.validation("from and to are ISO timestamps.");
  }

  return withUser(principal.userId, async (db) => {
    const rows = await db.query(
      `select e.id, e.external_event_id, e.title, e.starts_at, e.ends_at, e.conference_url, e.platform,
              e.is_all_day, e.self_response,
              (e.join_intent and e.join_cancelled_at is null) as join_intent,
              e.join_forced, e.join_cancelled_at, e.skip_reason, e.missed_at, e.dispatched_session_id,
              jsonb_array_length(coalesce(e.attendees, '[]'::jsonb)) as attendee_count,
              i.kind as source,
              s.status as session_status, s.failure_code as session_failure_code
         from app.calendar_events e
         join app.integrations i on i.id = e.integration_id
         left join app.sessions s on s.id = e.dispatched_session_id
        where e.user_id = $1 and e.starts_at between $2::timestamptz and $3::timestamptz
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
    const cancelled = await cancelSession(row.dispatched_session_id, { reason: "user", actorUserId: principal.userId });
    if (cancelled) sessionStatus = "cancelled";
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
// Token exchange and refresh
// ---------------------------------------------------------------------------
interface TokenResponse {
  access_token: string;
  refresh_token?: string;
  expires_in?: number;
}

async function exchange(kind: Kind, code: string): Promise<TokenResponse> {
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
      ...(kind === "google_calendar" ? { client_id: config.clientId!, client_secret: config.clientSecret! } : {}),
    }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) {
    // The provider's body can contain the code we just sent; do not surface it.
    throw problem.conflict(`The provider rejected the authorisation (${res.status}).`);
  }
  return (await res.json()) as TokenResponse;
}

/** Whether a refresh response means the grant is gone, as opposed to a transient or config fault. */
function refreshRejected(kind: Kind, status: number, body: string): boolean {
  if (status !== 400 && status !== 401) return false;
  let parsed: { error?: string; reason?: string } = {};
  try {
    parsed = JSON.parse(body) as typeof parsed;
  } catch {
    /* not JSON */
  }
  if (parsed.error === "invalid_grant") return true;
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
    let res: Response;
    try {
      res = await fetch(config.tokenUrl, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          ...(row.kind === "zoom" ? { authorization: basicAuth(config) } : {}),
        },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: refresh,
          ...(row.kind === "google_calendar" ? { client_id: config.clientId!, client_secret: config.clientSecret! } : {}),
        }),
        signal: AbortSignal.timeout(20_000),
      });
    } catch (err) {
      await db.query("update app.integrations set last_error = $2 where id = $1", [
        integrationId,
        `refresh unreachable: ${(err as Error).message.slice(0, 120)}`,
      ]);
      return null;
    }

    if (!res.ok) {
      const body = (await res.text().catch(() => "")).slice(0, 500);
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
