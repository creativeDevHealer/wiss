#!/usr/bin/env node
/**
 * End-to-end tests. §23
 *
 * Drives the real HTTP API against a running server and a real database, then
 * runs the worker to completion, so what is asserted is the system rather than
 * a set of mocks agreeing with each other.
 *
 * Requires `npm run dev` in another terminal, and USE_STUB_PROVIDERS=true so the
 * recogniser and the model are deterministic.
 *
 *   npm test
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
for (const name of [".env", ".env.local"]) {
  try {
    for (const line of (await readFile(path.join(root, name), "utf8")).split("\n")) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/i);
      if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
    }
  } catch {}
}

const BASE = (process.env.APP_URL ?? "http://localhost:3000") + "/api/v1";
const CRON = process.env.CRON_SECRET;

// A direct database handle, for the few assertions that need state the API
// deliberately cannot set (an account with a second factor, say).
const dbUrl = process.env.DATABASE_URL_WORKER || process.env.DATABASE_URL;
const db = new pg.Pool({
  connectionString: dbUrl,
  ssl: dbUrl?.includes("supabase.") ? { rejectUnauthorized: false } : undefined,
  max: 1,
});

let passed = 0;
let failed = 0;
const failures = [];

function check(name, condition, detail = "") {
  if (condition) {
    passed++;
    console.log(`  ok    ${name}`);
  } else {
    failed++;
    failures.push(name);
    console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

function section(name) {
  console.log(`\n${name}`);
}


/**
 * Creates a signed-in client for a fresh account.
 *
 * Supabase requires email confirmation by default, so `/auth/register` returns
 * an account with no session and the suite has no way to click the link. The
 * admin API sidesteps it by creating the user already confirmed — which is why
 * SUPABASE_SERVICE_ROLE_KEY is required to run these tests.
 *
 * The alternative is turning on "Auto Confirm" for the project, which changes
 * production behaviour to suit the test harness. Requiring a key here keeps
 * that setting honest.
 */
const ADMIN_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const SUPABASE_URL =
  process.env.SUPABASE_URL ?? process.env.NEXT_PUBLIC_SUPABASE_URL;

