/**
 * Contract: meeting sharing (FR-MTG-005) — the parts of it the database
 * cannot enforce on its own.
 *
 *   - the public link and the embed (GET /public/shares/:token) send exactly
 *     what the meeting's view level allows, and a general link only while the
 *     meeting is on `link` access;
 *   - adding people makes one grant and one invitation per new address, and
 *     nothing for an address that already has access;
 *   - the invitation is sent once per grant, to the right place, and not at
 *     all when the grant ended, the address is suppressed, or its owner
 *     switched these emails off;
 *   - the meeting chat and cross-meeting Ask refuse or skip meetings shared
 *     below the transcript.
 *
 * Who can read which rows at which level is the database's job and is tested
 * against a real one (scripts/test-rls.mjs, case 11b). Every pool is replaced
 * here, so nothing touches a database.
 */
// Configuration before the modules read it — must stay the first import.
import "./env/sharing";
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Pool } from "pg";
import type { Principal } from "../../src/lib/server/auth";
import { GET_publicShare, sharePeople } from "../../src/lib/server/api/shares";
import { sendShareInvite } from "../../src/lib/server/workers/shareInvite";
import { answerInSession, answerQuestion } from "../../src/lib/server/retrieval";
import { ProblemError } from "../../src/lib/server/problem";
import { hashToken } from "../../src/lib/server/crypto";
import { fixture, jsonBody, withFetch } from "./harness";

const OWNER = "01M4X1D5RZDAYEF6FCGC30ZP01";
const WORKSPACE = "01M4X1D5RZDAYEF6FCGC30ZP02";
const SESSION = "01M4X1D5RZDAYEF6FCGC30ZP03";
const SHARE = "01M4X1D5RZDAYEF6FCGC30ZP04";
const DANA = "01M4X1D5RZDAYEF6FCGC30ZP05";
const TOKEN = "a".repeat(64);
const RESEND = "https://api.resend.com/emails";

const principal: Principal = {
  userId: OWNER, workspaceId: WORKSPACE, role: "admin", email: "owner@example.com",
  planCode: "pro", aal: "aal1", mfaEnabled: false,
};

type Answer = { rows?: unknown[]; rowCount?: number };

/** Both pools answered by `answer`; any statement it does not expect fails the test. */
async function withDb(answer: (sql: string, params: readonly unknown[]) => Answer, run: () => Promise<void>) {
  const pools = (globalThis as typeof globalThis & { __wissPools: { api: Pool | null; service: Pool | null } }).__wissPools;
  const before = { ...pools };
  const unexpected: string[] = [];
  const pool = {
    async connect() {
      return {
        release() {},
        async query(sql: string, params: readonly unknown[] = []) {
          if (/^(begin|commit|rollback)/i.test(sql.trim())) return { rows: [], rowCount: 0 };
          // The shared rate limiter and the audit log are not under test.
          if (sql.includes("app.rate_limit_hit") || sql.includes("insert into app.audit_log")) return { rows: [], rowCount: 1 };
          try {
            const r = answer(sql, params);
            return { rows: r.rows ?? [], rowCount: r.rowCount ?? r.rows?.length ?? 0 };
          } catch (err) {
            unexpected.push(sql);
            throw err;
          }
        },
      };
    },
  } as unknown as Pool;
  pools.api = pool;
  pools.service = pool;
  try {
    await run();
  } finally {
    Object.assign(pools, before);
    assert.deepEqual(unexpected, [], "unexpected database operations");
  }
}

