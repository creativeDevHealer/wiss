import "server-only";
import { phoneAccountEmail, phoneProven, isPhoneAccountEmail } from "../phoneAuth";
import { cache } from "react";
import { cookies } from "next/headers";
import { registrationMarker } from "./marketingRegistration";
import type { User } from "@supabase/supabase-js";
import { withService, withServiceTx, type Db } from "./db";
import { problem, ProblemError } from "./problem";
import { adminConfigured, supabaseServer } from "./supabase";
import { enqueue, QUEUES } from "./jobs";
import { hashToken, newToken } from "./crypto";
import { notify } from "./notify";
import { audit } from "./audit";
import { env } from "./env";
import { retireOrphanedAccount } from "./accountDeletion";
import { getLocale } from "../i18n/server";

/**
 * The request principal. §16.1, §5.2
 *
 * Identity is Supabase Auth's job as of migration 0011. It owns accounts,
 * password hashing, every OAuth provider, email confirmation and reset, and the
 * session cookies and their refresh — all of it code this project no longer
 * maintains, and all of it where the hand-rolled version had bugs.
 *
 * Authorization is unchanged and still lives here. A Supabase session is only
 * an assertion of *who is calling*; it grants nothing. This module's entire job
 * is to turn that assertion into an `app.users` id, after which every request
 * runs under `set_config('app.user_id', ...)` and the policies from 0007
 * exactly as before. No policy changed in the migration, which is the test of
 * whether the boundary was drawn in the right place.
 *
 * Two things Supabase does not decide for us, and this module does:
 *
 *   Whether an address is proven (FR-AUTH-002). Supabase's "Confirm email" is
 *   a dashboard toggle; with it off every address arrives already "confirmed".
 *   `mailboxProven` accepts only evidence that a link sent to the mailbox was
 *   followed, or an OAuth provider vouching for it — and when there is none,
 *   the application sends its own link (auth_tokens, 0033).
 *
 *   Whether a sign-in is recent enough for a sensitive action (revoking
 *   sessions, deleting the account): `requireRecentAuth`, from the token's own
 *   authentication timestamps.
 */

export interface Principal {
  userId: string;
  workspaceId: string;
  role: "admin" | "member" | "viewer";
  email: string;
  planCode: string;
  /** The token's assurance level: aal1 after a password or Google, aal2 after a code. */
  aal: "aal1" | "aal2" | null;
  /** The account has a verified second factor (0017), so aal1 is not enough. */
  mfaEnabled: boolean;
  /** auth.users.id in Supabase. Set on every principal this module resolves. */
  authUserId?: string;
}

/** Invitations expire this long after they were (last) sent. FR-TEA-003 */
export const INVITE_TTL_DAYS = 7;
/** How recent a sign-in must be for session revocation and account deletion. */
export const RECENT_AUTH_SECONDS = 10 * 60;
/** FR-AUTH-008, NFR-042: personal data is destroyed this long after the request. */
export const ACCOUNT_GRACE_DAYS = 30;

/**
 * Consumer mailbox domains. An address at one of these proves nothing about an
 * employer, so it can neither be claimed for auto-join nor trigger it.
 */
export const PUBLIC_EMAIL_DOMAINS: ReadonlySet<string> = new Set([
  "gmail.com", "googlemail.com", "outlook.com", "hotmail.com", "live.com", "msn.com",
  "yahoo.com", "ymail.com", "icloud.com", "me.com", "mac.com", "aol.com", "gmx.com",
  "gmx.net", "mail.com", "proton.me", "protonmail.com", "yandex.com", "zoho.com",
  "walla.co.il", "walla.com", "bezeqint.net", "012.net.il", "netvision.net.il",
  "zahav.net.il", "inter.net.il", "hotmail.co.il", "gmail.co.il",
]);

export function emailDomain(email: string): string | null {
  const at = email.lastIndexOf("@");
  if (at < 1) return null;
  const domain = email.slice(at + 1).trim().toLowerCase();
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(domain) ? domain : null;
}

/**
 * Seats a workspace is using: accepted members plus invitations still open.
 * FR-TEA-008 — an expired or declined invitation holds no seat. One
 * expression, used by the invite check, /me and the team tab alike.
 */
export function seatsUsedSql(workspaceRef: string): string {
  return `(select count(*)::int from app.memberships mm
            where mm.workspace_id = ${workspaceRef} and mm.revoked_at is null
              and (mm.accepted_at is not null
                   or mm.invited_at > now() - interval '${INVITE_TTL_DAYS} days'))`;
}

// ---------------------------------------------------------------------------
// Whether a mailbox is proven. FR-AUTH-002
// ---------------------------------------------------------------------------

