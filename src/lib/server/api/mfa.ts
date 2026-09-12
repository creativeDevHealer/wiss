import "server-only";
import { randomBytes } from "node:crypto";
import { audit } from "../audit";
import {
  adminAuthConfigured,
  deleteSupabaseFactor,
  listSupabaseFactors,
  type Principal,
} from "../auth";
import { hashPassword, verifyPassword } from "../crypto";
import { withService, withServiceTx } from "../db";
import { clientIp, field, publicRoute, readJson } from "../http";
import { problem } from "../problem";
import { supabaseServer } from "../supabase";

/**
 * Two-step verification: TOTP through Supabase Auth, with one-time recovery
 * codes held by the application. §20, NFR-032, FR-AUTH-005.
 *
 * Supabase holds the factors and stamps each access token with its assurance
 * level. The policy — an account with a factor is not signed in until it has
 * used it — is the application's, enforced in requirePrincipal (auth.ts) on
 * every API request and in middleware.ts on every page.
 *
 * Recovery codes. Ten are issued when a factor is enrolled, shown once, and
 * stored as salted scrypt hashes — a recovery code is a low-entropy secret a
 * person writes down, which is exactly what a slow, salted password KDF is for.
 * Supabase cannot be asked to raise a session to aal2 from application code, so
 * a recovery code does the next strongest thing: it proves the person, removes
 * the lost authenticator through the admin API, and flags the account to enrol
 * a new one. Every use is audited.
 *
 * These endpoints are publicRoute on purpose: between the password (or Google)
 * and the code, the account holds an aal1 token, which requirePrincipal refuses
 * for it. Each handler checks for a principal itself.
 */

const RECOVERY_CODE_COUNT = 10;
/** Crockford base32 without the look-alikes: no I, L, O, U. */
const CODE_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

function signedIn(principal: Principal | null): Principal {
  if (!principal) throw problem.unauthenticated();
  return principal;
}

// A brake on guessing, in front of Supabase's own limits: six digits are a
// million values, and nothing else here slows a patient guesser. In memory and
// per instance, like the API rate limiter — enough to make guessing hopeless.
const FAIL_WINDOW_MS = 10 * 60_000;
const FAIL_MAX = 8;
const store = globalThis as unknown as { __wissMfaFails?: Map<string, number[]> };
const fails = (store.__wissMfaFails ??= new Map<string, number[]>());

function checkBrake(userId: string) {
  const now = Date.now();
  const recent = (fails.get(userId) ?? []).filter((t) => now - t < FAIL_WINDOW_MS);
  fails.set(userId, recent);
  if (recent.length >= FAIL_MAX) {
    throw problem.rateLimited(Math.ceil((FAIL_WINDOW_MS - (now - recent[0])) / 1000));
  }
}

function recordFail(userId: string) {
  const list = fails.get(userId) ?? [];
  list.push(Date.now());
  fails.set(userId, list);
}

async function setFlag(userId: string, enabled: boolean) {
  await withService((db) =>
    // Service pool, scoped to the caller's own row.
    db.query(
      `update app.users
          set mfa_enabled = $2,
              -- Enrolling again is what the re-enrolment flag asks for.
              mfa_reenroll_required = case when $2 then false else mfa_reenroll_required end
        where id = $1`,
      [userId, enabled],
    ),
  );
}

// ---------------------------------------------------------------------------
// Recovery codes
// ---------------------------------------------------------------------------

/** "k4m9x-7qp2a" → "K4M9X7QP2A"; look-alikes folded the way a person misreads them. */
function normaliseCode(input: string): string {
  return input
    .toUpperCase()
    .replace(/[^0-9A-Z]/g, "")
    .replace(/O/g, "0")
    .replace(/[IL]/g, "1")
    .replace(/U/g, "V");
}

function newCode(): string {
  const bytes = randomBytes(10);
  let out = "";
  for (const b of bytes) out += CODE_ALPHABET[b % 32];
  return out;
}

