import "server-only";
import { normalizeIsraeliPhone, isPhoneAccountEmail, phoneProven } from "../../phoneAuth";
import { cookies } from "next/headers";
import { confirmedRegistrationEvent } from "../marketingRegistration";
import { attachSignupAttribution } from "../funnel";
import { parseEncodedAttribution } from "../../growth/attribution";
import { isReportableTrial } from "../../funnel-rules";
import { NextResponse } from "next/server";
import type { EmailOtpType, User } from "@supabase/supabase-js";
import {
  consumeVerificationToken,
  currentPrincipal,
  endAllSessions,
  endOtherSessions,
  endSession,
  liveAuthUser,
  mailboxProven,
  markEmailVerified,
  requirePrincipal,
  requireRecentAuth,
  seatsUsedSql,
  sendVerificationEmail,
  sessionContext,
} from "../auth";
import { withService, withUser, type Db } from "../db";
import { audit } from "../audit";
import { clientIp, field, readJson, publicRoute, route } from "../http";
import { problem, problemResponse, ProblemError } from "../problem";
import { authConfigured, supabaseServer } from "../supabase";
import { env } from "../env";
import { hmacHex, safeEqual } from "../crypto";
import { BUCKETS, signRead } from "../storage";
import { LOCALE_COOKIE, isLocale } from "../../i18n/config";
import { refreshCalendarJoinIntent } from "../calendarPreferences";
import { MIN_PASSWORD_LENGTH, passwordLongEnough, passwordFailureCode } from "../../password-policy";
import { requireTrialActivation } from "../trial-activation";
import { ONBOARDING_TRIAL_STEP } from "../../onboarding-steps";

/** Authentication and first-run endpoints. §16, §20, FR-AUTH-*, FR-ONB-* */

/**
 * Marks a browser whose account has finished onboarding, so middleware.ts can
 * send everyone else to /onboarding without a database read (FR-ONB-001). The
 * value is the Supabase account id, so a second account signing in on the same
 * browser is not waved through by the first one's cookie. It is a routing
 * hint, not a control: forging it skips a questionnaire and nothing else.
 * The same literal is in middleware.ts, which cannot import this module.
 */
export const ONBOARDED_COOKIE = "wiss_onb";

/**
 * Proves this browser followed a password-reset link, for the next hour
 * (FR-AUTH-004). Without it, POST /auth/reset/confirm would let any signed-in
 * session — a borrowed laptop — set a new password without knowing the old one.
 */
const RECOVERY_COOKIE = "wiss_recovery";
const RECOVERY_TTL_SECONDS = 60 * 60;
const YEAR = 365 * 24 * 3600;


// ---------------------------------------------------------------------------
// Cookies this module owns
// ---------------------------------------------------------------------------

/**
 * Mirrors the account's interface language and onboarding completion into
 * cookies the root layout and middleware read. Safe to call from any route
 * handler; a read-only context is silently skipped.
 */
async function syncAccountCookies(user: Record<string, unknown> | null, authUserId: string | undefined) {
  if (!user) return;
  try {
    const jar = await cookies();
    const secure = env.isProduction;
    if (isLocale(user.ui_locale) && jar.get(LOCALE_COOKIE)?.value !== user.ui_locale) {
      jar.set(LOCALE_COOKIE, user.ui_locale, { path: "/", sameSite: "lax", secure, maxAge: YEAR });
    }
    if (authUserId) {
      if (user.onboarding_done === true) {
        if (jar.get(ONBOARDED_COOKIE)?.value !== authUserId) {
          jar.set(ONBOARDED_COOKIE, authUserId, { path: "/", sameSite: "lax", secure, httpOnly: true, maxAge: YEAR });
        }
      } else if (jar.get(ONBOARDED_COOKIE)) {
        jar.delete(ONBOARDED_COOKIE);
      }
    }
  } catch {
    /* read-only context */
  }
}

function recoveryMac(authUserId: string, exp: number): string {
  return hmacHex(env.authSecret, `recovery:${authUserId}:${exp}`);
}

async function setRecoveryCookie(authUserId: string) {
  const exp = Math.floor(Date.now() / 1000) + RECOVERY_TTL_SECONDS;
  const jar = await cookies();
  jar.set(RECOVERY_COOKIE, `${exp}.${recoveryMac(authUserId, exp)}`, {
    path: "/",
    sameSite: "lax",
    secure: env.isProduction,
    httpOnly: true,
    maxAge: RECOVERY_TTL_SECONDS,
  });
}

async function recoveryCookieValid(authUserId: string): Promise<boolean> {
  const jar = await cookies();
  const raw = jar.get(RECOVERY_COOKIE)?.value ?? "";
  const [expText, mac] = raw.split(".");
  const exp = Number(expText);
  if (!mac || !Number.isFinite(exp) || exp < Date.now() / 1000) return false;
  return safeEqual(mac, recoveryMac(authUserId, exp));
}

async function clearRecoveryCookie() {
  try {
    (await cookies()).delete(RECOVERY_COOKIE);
  } catch {
    /* read-only context */
  }
}

// ---------------------------------------------------------------------------
// Sign-up, sign-in, sign-out
// ---------------------------------------------------------------------------

/**
 * Sign-up. Supabase owns the account; this endpoint owns the response shape.
 *
 * The app-side rows (workspace, membership, quota grant) are NOT created here.
 * They are provisioned on the first authenticated request, in `appUserIdFor`,
 * so that every route in — password, Google, a provider added next year —
 * lands in the same place. A sign-up path that provisioned separately would be
 * a second implementation to keep in step.
 */