/**
 * True when there is evidence the account holder controls the address:
 *
 *   - an OAuth identity (Google) whose provider reports the same address as
 *     verified, or
 *   - the address was confirmed at or after Supabase sent it a confirmation or
 *     recovery link — i.e. a link in that mailbox was followed.
 *
 * An auto-confirmed account (Supabase's "Confirm email" off) has a confirmed
 * timestamp and no link ever sent, and is *not* proven. That is the gap the
 * application-side gate closes.
 */
export function mailboxProven(user: User): boolean {
  const email = (user.email ?? "").trim().toLowerCase();
  if (!email || !user.email_confirmed_at) return false;

  for (const identity of user.identities ?? []) {
    if (identity.provider === "email" || identity.provider === "phone") continue;
    const data = (identity.identity_data ?? {}) as Record<string, unknown>;
    const same = typeof data.email === "string" && data.email.trim().toLowerCase() === email;
    if (same && (data.email_verified === true || data.email_verified === "true")) return true;
  }

  const confirmedAt = Date.parse(user.email_confirmed_at);
  if (!Number.isFinite(confirmedAt)) return false;
  const sent = [user.confirmation_sent_at, user.recovery_sent_at]
    .filter((v): v is string => typeof v === "string")
    .map((v) => Date.parse(v))
    .filter((t) => Number.isFinite(t));
  // A few seconds of slack: Supabase stamps both inside one request.
  return sent.some((t) => confirmedAt >= t - 5_000);
}

// ---------------------------------------------------------------------------
// Mapping a Supabase account onto an app user
// ---------------------------------------------------------------------------

/** The rows every new account gets. Shared by both provisioning paths. */
async function provisionRows(
  db: Db,
  input: { email: string; displayName: string; authUserId: string | null; verified: boolean },
): Promise<{ userId: string; workspaceId: string }> {
  // The language the visitor was using when they signed up, not always Hebrew:
  // GET /me mirrors ui_locale back into the cookie, so a hard-coded 'he' here
  // switched an English sign-up to Hebrew at the first onboarding step.
  const locale = await getLocale();
  const user = await db.one<{ id: string }>(
    `insert into app.users (email, display_name, ui_locale, auth_user_id, email_verified_at, theme)
     values ($1, $2, $5, $3, case when $4 then now() else null end, 'light')
     returning id`,
    [input.email, input.displayName, input.authUserId, input.verified, locale],
  );
  // The trial ("התנסות") is the entry plan (billing's 0043); the card-gated
  // trial of Pro is chosen separately — FR-ONB-012.
  const workspace = await db.one<{ id: string }>(
    `insert into app.workspaces (name, owner_user_id, plan_code, seat_limit)
     values ($1, $2, 'trial', (select seats_included from app.plans where code = 'trial'))
     returning id`,
    [`${input.displayName}'s workspace`, user.id],
  );
  await db.query(
    `insert into app.memberships (workspace_id, user_id, role, accepted_at, invited_email)
     values ($1, $2, 'admin', now(), $3)`,
    [workspace.id, user.id, input.email],
  );
  await db.query("insert into app.user_preferences (user_id, deliver_email) values ($1, $2)", [user.id, !isPhoneAccountEmail(input.email)]);
  await db.query("insert into app.assistant_profiles (user_id) values ($1)", [user.id]);
  // No opening ledger grant: the period grant is computed lazily on the first
  // quota read or hold (billing's 0037, app.ensure_period_grant), so writing
  // one here would only be a second source for the same number. §14.1
  return { userId: user.id, workspaceId: workspace.id };
}

/**
 * Creates the app-side rows for an account: the user, their personal
 * workspace, the membership that ties them together, preferences, the
 * assistant profile and the opening quota grant.
 *
 * §4.2: a personal account *is* a workspace with one membership. There is no
 * "individual user" code path, which removes the class of authorization bug
 * where the solo case skips a check the team case performs.
 */
export async function registerUser(input: {
  email: string;
  displayName?: string;
  authUserId?: string;
  emailVerified?: boolean;
}): Promise<{ userId: string; workspaceId: string }> {
  const email = input.email.trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    throw problem.validation("email is not a valid address.", { field: "email" });
  }

  return withServiceTx(async (db) => {
    // Service pool: provisioning necessarily runs before an app identity
    // exists, so there is nothing for RLS to scope to. §5.3
    const existing = await db.maybe<{ id: string }>("select id from app.users where email = $1", [email]);
    if (existing) {
      throw problem.conflict("An account with that address already exists.", { field: "email" });
    }
    return provisionRows(db, {
      email,
      displayName: input.displayName?.trim() || email.split("@")[0],
      authUserId: input.authUserId ?? null,
      verified: input.emailVerified ?? false,
    });
  });
}

/**
 * Shares and invitations addressed to an email before its owner had an
 * account. FR-MTG-003, FR-TEA-003.
 *
 * RLS admits a recipient by grantee_user_id, which could only be set if the
 * address already had an account when the meeting was shared — so a colleague
 * who signed up afterwards was never let in. Called only for a *proven*
 * address: a share is addressed to a mailbox, and only its owner may collect it.
 */