/**
 * Replaces the account's recovery codes with a fresh set and returns the
 * plaintext, once. Displayed grouped (XXXXX-XXXXX); stored hashed.
 */
async function issueRecoveryCodes(userId: string): Promise<string[]> {
  const codes = Array.from({ length: RECOVERY_CODE_COUNT }, newCode);
  const hashes = await Promise.all(codes.map((c) => hashPassword(c)));
  // Service pool: recovery codes are revoked from the API role. Tenant
  // predicate: the caller's own user id.
  await withServiceTx(async (db) => {
    await db.query("delete from app.mfa_recovery_codes where user_id = $1", [userId]);
    for (const hash of hashes) {
      await db.query("insert into app.mfa_recovery_codes (user_id, code_hash) values ($1, $2)", [userId, hash]);
    }
  });
  return codes.map((c) => `${c.slice(0, 5)}-${c.slice(5)}`);
}

async function remainingCodes(userId: string): Promise<number> {
  const row = await withService((db) =>
    // Tenant predicate: the caller's own user id.
    db.one<{ count: number }>(
      "select count(*)::int as count from app.mfa_recovery_codes where user_id = $1 and used_at is null",
      [userId],
    ),
  );
  return row.count;
}

// ---------------------------------------------------------------------------
// Endpoints
// ---------------------------------------------------------------------------

/** GET /auth/mfa — whether two-step verification is on, and this session's level. */
export const GET_mfa = publicRoute(async ({ principal }) => {
  const me = signedIn(principal);
  const supabase = await supabaseServer();
  const [{ data: factors, error }, { data: aal }] = await Promise.all([
    supabase.auth.mfa.listFactors(),
    supabase.auth.mfa.getAuthenticatorAssuranceLevel(),
  ]);
  if (error) throw problem.unauthenticated();
  const verified = (factors?.totp ?? []).filter((f) => f.status === "verified");

  // Supabase is the record; the flag follows it if the two ever disagree.
  if (verified.length > 0 !== me.mfaEnabled) await setFlag(me.userId, verified.length > 0);

  const flags = await withService((db) =>
    // Tenant predicate: the caller's own user id.
    db.maybe<{ reenroll: boolean }>("select mfa_reenroll_required as reenroll from app.users where id = $1", [
      me.userId,
    ]),
  );

  return {
    enabled: verified.length > 0,
    factors: verified.map((f) => ({ id: f.id, friendly_name: f.friendly_name ?? null, created_at: f.created_at })),
    current_level: aal?.currentLevel ?? null,
    next_level: aal?.nextLevel ?? null,
    recovery_codes_remaining: verified.length > 0 ? await remainingCodes(me.userId) : 0,
    reenroll_required: !!flags?.reenroll && verified.length === 0,
    // Whether a recovery code can be honoured at all in this deployment.
    recovery_available: adminAuthConfigured(),
  };
});

/** POST /auth/mfa/enroll — starts TOTP enrolment: a QR code and its secret. */
export const POST_mfaEnroll = publicRoute(
  async ({ principal }) => {
    const me = signedIn(principal);
    // Adding a factor to an account that already has one is itself protected by it.
    if (me.mfaEnabled && me.aal !== "aal2") throw problem.mfaRequired();

    const supabase = await supabaseServer();
    // An enrolment abandoned half-way leaves an unverified factor behind; clear
    // those so a second attempt is not refused as a duplicate.
    const { data: existing } = await supabase.auth.mfa.listFactors();
    for (const f of existing?.all ?? []) {
      if (f.factor_type === "totp" && f.status !== "verified") {
        await supabase.auth.mfa.unenroll({ factorId: f.id });
      }
    }

    const { data, error } = await supabase.auth.mfa.enroll({
      factorType: "totp",
      issuer: "Wiss",
      friendlyName: `Wiss ${new Date().toISOString().slice(0, 16).replace("T", " ")}`,
    });
    if (error || !data) {
      const off = error?.code === "mfa_totp_enroll_not_enabled" || /not enabled/i.test(error?.message ?? "");
      throw off
        ? problem.notConfigured("Two-step verification (TOTP) in Supabase Auth")
        : problem.conflict("Could not start two-step verification.", { code: "mfa_enroll_failed" });
    }
    return { factor_id: data.id, qr_code: data.totp.qr_code, secret: data.totp.secret, uri: data.totp.uri };
  },
  { rateLimit: { limit: 10, windowSeconds: 600 } },
);