export const POST_register = publicRoute(
  async ({ request }) => {
    const body = await readJson(request);
    const email = field.string(body, "email", { max: 320 }).trim().toLowerCase();
    const password = field.string(body, "password", { max: 200 });
    const displayName = field.optionalString(body, "display_name", { max: 120 });

    // The same rule the identity provider enforces (password-policy.ts), so
    // a refusal is ours, in our words, before the provider is asked.
    if (!passwordLongEnough(password)) {
      throw problem.validation(`password must be at least ${MIN_PASSWORD_LENGTH} characters.`, { field: "password", code: "password_too_short" });
    }
    // A visitor who answered the onboarding questions before signing up:
    // the answers travel with the account (user metadata), so a confirmation
    // link opened in another tab or on another device still lands on the
    // paywall with them. Sanitised like every other answer; never a phone.
    const carried = sanitiseAnswers(body.onboarding);
    const metadata: Record<string, unknown> = {
      ...(displayName ? { full_name: displayName } : {}),
      ...(Object.keys(carried).length ? { [SIGNUP_ANSWERS_KEY]: carried } : {}),
    };

    const supabase = await supabaseServer();
    const { data, error } = await supabase.auth.signUp({
      email,
      password,
      options: {
        data: Object.keys(metadata).length ? metadata : undefined,
        emailRedirectTo: `${env.appUrl}/api/v1/auth/callback?flow=signup&next=/onboarding`,
      },
    });
    if (error) throw fromSupabase(error);

    // With email confirmation on — the Supabase default — signUp returns a user
    // but no session. Say so plainly rather than pretending to be signed in.
    if (!data.session) {
      return {
        user: null,
        workspace: null,
        preferences: null,
        integrations: [],
        confirmation_required: true,
        email,
      };
    }

    // Confirmation off: sign in and start onboarding immediately. Mailbox
    // ownership remains a separate requirement for mailbox-based access.
    const principal = await requirePrincipal(request);
    if (Object.keys(carried).length) await seedOnboardingFromSignup(principal.userId, carried);
    await audit({ actorUserId: principal.userId, action: "auth.signed_in", ip: clientIp(request) });
    const me = await withUser(principal.userId, (db) => readMe(db, principal.userId));
    await syncAccountCookies(me.user, principal.authUserId);
    return { ...me, confirmation_required: false, verification_sent: false };
  },
  { status: 201, rateLimit: { limit: 5, windowSeconds: 600 } },
);

export const POST_login = publicRoute(
  async ({ request }) => {
    const body = await readJson(request);
    const email = field.string(body, "email", { max: 320 }).trim().toLowerCase();
    const supabase = await supabaseServer();
    const { error } = await supabase.auth.signInWithPassword({
      email,
      password: field.string(body, "password", { max: 200 }),
    });
    if (error) throw fromSupabase(error, email);

    const principal = await requirePrincipal(request);
    await audit({ actorUserId: principal.userId, action: "auth.signed_in", ip: clientIp(request) });
    const me = await withUser(principal.userId, (db) => readMe(db, principal.userId));
    await syncAccountCookies(me.user, principal.authUserId);
    return me;
  },
  { rateLimit: { limit: 10, windowSeconds: 300 } },
);

function otpPhone(body: Record<string, unknown>): string {
  const phone = normalizeIsraeliPhone(field.string(body, "phone", { max: 32 }));
  if (!phone) throw problem.validation("Enter an Israeli mobile number.", { field: "phone" });
  return phone;
}
export const POST_phoneSend = publicRoute(async ({ request }) => {
  const body = await readJson(request);
  const phone = otpPhone(body);
  if (body.mode !== "login" && body.mode !== "signup") throw problem.validation("Invalid mode.");
  if (body.mode === "signup" && body.accepted_terms !== true) throw new ProblemError("consent_required", "Accept the terms before signing up.");
  const supabase = await supabaseServer();
  const { error } = await supabase.auth.signInWithOtp({ phone, options: { shouldCreateUser: body.mode === "signup" } });
  if (error) {
    // Login must not disclose whether a number is registered.
    if (body.mode === "login" && error.code === "otp_disabled") return { sent: true, retry_after: 60 };
    throw fromSupabase(error);
  }
  return { sent: true, retry_after: 60 };
}, { rateLimit: { limit: 5, windowSeconds: 600 }, idempotent: false });

export const POST_phoneVerify = publicRoute(async ({ request }) => {
  const body = await readJson(request);
  const phone = otpPhone(body);
  const token = field.string(body, "code", { max: 6 });
  if (!/^\d{6}$/.test(token)) throw problem.validation("Enter the six-digit code.", { field: "code" });
  const supabase = await supabaseServer();
  const { data, error } = await supabase.auth.verifyOtp({ phone, token, type: "sms" });
  if (error || !data.session || !data.user || !phoneProven(data.user)) throw problem.unauthenticated();
  const principal = await requirePrincipal(request);
  await audit({ actorUserId: principal.userId, action: "auth.signed_in", ip: clientIp(request), metadata: { provider: "phone" } });
  const me = await withUser(principal.userId, (db) => readMe(db, principal.userId));
  await syncAccountCookies(me.user, principal.authUserId);
  return me;
}, { rateLimit: { limit: 10, windowSeconds: 300 }, idempotent: false });

export const POST_phoneLinkSend = route(async ({ principal, request }) => {
  await requireRecentAuth(principal);
  const phone = otpPhone(await readJson(request));
  const supabase = await supabaseServer();
  const { error } = await supabase.auth.updateUser({ phone });
  if (error) throw fromSupabase(error);
  return { sent: true, retry_after: 60 };
}, { rateLimit: { limit: 5, windowSeconds: 600 }, idempotent: false });

export const POST_phoneLinkVerify = route(async ({ principal, request }) => {
  await requireRecentAuth(principal);
  const body = await readJson(request);
  const phone = otpPhone(body);
  const token = field.string(body, "code", { max: 6 });
  if (!/^\d{6}$/.test(token)) throw problem.validation("Enter the six-digit code.");
  const supabase = await supabaseServer();
  const { data, error } = await supabase.auth.verifyOtp({ phone, token, type: "phone_change" });
  if (error || !data.user || data.user.id !== principal.authUserId || !phoneProven(data.user)) throw problem.unauthenticated();
  await audit({ actorUserId: principal.userId, action: "auth.signed_in", ip: clientIp(request), metadata: { event: "phone_linked" } });
  return { linked: true };
}, { rateLimit: { limit: 10, windowSeconds: 300 }, idempotent: false });

export const POST_logout = publicRoute(async ({ request, principal }) => {
  await endSession();
  if (principal) {
    await audit({
      actorUserId: principal.userId,
      workspaceId: principal.workspaceId,
      action: "auth.signed_out",
      ip: clientIp(request),
    });
  }
  try {
    (await cookies()).delete(ONBOARDED_COOKIE);
  } catch {
    /* read-only context */
  }
  return { ok: true };
});

/**
 * POST /auth/reauth — proves the person again for a sensitive action
 * (revoking sessions, deleting the account). FR-AUTH-007/008.
 *
 * An account with a second factor re-proves with a code: a password sign-in
 * would mint an aal1 session and demote the one it replaces. A password
 * account re-proves with its password. A Google-only account goes through
 * GET /auth/google?reauth=1 instead.
 */