async function linkPendingShares(db: Db, userId: string, email: string): Promise<void> {
  await db.query(
    `update app.session_shares set grantee_user_id = $1
      where grantee_email = $2 and grantee_user_id is null and revoked_at is null`,
    [userId, email],
  );
  // Invitations to this address bind to the account; accepting stays a
  // deliberate act from the dashboard. Skipped where they already hold a row
  // in that workspace — a member, or someone who was removed or left.
  await db.query(
    `update app.memberships m set user_id = $1
      where m.invited_email = $2 and m.user_id is null
        and m.revoked_at is null and m.accepted_at is null
        and not exists (select 1 from app.memberships x
                         where x.workspace_id = m.workspace_id and x.user_id = $1)`,
    [userId, email],
  );
}

interface AutoJoined {
  workspaceId: string;
  name: string;
}

interface SeatsFull {
  workspaceId: string;
  admins: string[];
}

/**
 * Domain auto-join. FR-TEA-004
 *
 * Opt-in by an admin (PATCH /workspace, which only accepts the admin's own
 * proven company domain on a plan with the `workspace` feature), disclosed to
 * the person at sign-up (/register asks GET /public/autojoin) and again in the
 * notification this produces. Runs only for a proven address — the same rule
 * as invitations, for the same reason.
 *
 * Someone who already holds a row in that workspace — a member, an invitee,
 * someone removed or who left — is not re-added by a sign-in.
 */
async function applyDomainAutojoin(
  db: Db,
  userId: string,
  email: string,
): Promise<{ joined: AutoJoined | null; full: SeatsFull | null }> {
  const domain = emailDomain(email);
  if (!domain || PUBLIC_EMAIL_DOMAINS.has(domain)) return { joined: null, full: null };

  const ws = await db.maybe<{ id: string; name: string; seat_limit: number; used: number }>(
    `select w.id, w.name, w.seat_limit, ${seatsUsedSql("w.id")} as used
       from app.workspaces w
       join app.plans p on p.code = w.plan_code
      where lower(w.domain_autojoin) = $1 and w.deleted_at is null
        and coalesce((p.features->>'workspace')::boolean, false)`,
    [domain],
  );
  if (!ws) return { joined: null, full: null };

  const existing = await db.maybe<{ id: string }>(
    `select id from app.memberships
      where workspace_id = $1 and (user_id = $2 or (user_id is null and invited_email = $3))`,
    [ws.id, userId, email],
  );
  if (existing) return { joined: null, full: null };

  if (ws.used >= ws.seat_limit) {
    // FR-TEA-008: the seat limit holds here too. The admins hear about it.
    const admins = await db.query<{ user_id: string }>(
      `select user_id from app.memberships
        where workspace_id = $1 and role = 'admin' and accepted_at is not null
          and revoked_at is null and user_id is not null`,
      [ws.id],
    );
    return { joined: null, full: { workspaceId: ws.id, admins: admins.rows.map((r) => r.user_id) } };
  }

  await db.query(
    `insert into app.memberships (workspace_id, user_id, role, invited_email, accepted_at)
     values ($1, $2, 'member', $3, now())`,
    [ws.id, userId, email],
  );
  // They registered with the company address to work with the company: act
  // there from the first request. Their own workspace stays one switch away.
  await db.query(
    `insert into app.user_preferences (user_id, active_workspace_id) values ($1, $2)
     on conflict (user_id) do update
       set active_workspace_id = excluded.active_workspace_id, updated_at = now()`,
    [userId, ws.id],
  );
  return { joined: { workspaceId: ws.id, name: ws.name }, full: null };
}

/** The in-app half of auto-join, run after the transaction has committed. */
async function announceAutojoin(
  userId: string,
  email: string,
  result: { joined: AutoJoined | null; full: SeatsFull | null },
): Promise<void> {
  if (result.joined) {
    await notify(userId, {
      kind: "shared",
      title: "workspace.autojoined",
      body: result.joined.name,
      workspaceId: result.joined.workspaceId,
    });
    await audit({
      actorUserId: userId,
      workspaceId: result.joined.workspaceId,
      action: "member.joined",
      metadata: { via: "domain_autojoin" },
    });
  }
  if (result.full) {
    for (const admin of result.full.admins) {
      await notify(admin, {
        kind: "shared",
        title: "workspace.autojoin_seats_full",
        body: email,
        workspaceId: result.full.workspaceId,
      });
    }
  }
}

/**
 * Issues an application verification link. FR-AUTH-002
 *
 * Throttled to one per minute per account, so a resend button cannot be used
 * to flood a mailbox. The link is 24 hours, single use; the email is sent by
 * deliver.email (kind verify_email → /verify?token=…).
 */