/**
 * POST /auth/mfa/verify — a six-digit code, either finishing enrolment or
 * completing a sign-in. Either way the session is raised to aal2 and its
 * cookies rewritten by the Supabase client.
 *
 * Finishing enrolment returns the ten recovery codes — the only time they are
 * ever shown.
 */
export const POST_mfaVerify = publicRoute(
  async ({ principal, request }) => {
    const me = signedIn(principal);
    const body = await readJson(request);
    const factorId = field.string(body, "factor_id", { max: 64 });
    const code = field.string(body, "code", { max: 12 }).replace(/\s+/g, "");
    if (!/^\d{6}$/.test(code)) throw problem.validation("The code is six digits.", { field: "code" });
    checkBrake(me.userId);

    const supabase = await supabaseServer();
    const { error } = await supabase.auth.mfa.challengeAndVerify({ factorId, code });
    if (error) {
      recordFail(me.userId);
      throw problem.validation("That code is not valid.", { field: "code", code: "invalid_code" });
    }
    fails.delete(me.userId);

    const enrolling = !me.mfaEnabled;
    let recoveryCodes: string[] | undefined;
    if (enrolling) {
      await setFlag(me.userId, true);
      recoveryCodes = await issueRecoveryCodes(me.userId);
    }
    await audit({
      actorUserId: me.userId,
      workspaceId: me.workspaceId,
      action: enrolling ? "auth.mfa_enabled" : "auth.signed_in",
      ip: clientIp(request),
      metadata: enrolling ? { recovery_codes_issued: RECOVERY_CODE_COUNT } : { second_factor: "totp" },
    });
    return { ok: true, level: "aal2", ...(recoveryCodes ? { recovery_codes: recoveryCodes } : {}) };
  },
  { rateLimit: { limit: 20, windowSeconds: 600 } },
);

/** POST /auth/mfa/recovery-codes — a fresh set; the old ones stop working. aal2 only. */
export const POST_mfaRecoveryCodes = publicRoute(async ({ principal, request }) => {
  const me = signedIn(principal);
  if (!me.mfaEnabled) throw problem.conflict("Two-step verification is not on.", { code: "mfa_not_enabled" });
  if (me.aal !== "aal2") throw problem.mfaRequired();
  const codes = await issueRecoveryCodes(me.userId);
  await audit({
    actorUserId: me.userId,
    workspaceId: me.workspaceId,
    action: "settings.changed",
    ip: clientIp(request),
    metadata: { surface: "mfa_recovery_codes", regenerated: true },
  });
  return { recovery_codes: codes };
});

/**
 * POST /auth/mfa/recover {code} — signing in with a recovery code.
 *
 * Verifies the code against the unused set (scrypt, one at a time — slow on
 * purpose), marks it used, removes every TOTP factor through the admin API,
 * and flags the account to enrol again. The session stays aal1, which for an
 * account with no factor is a complete sign-in.
 *
 * Refused without spending the code when the admin API is not configured: a
 * code consumed for nothing is a code the person no longer has.
 */