export const POST_reauth = route(async ({ principal, request }) => {
  const body = await readJson(request);
  const supabase = await supabaseServer();

  if (principal.mfaEnabled) {
    const code = field.string(body, "code", { max: 12 }).replace(/\s+/g, "");
    if (!/^\d{6}$/.test(code)) throw problem.validation("The code is six digits.", { field: "code" });
    const { data } = await supabase.auth.mfa.listFactors();
    const factor = (data?.totp ?? []).find((f) => f.status === "verified");
    if (!factor) throw problem.conflict("No verified authenticator on this account.", { code: "mfa_not_enabled" });
    const { error } = await supabase.auth.mfa.challengeAndVerify({ factorId: factor.id, code });
    if (error) throw problem.validation("That code is not valid.", { field: "code", code: "invalid_code" });
  } else {
    const password = field.string(body, "password", { max: 200 });
    const before = await sessionContext();
    const { error } = await supabase.auth.signInWithPassword({ email: principal.email, password });
    if (error) {
      throw problem.validation("The password is incorrect.", { field: "password", code: "invalid_credentials" });
    }
    // Signing in again minted a new session for this browser; the one it
    // replaces would otherwise linger in the session list.
    if (before?.sessionId && principal.authUserId) {
      await withService((db) =>
        // Service pool: auth.sessions is Supabase's. Tenant predicate: the
        // replaced session's id and the caller's own Supabase account id.
        db.query("delete from auth.sessions where id = $1::uuid and user_id = $2::uuid", [
          before.sessionId,
          principal.authUserId,
        ]),
      ).catch(() => {});
    }
  }
  await audit({
    actorUserId: principal.userId,
    workspaceId: principal.workspaceId,
    action: "auth.signed_in",
    ip: clientIp(request),
    metadata: { reauth: true },
  });
  return { ok: true, authenticated_at: Math.floor(Date.now() / 1000) };
});

// ---------------------------------------------------------------------------
// Email verification. FR-AUTH-002
// ---------------------------------------------------------------------------

/** POST /auth/verify {token} — the application's verification link (/verify?token=…). */
export const POST_verify = publicRoute(
  async ({ request }) => {
    const body = await readJson(request);
    const token = field.string(body, "token", { max: 200 });
    const userId = await consumeVerificationToken(token);
    if (!userId) {
      throw problem.validation("This verification link is invalid or has expired.", { code: "link_invalid" });
    }
    await markEmailVerified(userId, "link");
    return { ok: true };
  },
  { rateLimit: { limit: 20, windowSeconds: 600 } },
);

/**
 * POST /auth/verify/resend — a new link.
 *
 * Signed in (Supabase auto-confirm, so the account exists but is unproven):
 * the application's link. Signed out with an address (Supabase confirmation
 * on, so sign-in itself is refused until confirmed): Supabase's own
 * confirmation email. The signed-out answer is identical whether or not the
 * address has an account — §20's enumeration rule.
 */
export const POST_verifyResend = publicRoute(
  async ({ principal, request }) => {
    const body = await readJson(request).catch(() => ({}) as Record<string, unknown>);

    if (principal) {
      const row = await withService((db) =>
        // Tenant predicate: the caller's own row.
        db.maybe<{ verified: boolean }>(
          "select email_verified_at is not null as verified from app.users where id = $1",
          [principal.userId],
        ),
      );
      if (row?.verified) return { ok: true, already_verified: true };
      const user = await liveAuthUser();
      if (user && mailboxProven(user)) {
        await markEmailVerified(principal.userId, "supabase");
        return { ok: true, already_verified: true };
      }
      const sent = await sendVerificationEmail(principal.userId);
      return { ok: true, sent, retry_after_seconds: 60 };
    }

    const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
    if (/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) && email.length <= 320) {
      const supabase = await supabaseServer();
      await supabase.auth
        .resend({
          type: "signup",
          email,
          options: { emailRedirectTo: `${env.appUrl}/api/v1/auth/callback?flow=signup&next=/onboarding` },
        })
        .catch(() => {});
    }
    return { ok: true };
  },
  { rateLimit: { limit: 5, windowSeconds: 600 } },
);

// ---------------------------------------------------------------------------
// Password reset. FR-AUTH-004
//
//   /reset                  asks for a link (always "sent")
//   Supabase email          single use; its lifetime is Supabase's "Email OTP
//                           expiration", set to 3600s (supabase/README.md)
//   /api/v1/auth/callback   ?flow=recovery: exchanges the link for a session
//                           and sets the recovery cookie
//   /reset/confirm          sets the new password; the person stays signed in,
//                           every other session is revoked
// ---------------------------------------------------------------------------

/**
 * Requests a reset link. Always reports success.
 *
 * A response that differs for a known and an unknown address is an account
 * enumeration oracle, and password reset is the easiest place to probe one.
 * Supabase does not distinguish either; the catch keeps it that way even if a
 * transport error would have.
 */
export const POST_resetRequest = publicRoute(
  async ({ request }) => {
    const body = await readJson(request);
    const email = field.string(body, "email", { max: 320 }).trim().toLowerCase();
    const supabase = await supabaseServer();
    await supabase.auth
      .resetPasswordForEmail(email, {
        redirectTo: `${env.appUrl}/api/v1/auth/callback?flow=recovery&next=/reset/confirm`,
      })
      .catch(() => {});
    return { ok: true, expires_in_seconds: 3600 };
  },
  { rateLimit: { limit: 5, windowSeconds: 600 } },
);

/** GET /auth/reset/confirm — whether this browser holds a live reset link. */
export const GET_resetStatus = publicRoute(async ({ principal }) => {
  const valid = !!principal?.authUserId && (await recoveryCookieValid(principal.authUserId));
  return {
    valid,
    email: valid ? principal!.email : null,
    // An account with a second factor enters its code first (§20).
    mfa_required: valid && principal!.mfaEnabled && principal!.aal !== "aal2",
  };
});

/**
 * Sets a new password after a reset link.
 *
 * Requires the recovery cookie the callback set for this account — a session
 * alone is not enough. The person who followed the link stays signed in; every
 * other session dies with the old password. Following the link also proves the
 * mailbox, so the address is recorded as verified.
 */