async function issueVerification(db: Db, userId: string): Promise<boolean> {
  const recent = await db.maybe(
    `select 1 from app.auth_tokens
      where user_id = $1 and purpose = 'verify_email' and consumed_at is null
        and created_at > now() - interval '60 seconds'`,
    [userId],
  );
  if (recent) return false;
  const { token, hash } = newToken();
  await db.query(
    `insert into app.auth_tokens (user_id, purpose, token_hash, expires_at)
     values ($1, 'verify_email', $2, now() + interval '24 hours')`,
    [userId, hash],
  );
  await enqueue(db, QUEUES.deliverEmail, { kind: "verify_email", user_id: userId, token }, {
    key: `verify_email|${hash}`,
  });
  return true;
}

/** Sends (or re-sends) the application verification link. */
export async function sendVerificationEmail(userId: string): Promise<boolean> {
  // Service pool: auth_tokens is revoked from the API role. Scoped to the
  // caller's own user id.
  return withServiceTx((db) => issueVerification(db, userId));
}

/** Consumes a verification link. Returns the account it proves, or null. */
export async function consumeVerificationToken(token: string): Promise<string | null> {
  if (!/^[A-Za-z0-9_-]{20,100}$/.test(token)) return null;
  const row = await withService((db) =>
    // Tenant predicate: the token's own hash; the row names its account.
    db.maybe<{ user_id: string }>(
      `update app.auth_tokens set consumed_at = now()
        where token_hash = $1 and purpose = 'verify_email'
          and consumed_at is null and expires_at > now()
        returning user_id`,
      [hashToken(token)],
    ),
  );
  return row?.user_id ?? null;
}

/**
 * Records a proven address, and does what a proven address unlocks: pending
 * shares and invitations bind, and domain auto-join applies. Idempotent.
 * Returns true when this call made the transition.
 */
export async function markEmailVerified(userId: string, via: string): Promise<boolean> {
  const outcome = await withServiceTx(async (db) => {
    // Tenant predicate: the one account being verified, by id.
    const row = await db.maybe<{ email: string; was: string | null }>(
      `select email, email_verified_at as was from app.users
        where id = $1 and deleted_at is null for update`,
      [userId],
    );
    if (!row || row.was) return null;
    await db.query("update app.users set email_verified_at = now() where id = $1", [userId]);
    // Older links are moot now.
    await db.query(
      `update app.auth_tokens set consumed_at = now()
        where user_id = $1 and purpose = 'verify_email' and consumed_at is null`,
      [userId],
    );
    await linkPendingShares(db, userId, row.email);
    const autojoin = await applyDomainAutojoin(db, userId, row.email);
    return { email: row.email, autojoin };
  });
  if (!outcome) return false;
  await audit({ actorUserId: userId, action: "auth.email_verified", metadata: { via } });
  await announceAutojoin(userId, outcome.email, outcome.autojoin);
  return true;
}

/**
 * The app.users id for a Supabase account, provisioning it on first sight.
 *
 * In order:
 *
 *  1. Already linked — the ordinary path, one indexed lookup.
 *  2. Deleted and inside its grace window — refused with account_deleted. The
 *     address stays reserved until the purge, so it cannot be re-registered
 *     into a collision with the row being destroyed.
 *  3. A pre-0011 row with the same address and no link yet. Adopted, but *only*
 *     when the mailbox is proven (see mailboxProven). This is the same
 *     email-match branch that was an account-takeover vector in the hand-rolled
 *     Google flow; the difference is that the check is actually performed.
 *  4. A row linked to a Supabase account that no longer exists — reattached,
 *     under the same guard. A row linked to a *live* account is a genuine
 *     conflict and returns 409.
 *  5. Genuinely new — provisioned in full. A proven address collects its
 *     pending shares and invitations and applies domain auto-join; an unproven
 *     one is sent the application's verification link.
 *
 * The advisory lock serialises concurrent first requests for one account, which
 * two parallel page loads after a sign-in will otherwise both attempt.
 */