// ---------------------------------------------------------------------------
// The public link and the embed
// ---------------------------------------------------------------------------
function publicMeeting(view: string, opts: { access?: string; general?: boolean; clip?: boolean } = {}) {
  const touched = { utterances: 0, participants: 0 };
  const answer = (sql: string, params: readonly unknown[]): Answer => {
    if (sql.includes("from app.session_shares") && sql.includes("public_token_hash = $1")) {
      assert.equal(params[0], hashToken(TOKEN), "the token is compared by its hash");
      return {
        rows: [{
          id: SHARE, session_id: SESSION, workspace_id: WORKSPACE,
          range_start_ms: opts.clip ? 0 : null, range_end_ms: opts.clip ? 2000 : null,
          title: null, expires_at: null, clip_status: opts.clip ? "ready" : null,
          clip_key: opts.clip ? "clips/x.webm" : null, clip_mime: opts.clip ? "audio/webm" : null,
          general_link: !!opts.general,
        }],
      };
    }
    if (sql.includes("from app.sessions")) {
      return {
        rows: [{
          title: "Pricing review", started_at: new Date("2026-10-01T09:00:00Z"), language: "en",
          media_key: "raw/meeting.webm", playback_key: null, has_video: false,
          share_access: opts.access ?? "link", share_view: view,
        }],
      };
    }
    if (sql.includes("from app.utterances")) {
      touched.utterances++;
      return { rows: [{ id: "u1", speaker_label: "A", start_ms: 0, end_ms: 1000, text: "The price stays." }] };
    }
    if (sql.includes("from app.participants")) {
      touched.participants++;
      return { rows: [{ speaker_label: "A", display_name: "Dana" }] };
    }
    if (sql.includes("from app.summaries")) {
      return { rows: [{ overview: "Pricing held.", key_points: [], decisions: [], open_questions: [], sections: null, template: "general" }] };
    }
    if (sql.includes("from app.action_items")) {
      return { rows: [{ text: "Send the deck", owner: "Dana", due_date: null, status: "open" }] };
    }
    throw new Error(`unexpected: ${sql}`);
  };
  return { answer, touched };
}

async function openPublic(): Promise<Response> {
  return GET_publicShare(new Request(`https://app.wiss.test/api/v1/public/shares/${TOKEN}`), {
    params: Promise.resolve({ token: TOKEN }),
  });
}

test("a summary-level link sends the summary and action items, and neither the transcript nor the recording", async () => {
  const db = publicMeeting("summary");
  await withDb(db.answer, async () => {
    const res = await openPublic();
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.view, "summary");
    assert.equal(body.summary.overview, "Pricing held.");
    assert.equal(body.actions.length, 1);
    assert.deepEqual(body.utterances, []);
    assert.deepEqual(body.participants, []);
    assert.equal(body.media_url, null);
  });
  assert.equal(db.touched.utterances, 0, "the transcript is not even read");
});

test("a transcript-level link adds the transcript, still without the recording", async () => {
  const db = publicMeeting("transcript");
  await withDb(db.answer, async () => {
    const body = await (await openPublic()).json();
    assert.equal(body.view, "transcript");
    assert.equal(body.utterances.length, 1);
    assert.equal(body.participants[0].display_name, "Dana");
    assert.equal(body.media_url, null);
  });
});

test("a full link also signs the recording", async () => {
  const db = publicMeeting("full");
  await withDb(db.answer, async () => {
    const body = await (await openPublic()).json();
    assert.equal(body.view, "full");
    assert.match(body.media_url, /^https:\/\/app\.wiss\.test\/api\/v1\/media\/media-raw\/raw\/meeting\.webm\?exp=/);
  });
});

test("a clip follows the view level too: its text at 'transcript', its excerpt only at 'full'", async () => {
  for (const [view, text, media] of [["transcript", 1, false], ["full", 1, true]] as const) {
    const db = publicMeeting(view, { clip: true });
    await withDb(db.answer, async () => {
      const body = await (await openPublic()).json();
      assert.equal(body.utterances.length, text);
      assert.equal(!!body.media_url, media, `${view}: the excerpt`);
      assert.equal(body.summary, null, "a clip is not the meeting's summary");
    });
  }
});

test("the general link works only while the meeting is on link access", async () => {
  for (const access of ["restricted", "workspace"]) {
    const db = publicMeeting("full", { general: true, access });
    await withDb(db.answer, async () => {
      assert.equal((await openPublic()).status, 404, access);
    });
  }
  const db = publicMeeting("full", { general: true, access: "link" });
  await withDb(db.answer, async () => {
    assert.equal((await openPublic()).status, 200);
  });
});