export const POST_resetConfirm = publicRoute(
  async ({ request, principal }) => {
    const body = await readJson(request);
    const password = field.string(body, "password", { max: 200 });
    if (!passwordLongEnough(password)) {
      throw problem.validation(`password must be at least ${MIN_PASSWORD_LENGTH} characters.`, { field: "password", code: "password_too_short" });
    }
    if (!principal?.authUserId || !(await recoveryCookieValid(principal.authUserId))) {
      throw problem.validation("This reset link is invalid or has expired.", { code: "reset_link_invalid" });
    }
    // Supabase refuses a password change from an aal1 session on an account
    // with a factor; ask for the code rather than failing obscurely.
    if (principal.mfaEnabled && principal.aal !== "aal2") throw problem.mfaRequired();

    const supabase = await supabaseServer();
    const { error } = await supabase.auth.updateUser({ password });
    if (error) throw fromSupabase(error);

    await clearRecoveryCookie();
    await markEmailVerified(principal.userId, "recovery");
    await audit({
      actorUserId: principal.userId,
      action: "auth.password_changed",
      ip: clientIp(request),
      metadata: { via: "reset_link" },
    });
    await endOtherSessions().catch((err) => console.warn("[auth] could not revoke other sessions", err));
    return { ok: true };
  },
  { rateLimit: { limit: 10, windowSeconds: 600 } },
);

/**
 * Maps a Supabase auth error onto this API's problem details. §16.1
 *
 * The wire contract does not change because the identity provider did: clients
 * localise from a stable `code`, so the codes must keep meaning what they meant.
 */
function fromSupabase(error: { message: string; status?: number; code?: string; reasons?: string[] }, email?: string) {
  const code = error.code ?? "";
  if (code === "user_already_exists" || (error.status === 422 && /already/i.test(error.message))) {
    return problem.conflict("An account with that address already exists.", { field: "email" });
  }
  // Only reachable with the right password, so it reveals nothing a wrong
  // guess would not. FR-AUTH-002: its own state, with a way to resend.
  if (code === "email_not_confirmed" || /email not confirmed/i.test(error.message)) {
    return new ProblemError("email_unverified", "Confirm your email address before signing in.", {
      field: "email",
      ...(email ? { email } : {}),
      resend_url: "/api/v1/auth/verify/resend",
    });
  }
  // Banned for the duration of the deletion grace (DELETE /account).
  if (code === "user_banned") {
    return new ProblemError("account_deleted", "This account is scheduled for deletion.");
  }
  if (error.status === 429 || /rate limit/i.test(code)) return problem.rateLimited(60);
  if (code === "weak_password") {
    return problem.validation("Please choose a different password.", {
      field: "password", code: passwordFailureCode(error),
    });
  }
  if (code === "invalid_credentials" || error.status === 400) {
    // Identical for an unknown address and a wrong password: a distinguishable
    // response is an account enumeration oracle.
    return problem.validation("Email or password is incorrect.", { field: "password", code: "invalid_credentials" });
  }
  if (code === "same_password") {
    return problem.validation("The new password must differ from the old one.", {
      field: "password",
      code: "same_password",
    });
  }
  return problem.validation("The request could not be completed.", { code: code || "auth_error" });
}

// ---------------------------------------------------------------------------
// The current principal, and everything a client needs on first paint.
// ---------------------------------------------------------------------------
export async function readMe(db: Db, userId: string) {
  // One round trip, not four. /me is on every first paint, and from a client
  // far from the database each sequential query costs a third of a second.
  const row = await db.one<{
    user: Record<string, unknown> | null;
    workspace: Record<string, unknown> | null;
    preferences: Record<string, unknown> | null;
    integrations: Record<string, unknown>[];
  }>(
    `select
       (select to_jsonb(x) from (
          select id, email, display_name, avatar_path, ui_locale, theme, role_tag,
                 company_name, company_description, recurring_topics, plan_choice,
                 mfa_enabled, mfa_reenroll_required, onboarding_state,
                 email_verified_at is not null as email_verified,
                 onboarding_done_at is not null as onboarding_done,
                 tour_done_at is not null as tour_done
            from app.users where id = $1) x) as "user",
       (select to_jsonb(x) from (
          select w.id, w.name, w.plan_code, w.seat_limit, w.default_recipients, w.domain_autojoin,
                 m.role, (w.owner_user_id = $1) as is_owner,
                 ${seatsUsedSql("w.id")} as seats_used
            from app.memberships m
            join app.workspaces w on w.id = m.workspace_id and w.deleted_at is null
           where m.user_id = $1 and m.accepted_at is not null and m.revoked_at is null
           -- The same choice principal resolution makes (auth.ts): the active
           -- workspace while that membership holds, otherwise their own.
           order by (m.workspace_id = (select active_workspace_id from app.user_preferences
                                        where user_id = $1)) desc nulls last,
                    (w.owner_user_id = $1) desc nulls last
           limit 1) x) as workspace,
       (select to_jsonb(x) from (
          select auto_transcribe, auto_summarise, speaker_id, language, join_mode, recipients,
                 deliver_email, deliver_whatsapp, notification_prefs, nav_width, rail_width,
                 dismissed_prompts, announce_on_join, reminders_enabled, reminder_minutes,
                 summary_length, default_summary_template,
                 phone_e164_enc is not null as phone_set
            from app.user_preferences where user_id = $1) x) as preferences,
       (select coalesce(jsonb_agg(to_jsonb(x)), '[]'::jsonb) from (
          select kind::text as kind, external_account, status::text as status, last_sync_at,
                 status = 'active' as connected
            from app.integrations where user_id = $1 and kind::text <> 'whatsapp'
          union all
          -- WhatsApp is not an OAuth connection but a number the user opted in
          -- with (POST /delivery/whatsapp): connected while delivery is on, a
          -- number is held and the consent stands — what every screen shows.
          select 'whatsapp', null, 'active', null, true
            from app.user_preferences p
           where p.user_id = $1 and p.deliver_whatsapp and p.phone_e164_enc is not null
             and exists (select 1 from app.consents c
                          where c.user_id = $1 and c.channel = 'whatsapp' and c.granted and c.revoked_at is null)
        ) x) as integrations`,
    [userId],
  );
  if (!row.user) throw problem.notFound("user");
  const phone = await withService((service) => service.maybe<{ phone: string; verified: boolean }>(
    `select a.phone, a.phone_confirmed_at is not null as verified
       from auth.users a join app.users u on u.auth_user_id = a.id
      where u.id = $1 and u.deleted_at is null`, [userId]));
  row.user.phone_verified = phone?.verified === true && !!phone.phone;
  row.user.identity_verified = row.user.email_verified === true || row.user.phone_verified === true;
  row.user.login_phone = phone?.verified ? phone.phone : null;
  if (typeof row.user.email === "string" && isPhoneAccountEmail(row.user.email)) row.user.email = "";

  // NFR-032: the stored object key never leaves the server. The wire carries a
  // short-lived signed URL — under avatar_path too, the field the client store
  // already maps onto the avatar, so no reader has to change.
  const path = row.user.avatar_path;
  let avatarUrl: string | null = null;
  if (typeof path === "string" && path) {
    avatarUrl = /^https?:\/\//.test(path) ? path : await signRead(BUCKETS.avatars, path, 3600).catch(() => null);
  }
  row.user.avatar_path = avatarUrl;
  row.user.avatar_url = avatarUrl;
  return row;
}