async function appUserIdFor(authUser: User): Promise<string> {
  const phoneVerified = phoneProven(authUser);
  const email = (authUser.email ?? "").trim().toLowerCase() || (phoneVerified ? phoneAccountEmail(authUser.id) : "");
  const proven = mailboxProven(authUser);

  const linked = await withService((db) =>
    // Service pool: this resolves *who the caller is*, the input RLS needs. §5.3
    db.maybe<{ id: string }>(
      "select id from app.users where auth_user_id = $1 and deleted_at is null",
      [authUser.id],
    ),
  );
  if (linked) return linked.id;

  if (!email) {
    throw problem.forbidden("The signed-in account has no email address.");
  }

  // Set when this sign-up retired an account whose login was deleted, so the
  // deletion is audited once the transaction has committed.
  let retiredOrphan: string | null = null;

  const result = await withServiceTx(async (db) => {
    // Service pool: provisioning runs before an app identity exists. Every
    // statement is keyed by this Supabase account's id or address.
    await db.query("select pg_advisory_xact_lock(hashtext($1))", [`provision:${authUser.id}`]);

    // Re-check inside the lock: the request that lost the race has already
    // done the work.
    const again = await db.maybe<{ id: string }>(
      "select id from app.users where auth_user_id = $1 and deleted_at is null",
      [authUser.id],
    );
    if (again) return { userId: again.id, autojoin: null };

    const deleted = await db.maybe<{ purge_after: string | null }>(
      `select purge_after from app.users
        where deleted_at is not null and (auth_user_id = $1 or email = $2)
        order by (auth_user_id = $1) desc limit 1`,
      [authUser.id, email],
    );
    if (deleted) {
      throw new ProblemError("account_deleted", "This account is scheduled for deletion.", {
        purge_after: deleted.purge_after,
      });
    }

    const meta = authUser.user_metadata ?? {};
    const providerName =
      (typeof meta.full_name === "string" && meta.full_name.trim()) ||
      (typeof meta.name === "string" && meta.name.trim()) ||
      null;

    if (proven) {
      // Fresh start. An account whose Supabase login was deleted outside the
      // application (the dashboard) is treated as deleted: its data goes to the
      // purge now and its address is released, so this sign-up provisions a
      // new account with its own onboarding instead of inheriting the old one.
      // Reading auth.users needs the service pool's owner role, which this
      // transaction already runs under.
      const orphan = await db.maybe<{ id: string }>(
        `select id from app.users
          where email = $1 and deleted_at is null and auth_user_id is not null
            and not exists (select 1 from auth.users a where a.id = app.users.auth_user_id)`,
        [email],
      );
      if (orphan) {
        await retireOrphanedAccount(db, orphan.id);
        retiredOrphan = orphan.id;
      }

      // Adoption is for accounts from before Supabase Auth (0011), which never
      // had a login to lose. It keeps a name the user chose, and only that.
      // Before onboarding is completed the stored name was never confirmed by
      // anyone: it is the email-local-part default the pre-0011 sign-up wrote.
      // So until then the provider's name wins; afterwards it never overwrites.
      const adopted = await db.maybe<{ id: string }>(
        `update app.users
            set auth_user_id = $1,
                email_verified_at = coalesce(email_verified_at, now()),
                display_name = case
                  when onboarding_done_at is null and $3::text is not null then $3::text
                  else display_name
                end
          where email = $2 and deleted_at is null and auth_user_id is null
          returning id`,
        [authUser.id, email, providerName],
      );
      if (adopted) {
        await linkPendingShares(db, adopted.id, email);
        return { userId: adopted.id, autojoin: await applyDomainAutojoin(db, adopted.id, email) };
      }
    }

    // Anything still holding this address is linked to a live Supabase account
    // (or the address is unproven, so adoption was refused). Inserting would
    // only trip users_email_key and surface as a raw 500.
    const taken = await db.maybe<{ id: string }>(
      "select id from app.users where email = $1 and deleted_at is null",
      [email],
    );
    if (taken) {
      throw problem.conflict(
        proven
          ? "This email address is already linked to a different sign-in."
          : "Confirm this email address before signing in with it.",
        { field: "email" },
      );
    }

    const created = await provisionRows(db, {
      email,
      displayName: providerName ?? (phoneVerified ? "משתמש Wiss" : email.split("@")[0]),
      authUserId: authUser.id,
      verified: proven,
    });
    if (proven) {
      await linkPendingShares(db, created.userId, email);
      return { userId: created.userId, autojoin: await applyDomainAutojoin(db, created.userId, email), newlyCreated: true };
    }
    // Not proven: the application's own link, in the same transaction as the
    // account, so an account never exists without a way to verify it.
    if (!phoneVerified) await issueVerification(db, created.userId);
    return { userId: created.userId, autojoin: null, newlyCreated: true };
  });

  if ("newlyCreated" in result && result.newlyCreated) {
    try {
      const jar = await cookies();
      jar.set("wiss_registration", registrationMarker(result.userId), { path: "/", secure: env.isProduction, httpOnly: true, sameSite: "lax", maxAge: 86400 });
    } catch { /* Server component reads cannot set cookies; auth routes normally provision first. */ }
  }

  if (retiredOrphan) {
    await audit({
      actorUserId: result.userId,
      action: "account.deleted",
      targetType: "user",
      targetId: retiredOrphan,
      metadata: { reason: "login_deleted_outside_app" },
    });
  }
  if (result.autojoin) await announceAutojoin(result.userId, email, result.autojoin);
  return result.userId;
}

// ---------------------------------------------------------------------------
// Workspace and principal
// ---------------------------------------------------------------------------

/** Resolves the workspace a user acts in. Their own, or the first they joined. */
export async function defaultWorkspace(db: Db, userId: string): Promise<string> {
  const row = await db.maybe<{ workspace_id: string }>(
    `select m.workspace_id from app.memberships m
       join app.workspaces w on w.id = m.workspace_id
      where m.user_id = $1 and m.accepted_at is not null and m.revoked_at is null
        and w.deleted_at is null
      order by (w.owner_user_id = $1) desc nulls last, m.accepted_at
      limit 1`,
    [userId],
  );
  if (!row) throw problem.forbidden("The account has no active workspace membership.");
  return row.workspace_id;
}