// ---------------------------------------------------------------------------
// Adding people
// ---------------------------------------------------------------------------
test("adding people grants each new address once and queues one invitation per grant", async () => {
  const shares: { id: string; email: string; user: string | null }[] = [];
  const jobs: { queue: string; payload: Record<string, unknown>; key: string }[] = [];
  const notifications: string[] = [];
  const answer = (sql: string, params: readonly unknown[]): Answer => {
    if (sql.includes("from app.sessions") && sql.includes("writable_session_ids")) {
      return {
        rows: [{
          id: SESSION, workspace_id: WORKSPACE, title: "Pricing review", owner_user_id: OWNER, duration_seconds: 60,
          has_media: true, writable: true, share_access: "restricted", share_view: "transcript", happened: new Date(),
        }],
      };
    }
    if (sql.includes("from app.users where email = any")) {
      const asked = params[0] as string[];
      return {
        rows: [
          ...(asked.includes("dana@example.com") ? [{ id: DANA, email: "dana@example.com" }] : []),
          ...(asked.includes("owner@example.com") ? [{ id: OWNER, email: "owner@example.com" }] : []),
        ],
      };
    }
    if (sql.includes("from app.session_shares x") && sql.includes("left join app.users u")) {
      return { rows: shares.map((s) => ({ email: s.email })) };
    }
    if (sql.includes("insert into app.session_shares")) {
      const id = `01M4X1D5RZDAYEF6FCGC30ZQ${String(shares.length).padStart(2, "0")}`;
      shares.push({ id, email: String(params[3]), user: (params[2] as string | null) ?? null });
      return { rows: [{ id }] };
    }
    if (sql.includes("insert into jobs.queue")) {
      jobs.push({ queue: String(params[0]), payload: JSON.parse(String(params[1])), key: String(params[2]) });
      return { rowCount: 1 };
    }
    // notify(): the recipient's preferences, then the in-app row. Its email is the invitation's.
    if (sql.includes("notification_prefs as prefs")) return { rows: [{ deleted: false, prefs: null }] };
    if (sql.includes("insert into app.notifications")) {
      notifications.push(String(params[0]));
      return { rows: [{ id: "01M4X1D5RZDAYEF6FCGC30ZR00" }] };
    }
    throw new Error(`unexpected: ${sql}`);
  };

  await withDb(answer, async () => {
    const first = await sharePeople(principal, SESSION, ["dana@example.com", "guest@outside.test", "owner@example.com"]);
    assert.deepEqual(first.added.map((a) => [a.email, a.status, a.has_account]), [
      ["dana@example.com", "added", true],
      ["guest@outside.test", "added", false],
      ["owner@example.com", "owner", true],
    ]);
    assert.equal(first.notified, true);

    // The same people again: already in, so no grant and no email.
    const again = await sharePeople(principal, SESSION, ["dana@example.com", "guest@outside.test"]);
    assert.deepEqual(again.added.map((a) => a.status), ["existing", "existing"]);
    assert.equal(again.notified, false);
  });

  assert.deepEqual(shares.map((s) => [s.email, s.user]), [
    ["dana@example.com", DANA],
    ["guest@outside.test", null],
  ]);
  assert.equal(jobs.length, 2, "one invitation per grant");
  for (const [i, job] of jobs.entries()) {
    assert.equal(job.queue, "deliver.email");
    assert.deepEqual(job.payload, { kind: "share_invite", share_id: shares[i].id });
    assert.equal(job.key, `deliver.email|share_invite|${shares[i].id}`, "deduplicated by the grant");
  }
  assert.deepEqual(notifications, [DANA], "in the app, for the one with an account");
});

test("only the owner or an admin of the meeting's workspace adds people", async () => {
  const answer = (sql: string): Answer => {
    if (sql.includes("from app.sessions")) {
      return {
        rows: [{
          id: SESSION, workspace_id: WORKSPACE, title: "x", owner_user_id: DANA, duration_seconds: 60, has_media: false,
          writable: false, share_access: "workspace", share_view: "full", happened: new Date(),
        }],
      };
    }
    throw new Error(`unexpected: ${sql}`);
  };
  await withDb(answer, async () => {
    await assert.rejects(
      sharePeople({ ...principal, role: "member" }, SESSION, ["guest@outside.test"]),
      (err: unknown) => err instanceof ProblemError && err.status === 403,
    );
  });
});

// ---------------------------------------------------------------------------
// The invitation
// ---------------------------------------------------------------------------
function inviteRow(overrides: Record<string, unknown> = {}) {
  return {
    session_id: SESSION, live: true, title: "Pricing review", share_view: "transcript", sharer: "Noa Levi",
    grantee_email: "guest@outside.test", user_id: null, user_email: null, ui_locale: null, prefs: null, suppressed: false,
    ...overrides,
  };
}