export const POST_mfaRecover = publicRoute(
  async ({ principal, request }) => {
    const me = signedIn(principal);
    if (!me.mfaEnabled) throw problem.conflict("Two-step verification is not on.", { code: "mfa_not_enabled" });
    if (!me.authUserId) throw problem.unauthenticated();
    if (!adminAuthConfigured()) {
      throw problem.notConfigured("Recovery codes (Supabase admin API, SUPABASE_SERVICE_ROLE_KEY)");
    }

    const body = await readJson(request);
    const code = normaliseCode(field.string(body, "code", { max: 40 }));
    if (code.length !== 10) throw problem.validation("A recovery code is ten characters.", { field: "code" });
    checkBrake(me.userId);

    const candidates = await withService((db) =>
      // Tenant predicate: the caller's own unused codes.
      db.query<{ id: string; code_hash: string }>(
        "select id, code_hash from app.mfa_recovery_codes where user_id = $1 and used_at is null",
        [me.userId],
      ),
    );
    let matched: string | null = null;
    for (const row of candidates.rows) {
      if (await verifyPassword(code, row.code_hash)) {
        matched = row.id;
        break;
      }
    }
    if (!matched) {
      recordFail(me.userId);
      throw problem.validation("That recovery code is not valid or was already used.", {
        field: "code",
        code: "invalid_code",
      });
    }

    // Single use, under concurrency too: only one request can flip used_at.
    const spent = await withService((db) =>
      // Tenant predicate: the matched code's id and the caller's user id.
      db.maybe("update app.mfa_recovery_codes set used_at = now() where id = $1 and user_id = $2 and used_at is null returning id", [
        matched,
        me.userId,
      ]),
    );
    if (!spent) throw problem.validation("That recovery code was already used.", { field: "code", code: "invalid_code" });
    fails.delete(me.userId);

    const factors = await listSupabaseFactors(me.authUserId);
    for (const f of factors) {
      if (f.factor_type === "totp") await deleteSupabaseFactor(me.authUserId, f.id);
    }

    // Tenant predicate: the caller's own row and codes.
    await withServiceTx(async (db) => {
      await db.query(
        "update app.users set mfa_enabled = false, mfa_reenroll_required = true where id = $1",
        [me.userId],
      );
      // The set belonged to the removed authenticator; a new enrolment issues a new one.
      await db.query("delete from app.mfa_recovery_codes where user_id = $1 and used_at is null", [me.userId]);
    });

    await audit({
      actorUserId: me.userId,
      workspaceId: me.workspaceId,
      action: "auth.mfa_recovery_used",
      ip: clientIp(request),
      metadata: { factors_removed: factors.filter((f) => f.factor_type === "totp").length },
    });
    await audit({
      actorUserId: me.userId,
      workspaceId: me.workspaceId,
      action: "auth.mfa_disabled",
      ip: clientIp(request),
      metadata: { via: "recovery_code" },
    });

    // The session cookie carries the factor list, which middleware reads;
    // refresh it so pages stop asking for a code the account no longer has.
    const supabase = await supabaseServer();
    await supabase.auth.refreshSession().catch(() => {});
    return { ok: true, reenroll_required: true };
  },
  { rateLimit: { limit: 10, windowSeconds: 600 } },
);

/** DELETE /auth/mfa/:id — removes a factor. Only from a session that used it. */
export const DELETE_mfaFactor = publicRoute(async ({ principal, params, request }) => {
  const me = signedIn(principal);
  if (me.aal !== "aal2") throw problem.mfaRequired();

  const supabase = await supabaseServer();
  const { error } = await supabase.auth.mfa.unenroll({ factorId: params.id });
  if (error) throw problem.notFound("factor");

  const { data } = await supabase.auth.mfa.listFactors();
  const remaining = (data?.totp ?? []).filter((f) => f.status === "verified").length;
  if (remaining === 0) {
    await setFlag(me.userId, false);
    // Tenant predicate: the caller's own codes. No factor, no recovery codes.
    await withService((db) => db.query("delete from app.mfa_recovery_codes where user_id = $1", [me.userId]));
    await audit({
      actorUserId: me.userId,
      workspaceId: me.workspaceId,
      action: "auth.mfa_disabled",
      ip: clientIp(request),
    });
  }
  // The session cookie carries the account's factor list, which middleware
  // reads; refresh it so pages stop asking for a code the account no longer has.
  await supabase.auth.refreshSession().catch(() => {});
  return { ok: true, enabled: remaining > 0 };
});