/**
 * The whole principal in one query: the account, its default workspace (its
 * own first, then the earliest it joined — defaultWorkspace's order), and the
 * role and plan there.
 *
 * This replaced three sequential queries — the link lookup, defaultWorkspace,
 * then the principal. Every request runs it, and from a client far from the
 * database each round trip costs a third of a second.
 */
async function principalByAuthId(authUserId: string): Promise<Principal | null> {
  const row = await withService((db) =>
    // Service pool: this resolves *who the caller is*, which is the input RLS
    // needs. Scoped by the auth id, which is unique. §5.3
    db.maybe<{
      user_id: string;
      email: string;
      workspace_id: string;
      role: Principal["role"];
      plan_code: string;
      mfa_enabled: boolean;
    }>(
      `select u.id as user_id, u.email, u.mfa_enabled, m.workspace_id, m.role, w.plan_code
         from app.users u
         join app.memberships m
           on m.user_id = u.id and m.accepted_at is not null and m.revoked_at is null
         join app.workspaces w
           on w.id = m.workspace_id and w.deleted_at is null
         left join app.user_preferences p on p.user_id = u.id
        where u.auth_user_id = $1 and u.deleted_at is null
        -- The workspace they chose (accepting an invitation, or switching),
        -- while that membership holds; otherwise their own.
        order by (m.workspace_id = p.active_workspace_id) desc nulls last,
                 (w.owner_user_id = u.id) desc nulls last, m.accepted_at
        limit 1`,
      [authUserId],
    ),
  );
  return row
    ? {
        userId: row.user_id,
        workspaceId: row.workspace_id,
        role: row.role,
        email: row.email,
        planCode: row.plan_code,
        mfaEnabled: row.mfa_enabled,
        authUserId,
        // Filled in by currentPrincipal, which holds the token.
        aal: null,
      }
    : null;
}

interface VerifiedClaims {
  sub: string;
  aal: Principal["aal"];
  /** auth.sessions.id of this browser's session. */
  sessionId: string | null;
  /** Unix seconds of the most recent authentication event on this session. */
  authenticatedAt: number | null;
}

/**
 * Who is calling — verified one of two ways, and the choice is a deliberate
 * trade between speed and revocation. §5.2, §20
 *
 *   Reads   getClaims() checks the access token's signature locally, against
 *           the project's ES256 key (fetched once; auth-js caches it for the
 *           whole process). No network. What it cannot see is a sign-out: a
 *           captured cookie keeps *reading* until its token expires — an hour
 *           by default, shorter if Supabase → Auth → Sessions says so.
 *   Writes  getUser() asks Supabase, which refuses a token whose session has
 *           ended. Anything that changes data pays that one round trip to be
 *           sure the session is live.
 *
 * Before the split, every request paid the round trip — ~470ms from a region
 * far from the project — and the dashboard's five first-paint reads paid it
 * five times.
 */
const verifiedClaims = cache(async (): Promise<VerifiedClaims | null> => {
  try {
    const supabase = await supabaseServer();
    const { data, error } = await supabase.auth.getClaims();
    if (error) {
      if (error.name !== "AuthSessionMissingError") {
        console.warn("[auth] getClaims failed:", error.name, error.message);
      }
      return null;
    }
    const claims = data?.claims;
    const sub = claims?.sub;
    if (typeof sub !== "string") return null;
    const aal = claims?.aal;

    // amr carries a timestamp per authentication method used on this session
    // (password, oauth, totp, recovery…). The newest one is when the person
    // last proved who they are.
    const stamps: number[] = [];
    for (const entry of Array.isArray(claims?.amr) ? claims.amr : []) {
      const ts = typeof entry === "object" && entry ? (entry as { timestamp?: unknown }).timestamp : null;
      if (typeof ts === "number" && Number.isFinite(ts)) stamps.push(ts);
    }

    return {
      sub,
      aal: aal === "aal2" ? "aal2" : aal === "aal1" ? "aal1" : null,
      sessionId: typeof claims?.session_id === "string" ? claims.session_id : null,
      authenticatedAt: stamps.length ? Math.max(...stamps) : null,
    };
  } catch (err) {
    console.error("[auth] could not verify the session:", err);
    return null;
  }
});

const liveUser = cache(async (): Promise<User | null> => {
  try {
    const supabase = await supabaseServer();
    const { data, error } = await supabase.auth.getUser();
    if (error) {
      // A missing session is the ordinary signed-out case. Anything else — an
      // invalid token, a clock skew, an unreachable auth server — is not, and
      // must be visible: to the client it is indistinguishable from signed out.
      if (error.name !== "AuthSessionMissingError") {
        console.warn("[auth] getUser failed:", error.name, error.message);
      }
      return null;
    }
    return data.user;
  } catch (err) {
    // Auth unconfigured, or the auth service unreachable. Callers still treat
    // this as "no principal" — a 401, not a 500 — but it is logged, because a
    // swallowed error here looks exactly like being signed out.
    console.error("[auth] could not resolve the Supabase user:", err);
    return null;
  }
});