async function createConfirmedUser(email, password, displayName) {
  const res = await fetch(`${SUPABASE_URL}/auth/v1/admin/users`, {
    method: "POST",
    headers: {
      apikey: ADMIN_KEY,
      authorization: `Bearer ${ADMIN_KEY}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      email,
      password,
      email_confirm: true,
      user_metadata: displayName ? { full_name: displayName } : {},
    }),
  });
  if (!res.ok) {
    throw new Error(`admin createUser failed (${res.status}): ${(await res.text()).slice(0, 200)}`);
  }
  return res.json();
}

/** Deletes a Supabase account by id. Keeps repeat runs from colliding. */
async function deleteAuthUser(id) {
  await fetch(`${SUPABASE_URL}/auth/v1/admin/users/${id}`, {
    method: "DELETE",
    headers: { apikey: ADMIN_KEY, authorization: `Bearer ${ADMIN_KEY}` },
  }).catch(() => {});
}

/** Creates the account, then signs the given client in to it. */
async function signUpAndIn(client, email, password, displayName) {
  const user = await createConfirmedUser(email, password, displayName);
  const res = await client.json("/auth/login", "POST", { email, password });
  if (res.status !== 200) {
    throw new Error(`login after admin create failed (${res.status}): ${JSON.stringify(res.body).slice(0, 200)}`);
  }
  return user;
}

if (!ADMIN_KEY || !SUPABASE_URL) {
  for (const line of [
    "",
    "These tests need SUPABASE_SERVICE_ROLE_KEY (and NEXT_PUBLIC_SUPABASE_URL).",
    "",
    "Since migration 0011, identity belongs to Supabase Auth, and this project",
    "requires email confirmation - so the harness cannot sign a new account in",
    "through /auth/register. It creates already-confirmed users through the",
    "admin API instead, which needs the service-role key.",
    "",
    "Supabase -> Project Settings -> API -> service_role. Put it in .env as",
    "SUPABASE_SERVICE_ROLE_KEY. It is a server-only secret; never ship it to a",
    "client bundle.",
    "",
  ]) {
    console.error(line);
  }
  process.exit(1);
}

/** A cookie jar per identity, so two users can be driven independently. */
function newClient() {
  const jar = new Map();
  return {
    jar,
    async fetch(pathname, options = {}) {
      const headers = new Headers(options.headers ?? {});
      if (jar.size) {
        headers.set("cookie", [...jar].map(([k, v]) => `${k}=${v}`).join("; "));
      }
      if (options.body && typeof options.body === "string" && !headers.has("content-type")) {
        headers.set("content-type", "application/json");
      }
      const res = await fetch(`${BASE}${pathname}`, { ...options, headers, redirect: "manual" });
      for (const raw of res.headers.getSetCookie?.() ?? []) {
        const [pair] = raw.split(";");
        const idx = pair.indexOf("=");
        const name = pair.slice(0, idx);
        const value = pair.slice(idx + 1);
        if (value === "" || raw.includes("Max-Age=0")) jar.delete(name);
        else jar.set(name, value);
      }
      let body = null;
      const text = await res.text();
      try {
        body = text ? JSON.parse(text) : null;
      } catch {
        body = text;
      }
      return { status: res.status, body, headers: res.headers };
    },
    json(pathname, method, payload, extra = {}) {
      return this.fetch(pathname, { method, body: JSON.stringify(payload), ...extra });
    },
  };
}

async function drainWorker(rounds = 12) {
  for (let i = 0; i < rounds; i++) {
    const res = await fetch(`${BASE}/jobs/run`, {
      method: "POST",
      headers: { authorization: `Bearer ${CRON}` },
    });
    if (!res.ok) return { error: `${res.status}` };
    const body = await res.json();
    if (!body.jobs?.length) return body;
    await new Promise((r) => setTimeout(r, 150));
  }
  return { drained: false };
}

async function waitForStatus(client, sessionId, wanted, tries = 15) {
  for (let i = 0; i < tries; i++) {
    await drainWorker(4);
    const res = await client.fetch(`/sessions/${sessionId}`);
    const status = res.body?.session?.status;
    if (wanted.includes(status)) return res.body;
    if (status === "failed") return res.body;
    await new Promise((r) => setTimeout(r, 200));
  }
  return null;
}

// ---------------------------------------------------------------------------
const stamp = Date.now();
const alice = newClient();
const mallory = newClient();
const aliceEmail = `alice_${stamp}@example.test`;
const malloryEmail = `mallory_${stamp}@example.test`;
let sessionId;

try {
  // -------------------------------------------------------------------------
  section("Health and configuration");
  {
    const res = await fetch(`${BASE}/health`);
    const body = await res.json();
    check("health reports the database is reachable", body.database === "ok");
    check("health reports migrations applied", body.migrations_applied >= 9);
    check(
      "stub providers are on (required for deterministic tests)",
      body.stub_providers === true,
      "set USE_STUB_PROVIDERS=true",
    );
  }

  // -------------------------------------------------------------------------
  section("Authentication (§20)");
  {
    const weak = await alice.json("/auth/register", "POST", {
      email: aliceEmail,
      password: "short",
    });
    check("a short password is rejected", weak.status === 422, `got ${weak.status}`);
    check(
      "rejection is RFC 9457 problem details",
      weak.body?.type?.includes("validation_failed") && weak.body?.code === "validation_failed",
      JSON.stringify(weak.body).slice(0, 120),
    );

    // Created confirmed through the admin API, then signed in — see
    // signUpAndIn. The app-side rows (workspace, membership, quota grant) are
    // provisioned lazily on the first authenticated request, so /me is what
    // proves they exist.
    await signUpAndIn(alice, aliceEmail, "correct-horse-battery", "Alice");
    const res = await alice.fetch("/me");
    check("sign-in succeeds", res.status === 200, JSON.stringify(res.body).slice(0, 200));
    check("a personal workspace is provisioned (§4.2)", !!res.body?.workspace?.id);
    check("the registrant is its admin", res.body?.workspace?.role === "admin");
    check("the workspace starts on the trial plan", res.body?.workspace?.plan_code === "trial");
    check("preferences default to owner_only (FR-ONB-005)", res.body?.preferences?.recipients === "owner_only");

    // A duplicate sign-up. The right answer depends on the project's setting,
    // so read it rather than assume it:
    //   confirmation ON  (this project) — Supabase answers an existing address
    //     exactly as it answers a new one: no session, "check your inbox". A 409
    //     here would be an account-enumeration oracle, the same one login and
    //     reset already refuse to be (§20).
    //   confirmation OFF — Supabase reports user_already_exists, mapped to 409.
    // No second account can appear either way: auth.users and app.users both
    // hold a unique constraint on email.
    const authSettings = await fetch(`${SUPABASE_URL}/auth/v1/settings`, {
      headers: {
        apikey:
          process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ??
          process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ??
          ADMIN_KEY,
      },
    })
      .then((r) => r.json())
      .catch(() => ({}));
    const confirmationOn = authSettings.mailer_autoconfirm === false;

    const dup = await newClient().json("/auth/register", "POST", {
      email: aliceEmail,
      password: "correct-horse-battery",
    });
    if (confirmationOn) {
      check(
        "a duplicate sign-up is indistinguishable from a new one (§20)",
        dup.status === 201 && dup.body?.confirmation_required === true && dup.body?.user === null,
        `got ${dup.status} ${JSON.stringify(dup.body).slice(0, 120)}`,
      );
    } else {
      check("a duplicate address is refused", dup.status === 409, `got ${dup.status}`);
    }

    const anon = await newClient().fetch("/me");
    check("an unauthenticated request is 401", anon.status === 401);
    check("401 carries the problem code", anon.body?.code === "unauthenticated");

    const wrong = await newClient().json("/auth/login", "POST", {
      email: aliceEmail,
      password: "not-the-password",
    });
    check("a wrong password is refused", wrong.status === 422);
    const unknown = await newClient().json("/auth/login", "POST", {
      email: `nobody_${stamp}@example.test`,
      password: "not-the-password",
    });
    check(
      "an unknown address is indistinguishable from a wrong password",
      unknown.status === wrong.status && unknown.body?.detail === wrong.body?.detail,
    );

    const me = await alice.fetch("/me");
    check("the session cookie authenticates /me", me.status === 200 && me.body?.user?.email === aliceEmail);

    // Sign-out. Its own client, so the rest of the suite keeps alice's session.
    // Regression guard: the sidebar control used to be a bare <Link href="/login">,
    // which never called this endpoint — and the middleware bounced the still
    // signed-in visitor straight back to /dashboard, so nothing appeared to happen.
    const leaver = newClient();
    await signUpAndIn(leaver, `leaver_${stamp}@example.test`, "correct-horse-battery", "Leaver");
    check("the new session authenticates", (await leaver.fetch("/me")).status === 200);

    const held = new Map(leaver.jar);
    const out = await leaver.json("/auth/logout", "POST", {});
    check("logout succeeds", out.status === 200);
    check("logout clears both cookies", leaver.jar.size === 0, `left: ${[...leaver.jar.keys()]}`);
    check("the signed-out client is 401", (await leaver.fetch("/me")).status === 401);

    // Replay the entire pre-logout cookie set. (This used to replay a cookie
    // named "*_r" — the pre-Supabase refresh handle. After the migration no
    // such cookie existed, the replay sent nothing, and the check passed
    // without testing anything.) Reads verify the token locally and cannot see
    // a sign-out until it expires — the documented trade-off in auth.ts — but
    // a write re-checks the session with Supabase, and sign-out ended it.
    const replay = newClient();
    for (const [name, value] of held) replay.jar.set(name, value);
    const replayedWrite = await replay.json("/profile", "PATCH", { display_name: "Replayed" });
    check(
      "a replayed session cannot write after logout",
      replayedWrite.status === 401,
      `got ${replayedWrite.status}`,
    );

    // Tour and onboarding completion are server-owned and must survive a new
    // sign-in. Regression guard for the reported bug: the browser only ever set
    // them locally, so every sign-in replayed the tour and sent the account back
    // through onboarding. This pins the server contract the client now uses.
    const returnerEmail = `returner_${stamp}@example.test`;
    const first = newClient();
    await signUpAndIn(first, returnerEmail, "correct-horse-battery", "Returner");
    check("a new account has not seen the tour", (await first.fetch("/me")).body?.user?.tour_done === false);
    const tour = await first.json("/tour", "POST", {});
    check("finishing the tour is accepted", tour.status === 200, `got ${tour.status}`);
    const onboard = await first.json("/onboarding", "POST", {
      display_name: "Returner",
      recipients: "owner_and_organiser",
      join_mode: "none",
    });
    check("finishing onboarding is accepted", onboard.status === 200, `got ${onboard.status}`);

    const again = newClient();
    const relogin = await again.json("/auth/login", "POST", {
      email: returnerEmail,
      password: "correct-horse-battery",
    });
    const meAgain = relogin.status === 200 ? (await again.fetch("/me")).body : null;
    check("the tour stays seen after signing in again", meAgain?.user?.tour_done === true);
    check("onboarding stays done after signing in again", meAgain?.user?.onboarding_done === true);
    check(
      "onboarding's recipients choice is kept",
      meAgain?.preferences?.recipients === "owner_and_organiser",
      `got ${meAgain?.preferences?.recipients}`,
    );
  }

  // -------------------------------------------------------------------------
  section("Quota ledger (§14)");
  {
    const res = await alice.fetch("/billing/quota");
    check("quota is readable", res.status === 200);
    check("the trial grant is entitled", res.body?.entitled_seconds === 5 * 3600, `got ${res.body?.entitled_seconds}`);
    check("nothing is consumed yet", res.body?.consumed_seconds === 0);
    check("the period is a YYYY-MM string", /^\d{4}-\d{2}$/.test(res.body?.period ?? ""));
  }

  // -------------------------------------------------------------------------
  section("Plans (FR-BIL-011)");
  {
    const res = await fetch(`${BASE}/plans`);
    const body = await res.json();
    check("plans are public", res.status === 200 && body.data.length >= 3);
    const zeroPriced = body.data.filter((p) => p.monthly_price_cents === 0);
    check("no plan is priced at zero", zeroPriced.length === 0, JSON.stringify(zeroPriced));
    const unavailable = body.data.filter((p) => p.price_unavailable);
    check(
      "an unresolved price omits the number rather than zero-filling",
      unavailable.every((p) => !("monthly_price_cents" in p)),
    );
    const seats = body.data.find((p) => p.code === "pro")?.seats_included;
    check("seat counts come from the plans table (FR-TEA-009)", seats === 3, `got ${seats}`);
  }

  // -------------------------------------------------------------------------
  section("Capture and the pipeline (§7-§10)");
  {
    const dispatched = await alice.json("/sessions/dispatch", "POST", {
      join_url: "https://example.com/not-a-meeting",
    });
    check("an unrecognised join URL is 422", dispatched.status === 422, `got ${dispatched.status}`);
    check("it carries platform_unsupported", dispatched.body?.meta?.code === "platform_unsupported");

    const reserve = await alice.json("/sessions/upload", "POST", {
      filename: "quarterly-review.m4a",
      bytes: 240_000,
      mime: "audio/mp4",
      duration_hint: 900,
    });
    check("upload reserves a session", reserve.status === 201, JSON.stringify(reserve.body).slice(0, 200));
    check("it returns a direct upload URL (§6.3)", typeof reserve.body?.upload_url === "string");
    sessionId = reserve.body.session_id;

    // Upload the media to the signed URL, exactly as a browser would.
    const audio = Buffer.alloc(240_000);
    audio.write("RIFF", 0);
    audio.writeUInt32LE(36 + 239_956, 4);
    audio.write("WAVEfmt ", 8);
    audio.writeUInt32LE(16, 16);
    audio.writeUInt16LE(1, 20);
    audio.writeUInt16LE(1, 22);
    audio.writeUInt32LE(16000, 24);
    audio.writeUInt32LE(32000, 28);
    audio.writeUInt16LE(2, 32);
    audio.writeUInt16LE(16, 34);
    audio.write("data", 36);
    audio.writeUInt32LE(239_956, 40);

    const put = await fetch(reserve.body.upload_url, {
      method: "PUT",
      headers: reserve.body.upload_headers,
      body: audio,
    });
    check("media uploads to the signed URL", put.ok || put.status === 200, `got ${put.status}`);

    const complete = await alice.json(`/sessions/${sessionId}/upload-complete`, "POST", {
      storage_key: reserve.body.storage_key,
    });
    check("upload-complete moves the session to captured", complete.body?.status === "captured");

    const ready = await waitForStatus(alice, sessionId, ["ready"]);
    check(
      "the pipeline reaches ready",
      ready?.session?.status === "ready",
      `stopped at ${ready?.session?.status} ${ready?.session?.failure_code ?? ""}`,
    );
    const written = await alice.fetch(`/sessions/${sessionId}/utterances`);
    check("a transcript was written", (written.body?.data?.length ?? 0) > 0,
      `${written.body?.data?.length ?? 0} utterances`);
    check("participants were mapped from diarization", (ready?.participants?.length ?? 0) > 0);
    check("a summary was produced", !!ready?.summary?.overview);
    check("the summary records its model and prompt version (§10.1)",
      !!ready?.summary?.model && !!ready?.summary?.prompt_version);

    const cited = [
      ...(ready?.summary?.key_points ?? []),
      ...(ready?.summary?.decisions ?? []),
    ];
    check("every summary block carries citations (§10.2)",
      cited.length > 0 && cited.every((b) => Array.isArray(b.citations) && b.citations.length > 0));

    const transcript = await alice.fetch(`/sessions/${sessionId}/utterances`);
    const ids = new Set(transcript.body.data.map((u) => u.id));
    const allCitations = cited.flatMap((b) => b.citations);
    check("citations resolve to real utterances in this session",
      allCitations.every((id) => ids.has(id)),
      `${allCitations.filter((id) => !ids.has(id)).length} dangling`);
  }

  // -------------------------------------------------------------------------
  section("Quota settlement (§14.2)");
  {
    const res = await alice.fetch("/billing/quota");
    check("the hold was converted to a consume", res.body?.consumed_seconds > 0, JSON.stringify(res.body));
    check("nothing remains held", res.body?.held_seconds === 0, `held ${res.body?.held_seconds}`);
    check(
      "remaining equals entitled minus consumed",
      res.body?.remaining_seconds === res.body?.entitled_seconds - res.body?.consumed_seconds,
      JSON.stringify(res.body),
    );
  }

  // -------------------------------------------------------------------------
  section("Tenant isolation over HTTP (§5)");
  {
    await signUpAndIn(mallory, malloryEmail, "correct-horse-battery", "Mallory");

    const read = await mallory.fetch(`/sessions/${sessionId}`);
    check("another tenant cannot read the session", read.status === 404, `got ${read.status}`);
    check("the response says not_found, not forbidden", read.body?.code === "not_found");

    // --- Sharing and clips (FR-MTG-003/004/005) ------------------------------
    // A person share admits exactly that person; a public link admits anyone
    // holding it until it expires or is revoked; a clip is a share with a range.
    const personShare = await alice.json(`/sessions/${sessionId}/share`, "POST", {
      mode: "person",
      grantee_email: malloryEmail,
    });
    check("sharing with a person succeeds", personShare.status === 201, `got ${personShare.status}`);
    const granted = await mallory.fetch(`/sessions/${sessionId}`);
    check("the named recipient can now read the session (A4)", granted.status === 200, `got ${granted.status}`);

    // A reader is not a writer. Everyone is admin of their own workspace, so a
    // role check against the caller's workspace let any recipient through.
    const idem = { headers: { "idempotency-key": `recipient-${stamp}` } };
    const recipientDelete = await mallory.fetch(`/sessions/${sessionId}`, { method: "DELETE" });
    check("a share recipient cannot delete the meeting", recipientDelete.status === 403, `got ${recipientDelete.status}`);
    const recipientSummary = await mallory.json(`/sessions/${sessionId}/summary`, "POST", { template: "general" }, idem);
    check("…or regenerate its summary", recipientSummary.status === 403, `got ${recipientSummary.status}`);
    const recipientRetry = await mallory.json(`/sessions/${sessionId}/retry`, "POST", {});
    check("…or send it back through the pipeline", recipientRetry.status === 403, `got ${recipientRetry.status}`);
    const recipientComplete = await mallory.json(`/sessions/${sessionId}/upload-complete`, "POST", {});
    check("…or replace its recording", recipientComplete.status === 403, `got ${recipientComplete.status}`);
    const survived = await alice.fetch(`/sessions/${sessionId}`);
    check("the owner's meeting is untouched", survived.body?.session?.status === "ready", `status ${survived.body?.session?.status}`);

    const link = await alice.json(`/sessions/${sessionId}/share`, "POST", { mode: "link", expires_in_hours: 1 });
    const token = String(link.body?.url ?? "").split("/s/")[1] ?? "";
    check(
      "a public link is created, with an expiry",
      link.status === 201 && !!link.body?.expires_at && /^[A-Za-z0-9_-]{16,}$/.test(token),
      JSON.stringify(link.body).slice(0, 160),
    );
    const anonView = await newClient().fetch(`/public/shares/${token}`);
    check(
      "anyone holding the link can view it, signed out",
      anonView.status === 200 && Array.isArray(anonView.body?.utterances) && anonView.body?.range === null,
      `got ${anonView.status}`,
    );

    const clip = await alice.json(`/sessions/${sessionId}/share`, "POST", {
      mode: "link",
      expires_in_hours: 1,
      range_start_ms: 0,
      range_end_ms: 4000,
      title: "clip",
    });
    const clipToken = String(clip.body?.url ?? "").split("/s/")[1] ?? "";
    check(
      "a clip share is created with its excerpt still to be cut",
      clip.status === 201 && clip.body?.clip_status === "pending",
      JSON.stringify(clip.body).slice(0, 160),
    );
    const clipView = await newClient().fetch(`/public/shares/${clipToken}`);
    check(
      "a clip carries its range, and only utterances inside it",
      clipView.status === 200 &&
        clipView.body?.range?.end_ms === 4000 &&
        (clipView.body?.utterances ?? []).every((u) => u.start_ms < 4000) &&
        clipView.body?.summary === null,
      JSON.stringify(clipView.body?.range),
    );
    // A ranged share is link-only and never grants the whole meeting: until the
    // excerpt exists there is no media to play, rather than the full recording.
    check(
      "a clip serves no media until its excerpt is ready",
      clipView.body?.clip_status !== "ready" ? clipView.body?.media_url === null : typeof clipView.body?.media_url === "string",
      `clip_status ${clipView.body?.clip_status}, media_url ${clipView.body?.media_url === null ? "null" : "set"}`,
    );
    const badRange = await alice.json(`/sessions/${sessionId}/share`, "POST", {
      mode: "link",
      range_start_ms: 5000,
      range_end_ms: 1000,
    });
    check("a clip that ends before it starts is refused", badRange.status === 422, `got ${badRange.status}`);

    const listed = await alice.fetch(`/sessions/${sessionId}/shares`);
    check("the owner sees the active shares", listed.status === 200 && (listed.body?.data?.length ?? 0) >= 3);
    const listedByRecipient = await mallory.fetch(`/sessions/${sessionId}/shares`);
    check(
      "a recipient does not get the list of who else received it",
      listedByRecipient.status === 200 && (listedByRecipient.body?.data?.length ?? -1) === 0,
      `got ${listedByRecipient.body?.data?.length}`,
    );

    const revoke = await alice.fetch(`/shares/${link.body?.share_id}`, { method: "DELETE" });
    check("a share can be revoked", revoke.status === 200, `got ${revoke.status}`);
    const afterRevoke = await newClient().fetch(`/public/shares/${token}`);
    check("a revoked link stops working at once", afterRevoke.status === 404, `got ${afterRevoke.status}`);
    const forged = await newClient().fetch(`/public/shares/${"x".repeat(43)}`);
    check("an unknown token is not found", forged.status === 404, `got ${forged.status}`);

    // Tidy up, and prove revocation ends a person's access too — the isolation
    // checks below depend on mallory being an outsider again.
    for (const s of (await alice.fetch(`/sessions/${sessionId}/shares`)).body?.data ?? []) {
      await alice.fetch(`/shares/${s.id}`, { method: "DELETE" });
    }
    const revokedPerson = await mallory.fetch(`/sessions/${sessionId}`);
    check("revoking a person share ends their access", revokedPerson.status === 404, `got ${revokedPerson.status}`);

    // --- Teams (FR-TEA-003/007/009) ------------------------------------------
    // A separate invitee, so mallory stays an outsider for the checks below.
    const carol = newClient();
    const carolEmail = `carol_${stamp}@example.test`;
    await signUpAndIn(carol, carolEmail, "correct-horse-battery", "Carol");

    const ws = await alice.fetch("/workspaces");
    check(
      "the personal workspace is listed, and active",
      ws.status === 200 && (ws.body?.data ?? []).some((w) => w.active && w.is_owner),
    );
    const members = await alice.fetch("/workspace/members");
    const seatLimit = members.body?.seat_limit ?? 1;
    const invite = await alice.json("/workspace/members", "POST", { email: carolEmail, role: "member" });
    if (seatLimit <= 1) {
      check("an invite past the seat limit is refused (FR-TEA-009)", invite.status === 409, `got ${invite.status}`);
    } else {
      check("an invite within the seat limit succeeds", invite.status === 201, `got ${invite.status}`);
      const pending = await carol.fetch("/workspace/invitations");
      const inv = pending.body?.data?.[0];
      check("the invitee sees the invitation", !!inv);
      const accepted = await carol.json(`/workspace/invitations/${inv?.id}/accept`, "POST", {});
      check("accepting joins the workspace", accepted.status === 200, `got ${accepted.status}`);
      const carolMe = await carol.fetch("/me");
      check(
        "the invitee now acts in the team workspace",
        carolMe.body?.workspace?.id === accepted.body?.workspace_id,
      );
    }
    const ownRow = (members.body?.data ?? [])[0];
    const noDecision = await alice.fetch(`/workspace/members/${ownRow?.id}`, { method: "DELETE" });
    check(
      "removing a member without deciding about their meetings is refused (FR-TEA-007)",
      noDecision.status === 422,
      `got ${noDecision.status}`,
    );

    // --- Export (FR-MTG-002) -------------------------------------------------
    // The worker used to write every format as plain text, so a .docx or .pdf
    // download was a text file under the wrong name.
    const exp = await alice.json(`/sessions/${sessionId}/export`, "POST", { format: "docx" });
    check("a DOCX export is accepted", exp.status === 202, `got ${exp.status}`);
    await drainWorker();
    const expStatus = (await alice.fetch(`/exports/${exp.body?.export_id}`)).body;
    check(
      "the DOCX export completes",
      expStatus?.status === "ready" && !!expStatus?.url,
      JSON.stringify(expStatus).slice(0, 160),
    );
    if (expStatus?.url) {
      const res = await fetch(new URL(expStatus.url, BASE));
      const bytes = Buffer.from(await res.arrayBuffer());
      check(
        "the file is a real Word document, not renamed text",
        res.ok && bytes.subarray(0, 2).toString("latin1") === "PK",
        `status ${res.status}, starts ${JSON.stringify(bytes.subarray(0, 4).toString("latin1"))}`,
      );
    }
    const pdf = await alice.json(`/sessions/${sessionId}/export`, "POST", { format: "pdf" });
    await drainWorker();
    const pdfStatus = (await alice.fetch(`/exports/${pdf.body?.export_id}`)).body;
    check(
      "a server-side PDF job is refused by name, not faked",
      pdfStatus?.status === "failed" && pdfStatus?.error_code === "use_print_view",
      JSON.stringify(pdfStatus).slice(0, 160),
    );

    // --- Platform: headers, webhooks, metrics (§19, §20) ---------------------
    const hdrs = (await newClient().fetch("/health")).headers;
    check(
      "security headers are sent",
      hdrs.get("x-content-type-options") === "nosniff" &&
        (hdrs.get("content-security-policy") ?? "").includes("frame-ancestors 'none'"),
      hdrs.get("content-security-policy") ?? "no CSP",
    );
    const wa = await newClient().fetch("/webhooks/whatsapp", { method: "POST", body: "{}" });
    check(
      "an unsigned WhatsApp webhook is refused (FR-DLV-023)",
      wa.status === 401 || wa.status === 503,
      `got ${wa.status}`,
    );
    const zm = await newClient().fetch("/webhooks/zoom", { method: "POST", body: "{}" });
    check(
      "an unsigned Zoom webhook is refused (FR-INT-014)",
      zm.status === 401 || zm.status === 503,
      `got ${zm.status}`,
    );
    const metricsAnon = await fetch(`${BASE}/metrics`);
    check("metrics are not public", metricsAnon.status === 401 || metricsAnon.status === 503, `got ${metricsAnon.status}`);
    if (CRON) {
      const m = await fetch(`${BASE}/metrics`, { headers: { authorization: `Bearer ${CRON}` } });
      const text = await m.text();
      check(
        "metrics render request latency and the §19.2 indicators",
        m.status === 200 &&
          text.includes("wiss_http_request_duration_ms_bucket") &&
          text.includes("wiss_pipeline_latency_p95_seconds"),
        `status ${m.status}`,
      );
    }

    const write = await mallory.json(`/sessions/${sessionId}`, "PATCH", { title: "stolen" });
    check("another tenant cannot rename it", write.status === 404, `got ${write.status}`);

    const list = await mallory.fetch("/sessions");
    check("their archive is empty", (list.body?.data?.length ?? 0) === 0);

    const utterances = await mallory.fetch(`/sessions/${sessionId}/utterances`);
    check("they cannot read its transcript", (utterances.body?.data?.length ?? 0) === 0);

    const ask = await mallory.json("/ask", "POST", { question: "What was discussed?" });
    check(
      "cross-meeting search returns nothing from another tenant",
      ask.status === 402 || ask.body?.found === false,
      JSON.stringify(ask.body).slice(0, 160),
    );
  }

  // -------------------------------------------------------------------------
  section("Two-step verification (§20)");
  {
    const anon = await newClient().fetch("/auth/mfa");
    check("the MFA status needs a session", anon.status === 401, `got ${anon.status}`);
    const status = await alice.fetch("/auth/mfa");
    check(
      "a new account has no second factor, and signs in at aal1",
      status.status === 200 && status.body?.enabled === false && status.body?.current_level === "aal1",
      JSON.stringify(status.body),
    );
    const badCode = await alice.json("/auth/mfa/verify", "POST", { factor_id: "x", code: "12" });
    check("a malformed code is refused before it reaches the provider", badCode.status === 422, `got ${badCode.status}`);
    const removeAtAal1 = await alice.fetch("/auth/mfa/00000000-0000-0000-0000-000000000000", { method: "DELETE" });
    check(
      "removing a factor needs a session that used one",
      removeAtAal1.status === 401 && removeAtAal1.body?.code === "mfa_required",
      `got ${removeAtAal1.status} ${removeAtAal1.body?.code}`,
    );

    // The enforcement itself: an account that has a factor, holding an aal1
    // token. Supabase cannot be made to hold a factor without an authenticator,
    // so the flag is set directly — it is what requirePrincipal reads.
    await db.query("update app.users set mfa_enabled = true where email = $1", [aliceEmail]);
    try {
      const me = await alice.fetch("/me");
      check(
        "an aal1 session on an account with a factor is refused",
        me.status === 401 && me.body?.code === "mfa_required",
        `got ${me.status} ${me.body?.code}`,
      );
      const write = await alice.json("/sessions/bulk", "POST", { ids: [sessionId], action: "favorite" });
      check("…on writes as well as reads", write.status === 401 && write.body?.code === "mfa_required", `got ${write.status}`);
      const stillReachable = await alice.fetch("/auth/mfa");
      check("…while the code step itself stays reachable", stillReachable.status === 200, `got ${stillReachable.status}`);
    } finally {
      await db.query("update app.users set mfa_enabled = false where email = $1", [aliceEmail]);
    }
    const back = await alice.fetch("/me");
    check("without the factor the same session works again", back.status === 200, `got ${back.status}`);
  }

  // -------------------------------------------------------------------------
  section("Organising the archive (FR-MTG-005/006/022, FR-TEA-005)");
  {
    const folder = await alice.json("/folders", "POST", { name: `Clients ${stamp}` });
    check("a folder is created", folder.status === 201 && !!folder.body?.id, `got ${folder.status}`);
    const dup = await alice.json("/folders", "POST", { name: `clients ${stamp}` });
    check(
      "folder names are unique, case-insensitively",
      dup.status === 409 && dup.body?.meta?.code === "folder_exists",
      `got ${dup.status}`,
    );

    const moved = await alice.json(`/sessions/${sessionId}`, "PATCH", { folder_id: folder.body?.id });
    check(
      "a meeting is filed in a folder",
      moved.status === 200 && moved.body?.folder_id === folder.body?.id,
      `got ${moved.status}`,
    );
    const inFolder = await alice.fetch(`/sessions?folder_id=${folder.body?.id}`);
    check("the folder view lists it", (inFolder.body?.data ?? []).some((s) => s.id === sessionId));
    const listedFolder = ((await alice.fetch("/folders")).body?.data ?? []).find((f) => f.id === folder.body?.id);
    check(
      "the folder counts it, and its creator can manage it",
      listedFolder?.session_count === 1 && listedFolder?.can_manage === true,
      JSON.stringify(listedFolder),
    );

    // The A3 leak: filing into another tenant's folder would hand the meeting to
    // that folder's grantees.
    const foreign = await mallory.json("/folders", "POST", { name: `Mallory ${stamp}` });
    const smuggle = await alice.json(`/sessions/${sessionId}`, "PATCH", { folder_id: foreign.body?.id });
    check("a meeting cannot be filed in another tenant's folder", smuggle.status === 422, `got ${smuggle.status}`);

    const tagged = await alice.json(`/sessions/${sessionId}/tags`, "PUT", { tags: ["#Sales ", "sales", "Q3"] });
    check(
      "tags are normalised and de-duplicated",
      JSON.stringify(tagged.body?.tags) === JSON.stringify(["q3", "sales"]),
      JSON.stringify(tagged.body),
    );
    const byTag = await alice.fetch("/sessions?tag=Sales");
    check(
      "the tag filter finds it, however the tag is spelled",
      (byTag.body?.data ?? []).some((s) => s.id === sessionId && s.tags?.includes("sales")),
    );
    const tagList = await alice.fetch("/tags");
    check("the workspace's tags are listed", (tagList.body?.data ?? []).some((t) => t.tag === "sales"));
    const strangerTag = await mallory.json(`/sessions/${sessionId}/tags`, "PUT", { tags: ["x"] });
    check("a stranger cannot tag the meeting", strangerTag.status === 404, `got ${strangerTag.status}`);

    const fav = await alice.json(`/sessions/${sessionId}/favorite`, "PUT", {});
    const favs = await alice.fetch("/sessions?favorite=1");
    check(
      "a meeting can be marked a favourite",
      fav.status === 200 && (favs.body?.data ?? []).some((s) => s.id === sessionId && s.is_favorite),
    );
    const strangerFav = await mallory.json(`/sessions/${sessionId}/favorite`, "PUT", {});
    check("a stranger cannot favourite a meeting they cannot read", strangerFav.status === 404, `got ${strangerFav.status}`);
    const malloryFavs = await mallory.fetch("/sessions?favorite=1");
    check("favourites are per person", (malloryFavs.body?.data ?? []).length === 0);

    const comment = await alice.json(`/sessions/${sessionId}/comments`, "POST", {
      at_ms: 1500,
      body: "check the pricing here",
    });
    check(
      "a comment is anchored to a moment",
      comment.status === 201 && comment.body?.at_ms === 1500,
      `got ${comment.status}`,
    );
    const comments = await alice.fetch(`/sessions/${sessionId}/comments`);
    check("comments are listed", comments.body?.data?.[0]?.body === "check the pricing here");
    const strangerComments = await mallory.fetch(`/sessions/${sessionId}/comments`);
    check("a stranger cannot read the comments", strangerComments.status === 404, `got ${strangerComments.status}`);
    const strangerComment = await mallory.json(`/sessions/${sessionId}/comments`, "POST", { at_ms: 0, body: "x" });
    check("a stranger cannot comment", strangerComment.status === 404, `got ${strangerComment.status}`);
    const withCount = await alice.fetch(`/sessions?folder_id=${folder.body?.id}`);
    check(
      "the archive row counts comments",
      withCount.body?.data?.find((s) => s.id === sessionId)?.comment_count === 1,
    );

    const ghost = sessionId.slice(0, -1) + (sessionId.endsWith("0") ? "1" : "0");
    const bulk = await alice.json("/sessions/bulk", "POST", { ids: [sessionId, ghost], action: "untag", tag: "q3" });
    check(
      "a bulk action reports what it skipped",
      JSON.stringify(bulk.body?.done) === JSON.stringify([sessionId]) &&
        JSON.stringify(bulk.body?.skipped) === JSON.stringify([ghost]),
      JSON.stringify(bulk.body),
    );
    const strangerBulk = await mallory.json("/sessions/bulk", "POST", { ids: [sessionId], action: "delete" });
    check(
      "a stranger's bulk delete touches nothing",
      strangerBulk.status === 200 && (strangerBulk.body?.done ?? ["x"]).length === 0,
      JSON.stringify(strangerBulk.body),
    );
    const stillThere = await alice.fetch(`/sessions/${sessionId}`);
    check(
      "the meeting survived it, with its tags and favourite",
      stillThere.status === 200 &&
        JSON.stringify(stillThere.body?.session?.tags) === JSON.stringify(["sales"]) &&
        stillThere.body?.session?.is_favorite === true,
      `got ${stillThere.status}`,
    );

    const removedComment = await alice.fetch(`/comments/${comment.body?.id}`, { method: "DELETE" });
    check("a comment can be removed by its author", removedComment.status === 200, `got ${removedComment.status}`);

    const dropFolder = await alice.fetch(`/folders/${folder.body?.id}`, { method: "DELETE" });
    check(
      "deleting a folder unfiles its meetings",
      dropFolder.status === 200 && dropFolder.body?.sessions_unfiled === 1,
      JSON.stringify(dropFolder.body),
    );
    const unfiled = await alice.fetch("/sessions?folder_id=none");
    check("…which stay in the archive", (unfiled.body?.data ?? []).some((s) => s.id === sessionId));
  }

  // -------------------------------------------------------------------------
  section("Live transcript and assistant (FR-CAP-024, FR-RTA-001–010)");
  {
    const [ws] = (
      await db.query(
        "select w.id, w.plan_code from app.workspaces w join app.users u on u.id = w.owner_user_id where u.email = $1",
        [aliceEmail],
      )
    ).rows;
    const reserved = await alice.json("/sessions/record", "POST", { title: "live", language: "he" });
    const liveId = reserved.body?.session_id;
    check("a browser recording is reserved when it starts", reserved.status === 201 && !!liveId, `got ${reserved.status}`);
    const slice = (at) =>
      alice.fetch(`/sessions/${liveId}/live?offset_ms=${at}`, {
        method: "POST",
        body: Buffer.alloc(20_000, 1),
        headers: { "content-type": "audio/webm" },
      });

    const onTrial = await slice(0);
    check("the live transcript is a plan feature", onTrial.body?.code === "plan_required", `got ${onTrial.status} ${onTrial.body?.code}`);

    // The assistant is a Pro feature; the plan is switched for this section and
    // put back, since the billing checks below assert it never changed.
    await db.query("update app.workspaces set plan_code = 'pro' where id = $1", [ws.id]);
    try {
      const live = await slice(30_000);
      check(
        "a slice comes back as text, on the recording's clock",
        live.status === 200 && (live.body?.segments?.length ?? 0) > 0 && live.body.segments[0].start_ms >= 30_000,
        `got ${live.status} ${JSON.stringify(live.body).slice(0, 120)}`,
      );
      const notAudio = await alice.fetch(`/sessions/${liveId}/live`, {
        method: "POST",
        body: "hello",
        headers: { "content-type": "text/plain" },
      });
      check("only audio is accepted", notAudio.status === 422, `got ${notAudio.status}`);
      const stranger = await mallory.fetch(`/sessions/${liveId}/live`, {
        method: "POST",
        body: Buffer.alloc(20_000, 1),
        headers: { "content-type": "audio/webm" },
      });
      check("nobody else can stream into it", stranger.status === 404, `got ${stranger.status}`);

      const quiet = await alice.json("/assistant/suggest", "POST", {
        session_id: liveId,
        window: "[00:05] שלום לכולם\n[00:09] נתחיל בסקירה קצרה",
      });
      check("with nothing to react to, the assistant stays silent", quiet.status === 200 && quiet.body?.should_suggest === false, JSON.stringify(quiet.body));
      const pricing = await alice.json("/assistant/suggest", "POST", {
        session_id: liveId,
        window: "[00:12] מה המחיר לשנה אם נצטרף עכשיו?",
      });
      check(
        "pricing raised brings a suggestion, with the reason for it",
        pricing.body?.should_suggest === true && pricing.body?.trigger === "pricing_raised" && !!pricing.body?.rationale,
        JSON.stringify(pricing.body),
      );
      const help = await alice.json("/assistant/suggest", "POST", {
        session_id: liveId,
        window: "[00:20] טוב, אז איפה אנחנו עומדים",
        force: true,
      });
      check("\"help me now\" always answers", help.body?.should_suggest === true && help.body?.trigger === "manual", JSON.stringify(help.body));
      const recap = await alice.json("/assistant/recap", "POST", {
        session_id: liveId,
        window: "[00:05] סיכמנו את הרבעון\n[00:40] נשלח הצעת מחיר עד יום חמישי",
      });
      check("\"summarise so far\" returns points", recap.status === 200 && (recap.body?.points?.length ?? 0) > 0, JSON.stringify(recap.body));
      const rated = await alice.json(`/assistant/suggestions/${pricing.body?.id}/feedback`, "POST", { feedback: 1 });
      check("a suggestion can be rated", rated.status === 200, `got ${rated.status}`);
    } finally {
      await db.query("update app.workspaces set plan_code = $2 where id = $1", [ws.id, ws.plan_code]);
      await alice.fetch(`/sessions/${liveId}`, { method: "DELETE" });
    }
  }

  // -------------------------------------------------------------------------
  section("Retrieval and honest failure (§11.3)");
  {
    await drainWorker(6);
    // The stub transcript says "מבחינת התמחור, אנחנו צריכים תשובה עד סוף החודש":
    // a question sharing its content word must be answered from it.
    const answer = await alice.json(`/sessions/${sessionId}/chat`, "POST", {
      message: "מה נאמר על התמחור?",
    });
    check("session chat answers", answer.status === 200, JSON.stringify(answer.body).slice(0, 160));
    check("a question the transcript covers is found", answer.body?.found === true, JSON.stringify(answer.body).slice(0, 200));
    check("the answer carries citations", (answer.body?.citations?.length ?? 0) > 0);
    check(
      "every citation points into this meeting",
      (answer.body?.citations ?? []).length > 0 && (answer.body?.citations ?? []).every((c) => c.session_id === sessionId),
      JSON.stringify(answer.body?.citations ?? []).slice(0, 200),
    );

    // §11.3: a question nothing answers is said to be unanswered, with what was searched.
    const unrelated = await alice.json(`/sessions/${sessionId}/chat`, "POST", {
      message: "מה מזג האוויר בטוקיו?",
    });
    check("an unrelated question is not found", unrelated.status === 200 && unrelated.body?.found === false, JSON.stringify(unrelated.body).slice(0, 200));
    check("…and names how many meetings were searched", (unrelated.body?.searched?.sessions ?? 0) >= 1);
    check(
      "…and the date range searched",
      !!unrelated.body?.searched?.from && !!unrelated.body?.searched?.to,
      JSON.stringify(unrelated.body?.searched),
    );
  }

  // -------------------------------------------------------------------------
  section("Transcript edits and regeneration (§10.5)");
  {
    const transcript = await alice.fetch(`/sessions/${sessionId}/utterances`);
    const first = transcript.body.data[0];
    const edit = await alice.json(`/utterances/${first.id}`, "PATCH", { text: "טקסט מתוקן ידנית" });
    check("an utterance can be edited", edit.status === 200);
    check("the summary is flagged stale", edit.body?.summary_stale === true);

    const after = await alice.fetch(`/sessions/${sessionId}/utterances`);
    const edited = after.body.data.find((u) => u.id === first.id);
    check("the recogniser's original is preserved", edited?.text_original === first.text);
    check("the edit is attributed", !!edited?.edited_at);

    const before = await alice.fetch(`/sessions/${sessionId}`);
    const priorVersion = before.body.summary.version;
    await alice.json(`/sessions/${sessionId}/summary`, "POST", { template: "sales" });
    const regenerated = await waitForStatus(alice, sessionId, ["ready"]);
    check(
      "regeneration writes a new version rather than overwriting",
      regenerated?.summary?.version === priorVersion + 1,
      `${priorVersion} -> ${regenerated?.summary?.version}`,
    );
    check("the prior version is retained", (regenerated?.summary_versions?.length ?? 0) >= 2);
  }

  // -------------------------------------------------------------------------
  section("Idempotency (§16.1)");
  {
    const key = `test-${stamp}`;
    const first = await alice.json(
      "/sessions/upload",
      "POST",
      { filename: "idem.m4a", bytes: 1000, mime: "audio/mp4" },
      { headers: { "idempotency-key": key, "content-type": "application/json" } },
    );
    const replay = await alice.json(
      "/sessions/upload",
      "POST",
      { filename: "idem.m4a", bytes: 1000, mime: "audio/mp4" },
      { headers: { "idempotency-key": key, "content-type": "application/json" } },
    );
    check("a replayed key returns the original response", first.body?.session_id === replay.body?.session_id);
    check("and does not create a second session", first.status === replay.status);
    check("a replay says it is one", replay.headers.get("idempotent-replayed") === "true");

    // The fingerprint covers the body: the same key with a different request is
    // a client bug, surfaced rather than answered with the wrong response.
    const other = await alice.json(
      "/sessions/upload",
      "POST",
      { filename: "different.m4a", bytes: 2000, mime: "audio/mp4" },
      { headers: { "idempotency-key": key, "content-type": "application/json" } },
    );
    check(
      "the same key with a different body is refused",
      other.status === 422 && other.body?.code === "idempotency_mismatch",
      `got ${other.status} ${other.body?.code}`,
    );

    // Honoured by default on every mutating endpoint, not only the ones that opted in.
    const profileKey = `profile-${stamp}`;
    const p1 = await alice.json("/profile", "PATCH", { display_name: "Alice" }, {
      headers: { "idempotency-key": profileKey, "content-type": "application/json" },
    });
    const p2 = await alice.json("/profile", "PATCH", { display_name: "Alice" }, {
      headers: { "idempotency-key": profileKey, "content-type": "application/json" },
    });
    check(
      "an endpoint that never opted in replays too",
      p1.status < 300 && p2.status === p1.status && p2.headers.get("idempotent-replayed") === "true",
      `got ${p1.status} then ${p2.status}`,
    );
  }

  // -------------------------------------------------------------------------
  section("Rate limits (NFR-035)");
  {
    const res = await alice.fetch("/sessions");
    check(
      "responses carry RateLimit headers",
      !!res.headers.get("ratelimit-limit") && !!res.headers.get("ratelimit-remaining") && !!res.headers.get("ratelimit-reset"),
    );
    const standard = Number(res.headers.get("ratelimit-limit"));

    // The AI bucket is advertised on a real AI request, whatever its outcome.
    const ai = await alice.json("/ask", "POST", { question: "מה הוחלט בפגישה?" });
    const aiLimit = Number(ai.headers.get("ratelimit-limit"));
    check("the AI bucket is tighter than the standard one", aiLimit > 0 && aiLimit < standard, `ai ${aiLimit}, standard ${standard}`);

    const pub = await fetch(`${BASE}/plans`);
    check("public endpoints carry RateLimit headers too", !!pub.headers.get("ratelimit-limit"));

    // The auth bucket, per email. The counter lives in Postgres, so this holds
    // across instances; the per-address counter is looser, so the email one
    // is what refuses first.
    const target = `ratelimit_${stamp}@example.test`;
    const stranger = newClient();
    let refused = null;
    let attempts = 0;
    for (let i = 0; i < 15 && !refused; i++) {
      attempts++;
      const r = await stranger.json("/auth/login", "POST", { email: target, password: "definitely-not-it-1" });
      if (r.status === 429) refused = r;
    }
    check("repeated sign-in attempts for one address are refused", !!refused, `no 429 after ${attempts} attempts`);
    check("the refusal says when to retry", Number(refused?.headers.get("retry-after")) > 0);
    check("the refusal is a problem document", refused?.body?.code === "rate_limited");
    check("…and still carries RateLimit headers", refused?.headers.get("ratelimit-remaining") === "0");
    const unrelated = await stranger.json("/auth/login", "POST", { email: `other_${stamp}@example.test`, password: "x-not-it-000" });
    check("another address is not refused with it", unrelated.status !== 429, `got ${unrelated.status}`);
  }

  // -------------------------------------------------------------------------
  section("Operations (§17.4, §21)");
  {
    const anon = await fetch(`${BASE}/jobs/dead`);
    check("dead letters need the operator credential", anon.status === 401, `got ${anon.status}`);
    const dead = await fetch(`${BASE}/jobs/dead`, { headers: { authorization: `Bearer ${CRON}` } });
    const deadBody = await dead.json().catch(() => null);
    check("the operator can list dead letters", dead.status === 200 && Array.isArray(deadBody?.data), `got ${dead.status}`);
    const replay = await fetch(`${BASE}/jobs/replay`, {
      method: "POST",
      headers: { authorization: `Bearer ${CRON}`, "content-type": "application/json" },
      body: JSON.stringify({ ids: [2147480000] }),
    });
    const replayBody = await replay.json().catch(() => null);
    check(
      "replaying an unknown dead letter reports it, rather than failing",
      replay.status === 200 && replayBody?.not_found?.includes(2147480000),
      `got ${replay.status}`,
    );

    const retention = await alice.fetch("/privacy/retention");
    check("retention is readable", retention.status === 200 && "media_retention_days" in (retention.body ?? {}), `got ${retention.status}`);
    const bad = await alice.json("/privacy/retention", "PUT", { media_retention_days: 45 });
    check("only the four retention periods are accepted", bad.status === 422, `got ${bad.status}`);
    const set30 = await alice.json("/privacy/retention", "PUT", { media_retention_days: 30 });
    check("an admin can set media retention", set30.status === 200 && set30.body?.media_retention_days === 30, `got ${set30.status}`);
    const reset = await alice.json("/privacy/retention", "PUT", { media_retention_days: null });
    check("…and set it back to never", reset.status === 200 && reset.body?.media_retention_days === null);
    const outsider = await mallory.json("/privacy/retention", "PUT", { media_retention_days: 30 });
    check("the setting is per workspace — an outsider changes only their own", outsider.status === 200 || outsider.status === 403);
  }

  // -------------------------------------------------------------------------
  section("Deletion and the purge cascade (§21.2)");
  {
    const del = await alice.fetch(`/sessions/${sessionId}`, { method: "DELETE" });
    check("a session soft-deletes", del.status === 200 && del.body?.purge_after_hours === 24);
    const read = await alice.fetch(`/sessions/${sessionId}`);
    check("it leaves the readable set immediately", read.status === 404, `got ${read.status}`);

    // C16: past the grace window the purge destroys every row the session
    // owns — the partitioned utterances included, which have no foreign key to
    // cascade through — and keeps the delivery records, detached.
    const before = await db.query(
      `select (select count(*)::int from app.utterances where session_id = $1) as utterances,
              (select count(*)::int from app.deliveries where session_id = $1) as deliveries`,
      [sessionId],
    );
    await db.query("update app.sessions set purge_after = now() - interval '1 minute' where id = $1", [sessionId]);
    await db.query(
      `insert into jobs.queue (queue, payload, idempotency_key)
       values ('maintenance.purge', '{}', $1) on conflict do nothing`,
      [`test-purge-${stamp}`],
    );
    await drainWorker(6);
    const after = await db.query(
      `select (select count(*)::int from app.sessions where id = $1) as sessions,
              (select count(*)::int from app.utterances where session_id = $1) as utterances,
              (select count(*)::int from app.summaries where session_id = $1) as summaries,
              (select count(*)::int from app.embeddings where session_id = $1) as embeddings,
              (select count(*)::int from app.audit_log where target_id = $1 and action = 'session.purged') as purged_audit`,
      [sessionId],
    );
    const a = after.rows[0];
    check("the purge removes the session", a.sessions === 0);
    check(
      "…and its transcript, summary and embeddings",
      a.utterances === 0 && a.summaries === 0 && a.embeddings === 0,
      JSON.stringify(a),
    );
    check("the purge is audited", a.purged_audit === 1);
    check("the session had a transcript to purge", before.rows[0].utterances > 0, JSON.stringify(before.rows[0]));
  }

  // -------------------------------------------------------------------------
  section("Billing safety");
  {
    // Spec §14: the terms are accepted before checkout — enforced server-side.
    const noTerms = await alice.json("/billing/checkout", "POST", { plan_code: "pro", interval: "monthly" });
    check("checkout without accepting the terms is refused", noTerms.status === 422, `got ${noTerms.status}`);

    // FR-BIL-012/013/015 on an account that has never paid: clean answers,
    // not errors from a provider that was never involved.
    const sub = await alice.fetch("/billing/subscription");
    check(
      "a trial account has no subscription",
      sub.status === 200 && sub.body?.subscription === null,
      JSON.stringify(sub.body).slice(0, 120),
    );
    const cancelNone = await alice.json("/billing/cancel", "POST", {});
    check("cancelling with no subscription is a clean 404", cancelNone.status === 404, `got ${cancelNone.status}`);
    const portal = await alice.json("/billing/portal", "POST", {});
    check("the billing portal needs a billing account first", portal.status === 409, `got ${portal.status}`);
    const invoices = await alice.fetch("/billing/invoices");
    check(
      "the invoice list is empty before any payment",
      invoices.status === 200 && Array.isArray(invoices.body?.data) && invoices.body.data.length === 0,
      `got ${invoices.status}`,
    );

    const res = await alice.json("/billing/checkout", "POST", { plan_code: "business" });
    check(
      "checkout cannot change the plan directly",
      res.status !== 200 || !res.body?.user,
      JSON.stringify(res.body).slice(0, 160),
    );
    const me = await alice.fetch("/me");
    check("the plan is unchanged after a checkout attempt", me.body?.workspace?.plan_code === "trial");
  }
} catch (err) {
  failed++;
  console.error("\n  ERROR", err.stack ?? err.message, "\n");
}

await db.end().catch(() => {});

console.log(`\n${passed} passed, ${failed} failed`);
if (failures.length) console.log(`failed: ${failures.join(", ")}`);
process.exit(failed ? 1 : 0);