export const GET_me = route(async ({ principal }) => {
  const me = await withUser(principal.userId, (db) => readMe(db, principal.userId));
  await syncAccountCookies(me.user, principal.authUserId);
  const marker = (await cookies()).get("wiss_registration")?.value;
  return {
    ...me,
    registration_event: confirmedRegistrationEvent(principal.userId, marker),
    trial_event: await unreportedTrialEvent(principal.workspaceId),
  };
});

/**
 * [growth] The workspace's webhook-recorded trial that may be reported to
 * Meta now, by its funnel row id (also the pixel's event id, so Meta
 * deduplicates too). isReportableTrial decides: never a backfilled, ended,
 * cancelled, test-mode or old trial. Undefined until the migration runs.
 */
export async function unreportedTrialEvent(workspaceId: string, now = Date.now()): Promise<string | null | undefined> {
  try {
    // Tenant predicate: the caller's own workspace.
    const row = await withService((db) =>
      db.maybe<{
        id: string;
        occurred_at: Date;
        livemode: boolean;
        meta_reported_at: Date | null;
        backfilled: boolean;
        status: string | null;
        trial_end: Date | null;
      }>(
        `select f.id, f.occurred_at, f.livemode, f.meta_reported_at,
                coalesce((f.meta->>'backfilled')::boolean, false) as backfilled,
                s.status, s.trial_end
           from app.funnel_events f
           left join app.subscriptions s on s.workspace_id = f.workspace_id
          where f.event = 'trial_activated' and f.workspace_id = $1`,
        [workspaceId],
      ),
    );
    if (!row) return null;
    const ok = isReportableTrial(
      {
        occurredAt: new Date(row.occurred_at),
        livemode: row.livemode,
        reported: row.meta_reported_at != null,
        backfilled: row.backfilled,
        subscriptionStatus: row.status,
        trialEnd: row.trial_end ? new Date(row.trial_end) : null,
      },
      now,
    );
    return ok ? row.id : null;
  } catch {
    // Undefined (omitted from /me): the browser then reports nothing.
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// Onboarding. FR-ONB-001–014
// ---------------------------------------------------------------------------

/**
 * What a role answer seeds in the assistant (FR-ONB-007): a meeting type and a
 * suggestion style, plus a context and an objective written as labelled
 * drafts. The drafts are third-person descriptions of the role, never
 * first-person claims, and are excluded from prompts until the person confirms
 * them in the assistant screen (FR-RTA-014, C5).
 */
const ROLE_SEEDS: Record<
  string,
  { type: string; style: string; he: { context: string; objective: string }; en: { context: string; objective: string } }
> = {
  sales: {
    type: "sales",
    style: "assertive",
    he: {
      context: "טיוטה לפי התפקיד (מכירות): שיחות עם לקוחות פוטנציאליים — הצגת ערך, מענה להתנגדויות וסגירת צעד הבא.",
      objective: "טיוטה: לסיים כל שיחה עם צעד הבא מוסכם ותאריך.",
    },
    en: {
      context: "Draft from your role (sales): conversations with prospects — showing value, handling objections, agreeing next steps.",
      objective: "Draft: end each call with an agreed next step and a date.",
    },
  },
  product: {
    type: "team",
    style: "professional",
    he: {
      context: "טיוטה לפי התפקיד (מוצר / עיצוב): פגישות על דרישות, סדרי עדיפויות ומשוב משתמשים.",
      objective: "טיוטה: לצאת מכל פגישה עם החלטות ובעלי משימות ברורים.",
    },
    en: {
      context: "Draft from your role (product / design): meetings about requirements, priorities and user feedback.",
      objective: "Draft: leave each meeting with clear decisions and owners.",
    },
  },
  engineering: {
    type: "team",
    style: "professional",
    he: {
      context: "טיוטה לפי התפקיד (הנדסה): דיוני תכנון, סטטוס וסקירות טכניות.",
      objective: "טיוטה: לתעד החלטות טכניות וחסמים.",
    },
    en: {
      context: "Draft from your role (engineering): planning, status and technical review meetings.",
      objective: "Draft: capture technical decisions and blockers.",
    },
  },
  marketing: {
    type: "general",
    style: "warm",
    he: {
      context: "טיוטה לפי התפקיד (שיווק): פגישות קמפיינים, שותפים ותוכן.",
      objective: "טיוטה: לסכם מסרים, לוחות זמנים ואחריות.",
    },
    en: {
      context: "Draft from your role (marketing): campaign, partner and content meetings.",
      objective: "Draft: pin down messages, timelines and owners.",
    },
  },
  hr: {
    type: "interviewer",
    style: "empathetic",
    he: {
      context: "טיוטה לפי התפקיד (משאבי אנוש): ראיונות ושיחות עם עובדים.",
      objective: "טיוטה: לשאול שאלות עקביות ולתעד הערכה הוגנת.",
    },
    en: {
      context: "Draft from your role (HR): interviews and conversations with employees.",
      objective: "Draft: ask consistent questions and record a fair assessment.",
    },
  },
  success: {
    type: "support",
    style: "empathetic",
    he: {
      context: "טיוטה לפי התפקיד (שירות לקוחות): שיחות הטמעה, תמיכה ושימור.",
      objective: "טיוטה: לזהות סיכוני נטישה ולסגור כל פנייה פתוחה.",
    },
    en: {
      context: "Draft from your role (customer success): onboarding, support and retention calls.",
      objective: "Draft: spot churn risks and close every open request.",
    },
  },
  finance: {
    type: "negotiation",
    style: "professional",
    he: {
      context: "טיוטה לפי התפקיד (כספים): פגישות תקציב, ספקים ותנאים.",
      objective: "טיוטה: לתעד מספרים, תנאים והתחייבויות.",
    },
    en: {
      context: "Draft from your role (finance): budget, vendor and terms meetings.",
      objective: "Draft: record figures, terms and commitments.",
    },
  },
  management: {
    type: "team",
    style: "assertive",
    he: {
      context: "טיוטה לפי התפקיד (ניהול): ישיבות צוות, אחד על אחד ותכנון.",
      objective: "טיוטה: לוודא שלכל החלטה יש בעלים ומועד.",
    },
    en: {
      context: "Draft from your role (management): team meetings, one-to-ones and planning.",
      objective: "Draft: make sure every decision has an owner and a date.",
    },
  },
  student: {
    type: "general",
    style: "warm",
    he: {
      context: "טיוטה לפי התפקיד (סטודנט/ית): הרצאות, קבוצות לימוד ופגישות פרויקט.",
      objective: "טיוטה: לסכם נקודות מפתח ומטלות.",
    },
    en: {
      context: "Draft from your role (student): lectures, study groups and project meetings.",
      objective: "Draft: summarise key points and assignments.",
    },
  },
  freelancer: {
    type: "negotiation",
    style: "warm",
    he: {
      context: "טיוטה לפי התפקיד (פרילנס): שיחות עם לקוחות על היקף, מחיר ולוחות זמנים.",
      objective: "טיוטה: לסכם היקף עבודה ותנאים בכתב.",
    },
    en: {
      context: "Draft from your role (freelancer): client calls about scope, price and timelines.",
      objective: "Draft: agree scope and terms in writing.",
    },
  },
  other: {
    type: "general",
    style: "professional",
    he: { context: "", objective: "" },
    en: { context: "", objective: "" },
  },
};

const ANSWER_LIMITS: Record<string, number | "bool"> = {
  display_name: 120,
  role_key: 40,
  role_other: 120,
  join_mode: 10,
  recipients: 30,
  deliver_email: "bool",
  deliver_whatsapp: "bool",
  whatsapp_saved: "bool",
  company_name: 200,
  company_description: 2000,
  attribution: 120,
  attribution_other: 120,
  // A visitor's choices that need an account to act on: the calendar to
  // connect and the flag saying the answers came from before sign-up.
  connect_intent: 40,
  from_guest: "bool",
};

/** Keeps only known keys, within limits. A phone number is never parked here. */
export function sanitiseAnswers(raw: unknown): Record<string, string | boolean> {
  const out: Record<string, string | boolean> = {};
  if (!raw || typeof raw !== "object") return out;
  for (const [key, limit] of Object.entries(ANSWER_LIMITS)) {
    const value = (raw as Record<string, unknown>)[key];
    if (limit === "bool") {
      if (typeof value === "boolean") out[key] = value;
    } else if (typeof value === "string") {
      out[key] = value.slice(0, limit);
    }
  }
  return out;
}

/**
 * PUT /onboarding/progress {step, answers} — FR-ONB-008.
 *
 * Saved on every step, so leaving for an OAuth consent screen, a reload or a
 * different device resumes at the same step with the same answers. Ignored
 * once onboarding is done.
 */
export const PUT_onboardingProgress = route(async ({ principal, request }) => {
  const body = await readJson(request);
  const step = field.int(body, "step", { min: 1, max: 12 });
  const answers = sanitiseAnswers(body.answers);
  await withUser(principal.userId, (db) =>
    db.query(
      "update app.users set onboarding_state = $2 where id = $1 and onboarding_done_at is null",
      [principal.userId, JSON.stringify({ step, answers, saved_at: new Date().toISOString() })],
    ),
  );
  return { ok: true, step };
});

/**
 * An account a visitor's answers may be put on: still onboarding, and with no
 * progress of its own. Signing in to an existing account from the sign-up
 * step must never overwrite what that account already answered.
 */
const NO_ONBOARDING_PROGRESS = `onboarding_done_at is null
  and (onboarding_state is null or onboarding_state = '{}'::jsonb or onboarding_state->>'step' is null)`;

/**
 * POST /onboarding/adopt {step, answers} — a visitor's draft, put on the
 * account they just signed up (or in) to. Only an account with no onboarding
 * progress takes it (NO_ONBOARDING_PROGRESS); `adopted: false` otherwise, and
 * the account keeps its own answers. The client keeps its draft until this
 * request has succeeded.
 */
export const POST_onboardingAdopt = route(async ({ principal, request }) => {
  const body = await readJson(request);
  const step = field.int(body, "step", { min: 1, max: 12 });
  const adopted = await adoptOnboardingAnswers(principal.userId, step, body.answers);
  // [growth] The visitor's first-touch labels go on the signup row of the
  // account that took their draft — never onto an existing account's.
  if (adopted && typeof body.attr === "string" && body.attr.length <= 2048) {
    await attachSignupAttribution(principal.userId, parseEncodedAttribution(body.attr));
  }
  return { adopted, step };
});

/**
 * The one write that puts pre-sign-up answers on an account — for the
 * draft adoption above and the email sign-up's carried answers below alike.
 * Sanitised (never a phone), and only onto an account with no progress of
 * its own. True when the account took them.
 */
export async function adoptOnboardingAnswers(userId: string, step: number, raw: unknown): Promise<boolean> {
  const answers = sanitiseAnswers(raw);
  if (!Object.keys(answers).length) return false;
  const res = await withUser(userId, (db) =>
    db.query(
      `update app.users set onboarding_state = $2 where id = $1 and ${NO_ONBOARDING_PROGRESS}`,
      [userId, JSON.stringify({ step, answers, saved_at: new Date().toISOString() })],
    ),
  );
  return res.rowCount > 0;
}

/** Where POST_register parks a visitor's answers on the provider's user metadata. */
export const SIGNUP_ANSWERS_KEY = "wiss_onboarding";

/**
 * Puts a visitor's pre-sign-up answers on the new account and moves it to
 * the paywall step. Only an account with no onboarding progress of its own
 * (NO_ONBOARDING_PROGRESS) — an existing account keeps what it has. Best-effort —
 * a failure here costs the visitor their answers, never their sign-in.
 */
export async function seedOnboardingFromSignup(userId: string, raw: unknown): Promise<boolean> {
  try {
    return await adoptOnboardingAnswers(userId, ONBOARDING_TRIAL_STEP, raw);
  } catch (err) {
    console.warn("[auth] could not seed onboarding answers from sign-up:", err instanceof Error ? err.message : err);
    return false;
  }
}

/**
 * Onboarding completion. FR-ONB-001: recorded server-side, with every answer,
 * in one write.
 *
 * [FR-ONB-005] The recipients default is written here explicitly rather than
 * inherited: the benchmark defaults to every participant, which mails a
 * customer-facing document to prospects on the user's first meeting.
 *
 * [FR-ONB-007, C5] The role seeds the assistant's meeting type and style, and
 * its context and objective as labelled drafts — only where the person has not
 * already set them.
 */
export const POST_onboarding = route(async ({ principal, request }) => {
  const body = await readJson(request);
  await withUser(principal.userId, (db) => requireTrialActivation(db, principal.workspaceId));
  const roleKey = typeof body.role_key === "string" && body.role_key in ROLE_SEEDS ? body.role_key : null;
  const companyName = field.optionalString(body, "company_name", { max: 200 }) || null;
  const companyDescription =
    field.optionalString(body, "company_description", { max: 2000 }) ||
    // The pre-0033 client sent this name.
    field.optionalString(body, "company_does", { max: 2000 }) ||
    null;

  const me = await withUser(principal.userId, async (db) => {
    const current = await db.one<{ ui_locale: string }>("select ui_locale from app.users where id = $1", [
      principal.userId,
    ]);
    const locale = isLocale(body.ui_locale) ? body.ui_locale : isLocale(current.ui_locale) ? current.ui_locale : "he";

    await db.query(
      `update app.users
          set display_name = coalesce($2, display_name),
              role_tag = coalesce($3, role_tag),
              ui_locale = $4,
              attribution = coalesce($5, attribution),
              company_name = coalesce($6, company_name),
              company_description = coalesce($7, company_description),
              onboarding_done_at = coalesce(onboarding_done_at, now()),
              onboarding_state = '{}'::jsonb
        where id = $1`,
      [
        principal.userId,
        field.optionalString(body, "display_name", { max: 120 }) || null,
        field.optionalString(body, "role_tag", { max: 120 }) || null,
        locale,
        // FR-ONB-010: optional, skippable, stored once.
        field.optionalString(body, "attribution", { max: 120 }) || null,
        companyName,
        companyDescription,
      ],
    );

    const recipients = field.enum(
      body,
      "recipients",
      ["owner_only", "owner_and_organiser", "all_participants"] as const,
      "owner_only",
    );
    await db.query(
      `update app.user_preferences
          set language = coalesce($2, language),
              recipients = $3,
              join_mode = coalesce($4, join_mode),
              updated_at = now()
        where user_id = $1`,
      [
        principal.userId,
        body.language === "en" || body.language === "he" ? body.language : null,
        recipients,
        body.join_mode === "all" || body.join_mode === "none" ? body.join_mode : null,
      ],
    );

    // A calendar may have synced while onboarding was still open. Apply the
    // final preference to those events too; a delta sync may omit them.
    if (body.join_mode === "all" || body.join_mode === "none") {
      await refreshCalendarJoinIntent(db, principal.userId, body.join_mode === "all");
    }

    if (roleKey || companyDescription) {
      const seed = ROLE_SEEDS[roleKey ?? "other"];
      const text = seed[locale === "en" ? "en" : "he"];
      const context = companyDescription ?? (text.context || null);
      const objective = text.objective || null;
      // In an UPDATE every expression reads the old row, so each draft flag is
      // set exactly when its field is being seeded.
      await db.query(
        `update app.assistant_profiles
            set meeting_type = case when $2::text is not null and coalesce(meeting_type, 'general') = 'general'
                                    then $2::text else meeting_type end,
                style = case when $3::text is not null and coalesce(style, 'professional') = 'professional'
                             then $3::text else style end,
                business_context = case when $4::text is not null and coalesce(business_context, '') = ''
                                        then $4::text else business_context end,
                context_is_draft = case when $4::text is not null and coalesce(business_context, '') = ''
                                        then true else context_is_draft end,
                objective = case when $5::text is not null and coalesce(objective, '') = ''
                                 then $5::text else objective end,
                objective_is_draft = case when $5::text is not null and coalesce(objective, '') = ''
                                          then true else objective_is_draft end,
                updated_at = now()
          where user_id = $1`,
        [principal.userId, roleKey ? seed.type : null, roleKey ? seed.style : null, context, objective],
      );
    }
    return readMe(db, principal.userId);
  });

  await audit({
    actorUserId: principal.userId,
    workspaceId: principal.workspaceId,
    action: "settings.changed",
    metadata: { surface: "onboarding", role: roleKey },
  });
  await syncAccountCookies(me.user, principal.authUserId);
  return me;
});

/**
 * GET /onboarding/plan-choice — whether to offer Free or the trial now.
 * FR-ONB-012: after the first ready summary, not before the first transcript.
 * Offered to the workspace's admin, once, while it is on the starter plan.
 */
export const GET_planChoice = route(async ({ principal }) =>
  withUser(principal.userId, async (db) => {
    const row = await db.maybe<{
      plan_choice: string | null;
      plan_choice_at: string | null;
      plan_code: string;
      first_ready: string | null;
    }>(
      `select u.plan_choice, u.plan_choice_at, w.plan_code,
              (select s.id from app.sessions s
                where s.owner_user_id = u.id and s.workspace_id = w.id
                  and s.status = 'ready' and s.deleted_at is null
                order by s.created_at limit 1) as first_ready
         from app.users u, app.workspaces w
        where u.id = $1 and w.id = $2`,
      [principal.userId, principal.workspaceId],
    );
    if (!row) throw problem.notFound("user");
    const eligible =
      principal.role === "admin" &&
      row.plan_choice === null &&
      (row.plan_code === "trial" || row.plan_code === "free") &&
      row.first_ready !== null;
    return {
      eligible,
      choice: row.plan_choice,
      chosen_at: row.plan_choice_at,
      plan_code: row.plan_code,
      first_ready_session_id: row.first_ready,
    };
  }),
);

/**
 * POST /onboarding/plan-choice {choice: free|trial} — recorded once.
 * The trial then goes through checkout (billing), where the terms and the card
 * are asked for; Free asks for nothing (FR-ONB-013).
 */
export const POST_planChoice = route(async ({ principal, request }) => {
  const body = await readJson(request);
  const choice = field.enum(body, "choice", ["free", "trial"] as const);
  if (choice === "free") await withUser(principal.userId, (db) => requireTrialActivation(db, principal.workspaceId));
  const row = await withUser(principal.userId, (db) =>
    db.one<{ plan_choice: string; plan_choice_at: string }>(
      `update app.users
          set plan_choice = coalesce(plan_choice, $2),
              plan_choice_at = coalesce(plan_choice_at, now())
        where id = $1
        returning plan_choice, plan_choice_at`,
      [principal.userId, choice],
    ),
  );
  await audit({
    actorUserId: principal.userId,
    workspaceId: principal.workspaceId,
    action: "settings.changed",
    metadata: { surface: "plan_choice", choice: row.plan_choice },
  });
  return {
    choice: row.plan_choice,
    chosen_at: row.plan_choice_at,
    next: row.plan_choice === "trial" ? "/checkout?plan=pro" : null,
  };
});

export const POST_tourDone = route(async ({ principal }) =>
  withUser(principal.userId, async (db) => {
    await db.query("update app.users set tour_done_at = now() where id = $1", [principal.userId]);
    return { ok: true };
  }),
);

// ---------------------------------------------------------------------------
// Google and the callback
// ---------------------------------------------------------------------------

/**
 * Google sign-in. §15
 *
 * Supabase runs the OAuth dance now: the state parameter, the PKCE verifier,
 * the token exchange and the identity record are all its problem.
 *
 * `?reauth=1` asks Google to show its account chooser, so re-authenticating a
 * Google-only account for a sensitive action (FR-AUTH-008) is a deliberate act.
 *
 * `skipBrowserRedirect` because this runs on the server: we want the URL to
 * redirect to, not a client-side navigation.
 */
export const GET_googleStart = publicRoute(async ({ url }) => {
  if (!authConfigured()) {
    throw problem.notConfigured("Supabase Auth (NEXT_PUBLIC_SUPABASE_URL, publishable key)");
  }
  const next = safeNext(url.searchParams.get("next"));
  const supabase = await supabaseServer();
  const { data, error } = await supabase.auth.signInWithOAuth({
    provider: "google",
    options: {
      redirectTo: `${env.appUrl}/api/v1/auth/callback?next=${encodeURIComponent(next)}`,
      skipBrowserRedirect: true,
      ...(url.searchParams.get("reauth") === "1" ? { queryParams: { prompt: "select_account" } } : {}),
    },
  });
  if (error || !data.url) throw fromSupabase(error ?? { message: "Could not start Google sign-in." });
  return NextResponse.redirect(data.url);
});

const OTP_TYPES = new Set<EmailOtpType>(["signup", "recovery", "invite", "magiclink", "email", "email_change"]);

/**
 * The return leg for every Supabase flow: OAuth, the email confirmation link
 * and the password reset link.
 *
 * Two link shapes are accepted: `?code=` (PKCE, the default template) and
 * `?token_hash=&type=` (the template supabase/README.md recommends, which also
 * works when the link is opened in a different browser from the one that asked
 * for it). `flow` names which journey this is, so each failure lands somewhere
 * that explains it instead of a generic sign-in error.
 */
export const GET_callback = publicRoute(async ({ request, url }) => {
  const flow = url.searchParams.get("flow");
  const next = safeNext(url.searchParams.get("next"));
  const code = url.searchParams.get("code");
  const tokenHash = url.searchParams.get("token_hash");
  const otpType = url.searchParams.get("type") as EmailOtpType | null;
  const to = (path: string) => NextResponse.redirect(`${env.appUrl}${path}`);

  // The provider reports its own failures here — a declined consent screen
  // arrives as ?error=access_denied, not as a missing code. The raw text is
  // logged, never shown.
  const providerError = url.searchParams.get("error_description") ?? url.searchParams.get("error");
  if (providerError) {
    console.warn("[auth] callback error from provider:", providerError.slice(0, 200));
    if (flow === "recovery") return to("/reset?error=link_invalid");
    return to(flow === "signup" ? "/login?error=link_invalid" : "/login?error=oauth_failed");
  }

  const supabase = await supabaseServer();
  let authUser: User | null = null;
  if (tokenHash && otpType && OTP_TYPES.has(otpType)) {
    const { data, error } = await supabase.auth.verifyOtp({ token_hash: tokenHash, type: otpType });
    if (error) return to(otpType === "recovery" ? "/reset?error=link_invalid" : "/login?error=link_invalid");
    authUser = data.user;
  } else if (code) {
    const { data, error } = await supabase.auth.exchangeCodeForSession(code);
    if (error) {
      // PKCE: opened in a different browser from the one that asked. Supabase
      // has already confirmed the address by now; only the session could not
      // be handed over here.
      if (flow === "signup") return to("/login?notice=email_confirmed");
      if (flow === "recovery") return to("/reset?error=other_browser");
      return to("/login?error=oauth_failed");
    }
    authUser = data.user;
  } else {
    return to(flow === "recovery" ? "/reset?error=link_invalid" : "/login?error=missing_code");
  }

  const recovering = flow === "recovery" || otpType === "recovery";
  if (recovering && authUser) await setRecoveryCookie(authUser.id);

  // Provisioning runs here, on the first authenticated request. If it fails,
  // the Supabase session is already set — so without the sign-out the
  // middleware would admit the visitor to a dashboard where every API call
  // fails. A clear error on /login is the honest outcome; the cause is logged.
  let principal;
  try {
    principal = await currentPrincipal(request);
  } catch (err) {
    console.error("[auth] callback could not provision the app user:", err);
    await supabase.auth.signOut().catch(() => {});
    const deleted = err instanceof ProblemError && err.code === "account_deleted";
    return to(deleted ? "/login?error=account_deleted" : "/login?error=account_link_failed");
  }
  if (principal) {
    // An email sign-up carries the visitor's onboarding answers on the user's
    // metadata (POST_register). Applied once, here, where the account first
    // exists — whichever tab or device opened the link — then removed from
    // the provider so they do not linger there.
    const carried = authUser?.user_metadata?.[SIGNUP_ANSWERS_KEY];
    if (carried && typeof carried === "object" && !recovering) {
      await seedOnboardingFromSignup(principal.userId, carried);
      await supabase.auth.updateUser({ data: { [SIGNUP_ANSWERS_KEY]: null } }).catch(() => {});
    }
    await audit({
      actorUserId: principal.userId,
      action: "auth.signed_in",
      ip: clientIp(request),
      metadata: { via: "callback", flow: recovering ? "recovery" : (flow ?? "oauth") },
    });
    const me = await withUser(principal.userId, (db) => readMe(db, principal.userId)).catch(() => null);
    await syncAccountCookies(me?.user ?? null, principal.authUserId);
  }
  return to(recovering ? "/reset/confirm" : next);
});

/**
 * Confines post-sign-in redirects to this origin.
 *
 * The value round-trips through an external provider, so it is attacker-
 * influenced by construction: anything not a single-slash-rooted local path is
 * discarded. `//evil.example` is rejected precisely because it is the one that
 * looks local and is not.
 */
function safeNext(raw: string | null): string {
  if (!raw || !raw.startsWith("/") || raw.startsWith("//") || raw.startsWith("/\\")) return "/dashboard";
  return raw;
}

export { problemResponse, requirePrincipal, currentPrincipal, endAllSessions };