/** The live Supabase account for this request (one round trip, cached). */
export async function liveAuthUser(): Promise<User | null> {
  return liveUser();
}

/** This browser's Supabase session id and when it last authenticated. */
export async function sessionContext(): Promise<{ sessionId: string | null; authenticatedAt: number | null } | null> {
  const claims = await verifiedClaims();
  return claims ? { sessionId: claims.sessionId, authenticatedAt: claims.authenticatedAt } : null;
}

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/** The principal for the current request, or null. */
export async function currentPrincipal(request?: Request): Promise<Principal | null> {
  // No request means a Server Component render, which is a read.
  const write = !!request && !SAFE_METHODS.has(request.method);

  let user: User | null = null;
  let authUserId: string;
  // Read on both paths: the token's assurance level is needed either way, and
  // getClaims is local (and cached for the request).
  const claims = await verifiedClaims();
  if (write) {
    user = await liveUser();
    if (!user) return null;
    authUserId = user.id;
  } else {
    if (!claims) return null;
    authUserId = claims.sub;
  }
  const aal = claims?.sub === authUserId ? claims.aal : null;

  // The ordinary path: one query.
  const principal = await principalByAuthId(authUserId);
  if (principal) return { ...principal, aal };

  // Not linked yet — a first sign-in, or an account with no active membership.
  // Provisioning needs the full account record (confirmed-at, identities,
  // metadata), which the token does not carry, so this path always asks
  // Supabase.
  user ??= await liveUser();
  if (!user) return null;
  await appUserIdFor(user);
  const provisioned = await principalByAuthId(user.id);
  if (!provisioned) throw problem.forbidden("The account has no active workspace membership.");
  return { ...provisioned, aal };
}

/** As `currentPrincipal`, but throws 401 rather than returning null. */
export async function requirePrincipal(request?: Request): Promise<Principal> {
  const principal = await currentPrincipal(request);
  if (!principal) throw problem.unauthenticated();
  // §20: an account with a second factor is not signed in until it has used
  // it. Every route() handler comes through here; the MFA endpoints themselves
  // are publicRoute so an aal1 session can reach them.
  if (principal.mfaEnabled && principal.aal !== "aal2") throw problem.mfaRequired();
  return principal;
}

/** Write access requires A1 or A2; `viewer` never grants write. §5.1 */
export function requireWriter(principal: Principal): void {
  if (principal.role === "viewer") {
    throw problem.forbidden("The viewer role cannot modify workspace content.");
  }
}

export function requireAdmin(principal: Principal): void {
  if (principal.role !== "admin") {
    throw problem.forbidden("This action requires the admin role.");
  }
}

/**
 * Capture requires a verified identity: a proven mailbox or Auth-confirmed phone.
 * Phone proof never grants mailbox invitations, domain membership or email delivery.
 *
 * Called by every capture path (dispatch, upload, record) before a session is
 * created. Throws `email_unverified` (403) with the resend endpoint in meta.
 *
 * The stored flag is the fast path. When it is unset, Supabase may hold proof
 * the application has not recorded yet — a confirmation link followed on
 * another device, a Google identity linked later — so the live account is
 * consulted once before refusing.
 */
export async function requireVerifiedIdentity(principal: Principal): Promise<void> {
  const row = await withService((db) =>
    // Tenant predicate: the caller's own user id.
    db.maybe<{ verified: boolean }>(
      "select email_verified_at is not null as verified from app.users where id = $1",
      [principal.userId],
    ),
  );
  if (row?.verified) return;

  const user = await liveUser();
  if (user && user.id === principal.authUserId && phoneProven(user)) return;
  if (user && (!principal.authUserId || user.id === principal.authUserId) && mailboxProven(user)) {
    await markEmailVerified(principal.userId, "supabase");
    return;
  }
  throw new ProblemError(
    "email_unverified",
    "Verify your email address before a meeting can be processed.",
    { email: principal.email, resend_url: "/api/v1/auth/verify/resend" },
  );
}

/**
 * A sensitive action needs a sign-in from the last RECENT_AUTH_SECONDS:
 * revoking sessions, deleting the account. A stolen, long-lived session cookie
 * should not be able to take either.
 *
 * The time comes from the token's amr timestamps; where a token carries none,
 * from the creation of the Supabase session itself.
 */