test("an invitation to an address without an account leads to sign-up, once per grant", async () => {
  await withDb(() => ({ rows: [inviteRow()] }), async () => {
    await withFetch([{ method: "POST", url: RESEND, response: { json: fixture("resend", "email-sent") } }], async (mock) => {
      const result = await sendShareInvite({ kind: "share_invite", share_id: SHARE });
      assert.equal((result as { share_id: string }).share_id, SHARE);
      assert.equal(mock.calls.length, 1);
      const call = mock.calls[0];
      assert.equal(call.headers["idempotency-key"], `share_invite:${SHARE}`, "the provider drops a repeat of the same grant");
      const body = jsonBody<{ to: string[]; subject: string; html: string; text: string; headers?: Record<string, string> }>(call);
      assert.deepEqual(body.to, ["guest@outside.test"]);
      assert.match(body.subject, /Noa Levi/);
      assert.match(body.text, /Pricing review/);
      assert.match(body.text, /https:\/\/app\.wiss\.test\/register\?next=%2Fmeetings%2F01M4X1D5RZDAYEF6FCGC30ZP03/);
      assert.equal(body.headers?.["List-Unsubscribe"], undefined, "not a subscription");
    });
  });
});

test("an invitation to an account holder opens the meeting, in their language, and says what they can see", async () => {
  await withDb(
    () => ({ rows: [inviteRow({ user_id: DANA, user_email: "dana@example.com", ui_locale: "en", share_view: "summary" })] }),
    async () => {
      await withFetch([{ method: "POST", url: RESEND, response: { json: fixture("resend", "email-sent") } }], async (mock) => {
        await sendShareInvite({ kind: "share_invite", share_id: SHARE });
        const body = jsonBody<{ to: string[]; subject: string; text: string }>(mock.calls[0]);
        assert.deepEqual(body.to, ["dana@example.com"]);
        assert.equal(body.subject, "Noa Levi shared a meeting with you");
        assert.match(body.text, /summary and action items/);
        assert.match(body.text, /https:\/\/app\.wiss\.test\/meetings\/01M4X1D5RZDAYEF6FCGC30ZP03/);
      });
    },
  );
});

test("no invitation for a grant that ended, a suppressed address, or someone who switched these emails off", async () => {
  const cases: [string, Record<string, unknown>, string][] = [
    ["revoked", { live: false }, "skipped"],
    ["suppressed", { suppressed: true }, "suppressed"],
    ["opted out", { user_id: DANA, user_email: "dana@example.com", prefs: { email: { shared_with_you: false } } }, "skipped"],
  ];
  for (const [label, overrides, outcome] of cases) {
    await withDb(() => ({ rows: [inviteRow(overrides)] }), async () => {
      await withFetch([], async (mock) => {
        const result = await sendShareInvite({ kind: "share_invite", share_id: SHARE });
        assert.ok(outcome in (result as object), `${label}: ${JSON.stringify(result)}`);
        assert.equal(mock.calls.length, 0, `${label}: nothing sent`);
      });
    });
  }
});

// ---------------------------------------------------------------------------
// Ask and the meeting chat
// ---------------------------------------------------------------------------
test("the meeting chat refuses a reader shown the summary only, before reading the transcript", async () => {
  const seen: string[] = [];
  await withDb((sql) => {
    seen.push(sql);
    if (sql.includes("then 'full' else share_view end")) return { rows: [{ level: "summary" }] };
    if (sql.includes("from app.sessions where id = $1")) {
      return { rows: [{ id: SESSION, workspace_id: WORKSPACE, title: "x", language: "en", status: "ready", happened: new Date() }] };
    }
    throw new Error(`unexpected: ${sql}`);
  }, async () => {
    await assert.rejects(
      answerInSession({ userId: DANA, workspaceId: WORKSPACE, sessionId: SESSION, question: "What was the price?", intent: "answer" }),
      (err: unknown) => err instanceof ProblemError && err.status === 403 && err.meta.code === "view_restricted",
    );
  });
  assert.ok(!seen.some((sql) => sql.includes("app.utterances")), "the transcript is not read");
});

test("cross-meeting Ask searches only meetings whose transcript the reader may see", async () => {
  let scope = "";
  await withDb((sql) => {
    if (sql.includes("from app.sessions") && sql.includes("order by coalesce(started_at, created_at) desc")) {
      scope = sql;
      return { rows: [] };
    }
    throw new Error(`unexpected: ${sql}`);
  }, async () => {
    const result = await answerQuestion({ userId: DANA, workspaceId: WORKSPACE, question: "pricing", language: "en" });
    assert.equal(result.found, false);
  });
  assert.match(scope, /id in \(select app\.transcript_session_ids\(\)\)/);
});