export async function requireRecentAuth(principal: Principal, maxAgeSeconds = RECENT_AUTH_SECONDS): Promise<void> {
  const ctx = await sessionContext();
  let at = ctx?.authenticatedAt ?? null;
  if (at === null && ctx?.sessionId && principal.authUserId) {
    const row = await withService((db) =>
      // Service pool: auth.sessions is Supabase's. Tenant predicate: this
      // session's id and the caller's own Supabase account id.
      db.maybe<{ created: number }>(
        `select extract(epoch from created_at)::bigint as created
           from auth.sessions where id = $1::uuid and user_id = $2::uuid`,
        [ctx.sessionId, principal.authUserId],
      ),
    ).catch(() => null);
    at = row?.created ?? null;
  }
  if (at === null || Date.now() / 1000 - at > maxAgeSeconds) {
    throw new ProblemError("reauth_required", "Sign in again to continue.", {
      max_age_seconds: maxAgeSeconds,
    });
  }
}

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

/** Ends this browser's session. */
export async function endSession(): Promise<void> {
  const supabase = await supabaseServer();
  await supabase.auth.signOut();
}

/**
 * Revokes every session for the caller, on every device.
 *
 * "Sign out everywhere", and the tail of the password-change path: if the reset
 * followed a compromise, leaving the attacker's session alive defeats it.
 * Scoped `global`, which revokes every refresh token Supabase holds for the
 * account rather than just this browser's.
 */
export async function endAllSessions(): Promise<void> {
  const supabase = await supabaseServer();
  await supabase.auth.signOut({ scope: "global" });
}

/** Revokes every session except this browser's. */
export async function endOtherSessions(): Promise<void> {
  const supabase = await supabaseServer();
  const { error } = await supabase.auth.signOut({ scope: "others" });
  if (error) throw problem.conflict("Could not sign out the other sessions.", { code: "signout_failed" });
}

// ---------------------------------------------------------------------------
// Supabase admin API — service role, never on behalf of a request's own token.
// ---------------------------------------------------------------------------

/** Whether the service-role key is present, so admin calls can run. */
export function adminAuthConfigured(): boolean {
  return adminConfigured();
}

/**
 * One call to {SUPABASE_URL}/auth/v1/admin/… with the service role. Used for
 * what no user token can do: removing a factor after a recovery code, banning
 * an account during its deletion grace, deleting it at the purge.
 */
export async function adminAuthFetch(path: string, init: RequestInit = {}): Promise<Response> {
  if (!adminConfigured()) {
    throw problem.notConfigured("Supabase admin API (SUPABASE_SERVICE_ROLE_KEY)");
  }
  const key = env.supabaseServiceKey;
  const headers = new Headers(init.headers);
  headers.set("apikey", key);
  headers.set("authorization", `Bearer ${key}`);
  if (init.body !== undefined) headers.set("content-type", "application/json");
  return fetch(`${env.supabaseUrl}/auth/v1/admin/${path.replace(/^\//, "")}`, {
    ...init,
    headers,
    cache: "no-store",
  });
}

function assertUuid(id: string): void {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
    throw problem.validation("Not a Supabase account id.");
  }
}

/** Deletes the Supabase account. A 404 means it is already gone, which is success. */
export async function deleteSupabaseUser(authUserId: string): Promise<void> {
  assertUuid(authUserId);
  const res = await adminAuthFetch(`users/${authUserId}`, { method: "DELETE" });
  if (res.ok || res.status === 404) return;
  throw new Error(`supabase admin delete user failed: ${res.status}`);
}

/** Refuses sign-in for `hours` — the account's deletion grace. Best effort. */
export async function banSupabaseUser(authUserId: string, hours: number): Promise<boolean> {
  assertUuid(authUserId);
  if (!adminConfigured()) return false;
  const res = await adminAuthFetch(`users/${authUserId}`, {
    method: "PUT",
    body: JSON.stringify({ ban_duration: `${Math.max(1, Math.round(hours))}h` }),
  }).catch(() => null);
  return !!res?.ok;
}

/** Every factor Supabase holds for the account. */
export async function listSupabaseFactors(authUserId: string): Promise<{ id: string; factor_type: string; status: string }[]> {
  assertUuid(authUserId);
  const res = await adminAuthFetch(`users/${authUserId}/factors`, { method: "GET" });
  if (!res.ok) throw new Error(`supabase admin list factors failed: ${res.status}`);
  const body = (await res.json()) as unknown;
  const list = Array.isArray(body) ? body : ((body as { factors?: unknown[] })?.factors ?? []);
  return (list as { id: string; factor_type: string; status: string }[]).filter((f) => typeof f?.id === "string");
}

/** Removes one factor. 404 counts as removed. */
export async function deleteSupabaseFactor(authUserId: string, factorId: string): Promise<void> {
  assertUuid(authUserId);
  assertUuid(factorId);
  const res = await adminAuthFetch(`users/${authUserId}/factors/${factorId}`, { method: "DELETE" });
  if (res.ok || res.status === 404) return;
  throw new Error(`supabase admin delete factor failed: ${res.status}`);
}
