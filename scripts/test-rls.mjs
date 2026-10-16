#!/usr/bin/env node
/**
 * Tenancy and authorization tests. §23.3
 *
 * The highest-severity correctness surface in the system: a leak here means one
 * company reading another's meetings. These run against a real database because
 * the thing under test is a database policy — a mock would assert only that the
 * test author understood RLS, which is precisely the thing in doubt.
 *
 * §5.2 requires the two retrieval controls to be asserted *independently*, so
 * that removing either one still fails a test. Cases 7 and 8 do that.
 *
 *   node scripts/test-rls.mjs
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

const url = process.env.DATABASE_URL_WORKER || process.env.DATABASE_URL;
const pool = new pg.Pool({
  connectionString: url,
  ssl: url?.includes("supabase.") ? { rejectUnauthorized: false } : undefined,
  max: 4,
});

let passed = 0;
let failed = 0;

function check(name, condition, detail = "") {
  if (condition) {
    passed++;
    console.log(`  ok    ${name}`);
  } else {
    failed++;
    console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

/** Runs as the API does: RLS-bound role plus a request-scoped identity. §5.2 */
async function asUser(userId, fn) {
  const client = await pool.connect();
  try {
    await client.query("begin");
    await client.query("set local role wiss_api");
    await client.query("select set_config('app.user_id', $1, true)", [userId]);
    return await fn(client);
  } finally {
    await client.query("rollback").catch(() => {});
    client.release();
  }
}

async function asService(fn) {
  const client = await pool.connect();
  try {
    return await fn(client);
  } finally {
    client.release();
  }
}

// ---------------------------------------------------------------------------
// Fixture: two tenants that must never see each other.
// ---------------------------------------------------------------------------
const tag = `rlstest_${Date.now()}`;
let A, B;

async function seed() {
  return asService(async (c) => {
    const mk = async (label) => {
      const u = (
        await c.query(
          "insert into app.users (email, display_name) values ($1,$2) returning id",
          [`${tag}_${label}@example.test`, label],
        )
      ).rows[0].id;
      const w = (
        await c.query(
          "insert into app.workspaces (name, owner_user_id) values ($1,$2) returning id",
          [`${tag}_${label}`, u],
        )
      ).rows[0].id;
      await c.query(
        "insert into app.memberships (workspace_id, user_id, role, accepted_at) values ($1,$2,'admin',now())",
        [w, u],
      );
      const s = (
        await c.query(
          `insert into app.sessions (workspace_id, owner_user_id, title, source, status)
           values ($1,$2,$3,'upload','ready') returning id`,
          [w, u, `${label} private meeting`],
        )
      ).rows[0].id;
      await c.query(
        `insert into app.utterances (session_id, workspace_id, seq, start_ms, end_ms, text)
         values ($1,$2,0,0,1000,$3)`,
        [s, w, `${label} said something confidential`],
      );
      await c.query(
        `insert into app.summaries (session_id, workspace_id, version, overview, model, prompt_version)
         values ($1,$2,1,$3,'test','v1')`,
        [s, w, `${label} overview`],
      );
      await c.query("insert into app.live_notes (session_id, workspace_id, notes) values ($1,$2,$3::jsonb)",
        [s, w, JSON.stringify({ summary: `${label} private live notes` })]);
      // A deterministic unit vector per tenant, so nearest-neighbour ordering is
      // predictable without depending on a real embedding model.
      const vec = `[${Array.from({ length: 1536 }, (_, i) => (i === 0 ? 1 : 0)).join(",")}]`;
      await c.query(
        `insert into app.embeddings (workspace_id, source, source_id, session_id, content, embedding)
         values ($1,'utterance',$2,$3,$4,$5::vector)`,
        [w, s, s, `${label} embedded secret`, vec],
      );
      return { user: u, workspace: w, session: s };
    };
    return { A: await mk("alpha"), B: await mk("beta") };
  });
}

async function cleanup() {
  // Workspaces first: workspaces.owner_user_id has no ON DELETE action, so a
  // user cannot be removed while they still own one. That ordering is the
  // deletion cascade of §21.2 in miniature.
  await asService(async (c) => {
    await c.query("delete from app.workspaces where name like $1", [`${tag}%`]);
    await c.query("delete from app.users where email like $1", [`${tag}%`]);
  });
}

// ---------------------------------------------------------------------------
console.log("\nTenancy and authorization (§5)\n");

try {
  ({ A, B } = await seed());

  // 1 — A1: the owner reads their own session.
  await asUser(A.user, async (c) => {
    const r = await c.query("select id from app.sessions where id = $1", [A.session]);
    check("owner reads their own session (A1)", r.rowCount === 1);
    const notes = await c.query("select notes from app.live_notes where session_id = $1", [A.session]);
    check("owner reads their own live notes", notes.rowCount === 1);
    const changed = await c.query("update app.live_notes set revision = revision + 1 where session_id = $1", [A.session]);
    check("owner can update their live draft", changed.rowCount === 1);
  });

  // 2 — the core isolation guarantee.
  await asUser(B.user, async (c) => {
    const r = await c.query("select id from app.sessions where id = $1", [A.session]);
    check("a stranger cannot read another tenant's session", r.rowCount === 0);
    const notes = await c.query("select notes from app.live_notes where session_id = $1", [A.session]);
    check("live notes are isolated across tenants", notes.rowCount === 0);
  });

  // 3 — an unfiltered scan returns only the caller's rows. This is the query an
  // application bug would produce; RLS has to make it safe anyway.
  await asUser(B.user, async (c) => {
    const r = await c.query("select id from app.sessions");
    check(
      "an unfiltered select returns no foreign rows",
      r.rows.every((row) => row.id !== A.session),
      `${r.rowCount} rows visible`,
    );
  });

  // 4 — child tables inherit reachability from the parent. §5.2
  await asUser(B.user, async (c) => {
    const u = await c.query("select id from app.utterances where session_id = $1", [A.session]);
    const s = await c.query("select id from app.summaries where session_id = $1", [A.session]);
    check("utterances inherit the parent policy", u.rowCount === 0);
    check("summaries inherit the parent policy", s.rowCount === 0);
  });

  // 5 — writes are refused, not silently dropped.
  await asUser(B.user, async (c) => {
    const r = await c.query("update app.sessions set title = 'stolen' where id = $1", [A.session]);
    check("a foreign update affects zero rows", r.rowCount === 0);
  });

  // 6 — the identity is transaction-scoped. A pooled connection handed on must
  // not carry the previous request's user, which is the failure that makes
  // pooling and RLS dangerous together.
  await asService(async (c) => {
    const before = await c.query("select app.current_user_id() as id");
    check("app.user_id does not leak across checkouts", before.rows[0].id === null);
  });

  // ---- the retrieval trap, §5.2 -------------------------------------------
  // Two independent controls. Each is asserted with the other removed, so that
  // deleting either one from the codebase fails a test.

  // 7 — control one: the explicit workspace predicate, tested with RLS *off*
  // (service connection). This is the query workers run. k = 1000, as §23.3
  // requires: at a small k the caller's own rows crowd the foreign ones out of
  // the result and a missing predicate hides; at 1000 every row in reach comes
  // back, so a single foreign one is a failure.
  await asService(async (c) => {
    const vec = `[${Array.from({ length: 1536 }, (_, i) => (i === 0 ? 1 : 0)).join(",")}]`;
    const r = await c.query(
      "select content from app.search_embeddings($1, $2::char(26)[], $3::vector, 1000)",
      [B.workspace, [B.session], vec],
    );
    check(
      "search_embeddings filters by workspace before the ANN operator, even at k=1000",
      r.rows.every((row) => !row.content.includes("alpha")),
      `returned ${r.rowCount} rows`,
    );
    // Not vacuous: the caller's own row is found, so an empty result cannot pass.
    check("…while still returning the caller's own rows", r.rows.some((row) => row.content.includes("beta")));
  });

  // 8 — control two: RLS on embeddings, tested with the workspace predicate
  // deliberately wrong. A raw nearest-neighbour scan must still not cross the
  // tenant boundary.
  await asUser(B.user, async (c) => {
    const r = await c.query("select content from app.embeddings");
    check(
      "RLS alone stops a raw embedding scan crossing tenants",
      r.rows.every((row) => !row.content.includes("alpha")),
      `${r.rowCount} rows visible`,
    );
  });

  // 9 — the viewer role never grants write. §5.1
  await asService(async (c) => {
    const v = (
      await c.query(
        "insert into app.users (email, display_name) values ($1,'viewer') returning id",
        [`${tag}_viewer@example.test`],
      )
    ).rows[0].id;
    await c.query(
      "insert into app.memberships (workspace_id, user_id, role, accepted_at) values ($1,$2,'viewer',now())",
      [A.workspace, v],
    );
    await asUser(v, async (vc) => {
      const read = await vc.query("select id from app.sessions where id = $1", [A.session]);
      const write = await vc.query("update app.sessions set title = 'x' where id = $1", [A.session]);
      check("a viewer cannot read a session they were not granted", read.rowCount === 0);
      check("a viewer cannot write", write.rowCount === 0);
    });
  });

  // 10 — A4: an explicit share grants read and nothing more.
  await asService(async (c) => {
    await c.query(
      `insert into app.session_shares (session_id, workspace_id, grantee_user_id, created_by)
       values ($1,$2,$3,$4)`,
      [A.session, A.workspace, B.user, A.user],
    );
  });
  await asUser(B.user, async (c) => {
    const read = await c.query("select id from app.sessions where id = $1", [A.session]);
    const write = await c.query("update app.sessions set title = 'x' where id = $1", [A.session]);
    check("an explicit share grants read (A4)", read.rowCount === 1);
    check("an explicit share does not grant write", write.rowCount === 0);
    const notes = await c.query("select notes from app.live_notes where session_id = $1", [A.session]);
    const changed = await c.query("update app.live_notes set revision = 99 where session_id = $1", [A.session]);
    check("a shared meeting does not expose its owner's live notes", notes.rowCount === 0 && changed.rowCount === 0);
  });

  // 11 — an expired share stops granting.
  await asService((c) =>
    c.query("update app.session_shares set expires_at = now() - interval '1 hour' where session_id = $1", [
      A.session,
    ]),
  );
  await asUser(B.user, async (c) => {
    const r = await c.query("select id from app.sessions where id = $1", [A.session]);
    check("an expired share no longer grants read", r.rowCount === 0);
  });

  // 11b — general access and the view level (0053). Every reader against every
  // setting: who can open the meeting (A1, A2, A4, A5), and what each of them
  // reads of it — the summary always, the transcript (utterances, exports,
  // transcript embeddings) from 'transcript', the recording's data from 'full'.
  // The owner and a workspace admin always read everything; a plain member
  // reads only under workspace or link access; an outsider never; a person it
  // was shared with always, at the meeting's level.
  {
    const S = await asService(async (c) => {
      const user = async (label) =>
        (
          await c.query("insert into app.users (email, display_name) values ($1,$2) returning id", [
            `${tag}_${label}@example.test`,
            label,
          ])
        ).rows[0].id;
      const admin = await user("share_admin");
      const member = await user("share_member");
      const person = await user("share_person");
      const external = await user("share_external");
      for (const [u, role] of [
        [admin, "admin"],
        [member, "member"],
      ]) {
        await c.query(
          "insert into app.memberships (workspace_id, user_id, role, accepted_at) values ($1,$2,$3,now())",
          [A.workspace, u, role],
        );
      }
      const session = (
        await c.query(
          `insert into app.sessions (workspace_id, owner_user_id, title, source, status)
           values ($1,$2,'shared meeting','upload','ready') returning id`,
          [A.workspace, A.user],
        )
      ).rows[0].id;
      await c.query(
        `insert into app.utterances (session_id, workspace_id, seq, start_ms, end_ms, text)
         values ($1,$2,0,0,1000,'words only transcript readers may see')`,
        [session, A.workspace],
      );
      await c.query(
        `insert into app.summaries (session_id, workspace_id, version, overview, model, prompt_version)
         values ($1,$2,1,'shared overview','test','v1')`,
        [session, A.workspace],
      );
      await c.query("insert into app.session_media (session_id, workspace_id) values ($1,$2)", [session, A.workspace]);
      await c.query(
        "insert into app.exports (session_id, workspace_id, format, requested_by) values ($1,$2,'txt',$3)",
        [session, A.workspace, A.user],
      );
      const vec = `[${Array.from({ length: 1536 }, (_, i) => (i === 1 ? 1 : 0)).join(",")}]`;
      for (const source of ["utterance", "summary"]) {
        await c.query(
          `insert into app.embeddings (workspace_id, source, source_id, session_id, content, embedding)
           values ($1,$2,$3,$3,$4,$5::vector)`,
          [A.workspace, source, session, `${source} chunk`, vec],
        );
      }
      await c.query(
        "insert into app.session_shares (session_id, workspace_id, grantee_user_id, grantee_email, created_by) values ($1,$2,$3,$4,$5)",
        [session, A.workspace, person, `${tag}_share_person@example.test`, A.user],
      );
      return { session, admin, member, person, external };
    });

    const readers = { owner: A.user, admin: S.admin, member: S.member, person: S.person, external: S.external };
    const sees = async (userId) =>
      asUser(userId, async (c) => {
        const n = async (sql) => (await c.query(sql, [S.session])).rowCount;
        return {
          meeting: (await n("select 1 from app.sessions where id = $1")) === 1,
          summary: (await n("select 1 from app.summaries where session_id = $1")) === 1,
          transcript: (await n("select 1 from app.utterances where session_id = $1")) === 1,
          exports: (await n("select 1 from app.exports where session_id = $1")) === 1,
          media: (await n("select 1 from app.session_media where session_id = $1")) === 1,
          transcriptChunks: (await n("select 1 from app.embeddings where session_id = $1 and source = 'utterance'")) === 1,
          summaryChunks: (await n("select 1 from app.embeddings where session_id = $1 and source = 'summary'")) === 1,
        };
      });
    const rank = { summary: 0, transcript: 1, full: 2 };
    for (const access of ["restricted", "workspace", "link"]) {
      for (const view of ["summary", "transcript", "full"]) {
        await asService((c) =>
          c.query("update app.sessions set share_access = $2, share_view = $3 where id = $1", [S.session, access, view]),
        );
        for (const [who, userId] of Object.entries(readers)) {
          const everything = who === "owner" || who === "admin";
          const opens = everything || who === "person" || (who === "member" && access !== "restricted");
          const level = everything ? 2 : rank[view];
          // Embeddings also need a membership of the meeting's workspace — the
          // retrieval trap's workspace predicate (§5.2) — so an outside person
          // never reads them, whatever they were shared.
          const member = who !== "person" && who !== "external";
          const expected = {
            meeting: opens,
            summary: opens,
            transcript: opens && level >= 1,
            exports: opens && level >= 1,
            media: opens && level >= 2,
            transcriptChunks: opens && member && level >= 1,
            summaryChunks: opens && member,
          };
          const got = await sees(userId);
          check(
            `${access}/${view}: ${who} reads ${Object.keys(expected).filter((k) => expected[k]).join(", ") || "nothing"}`,
            JSON.stringify(got) === JSON.stringify(expected),
            JSON.stringify(got),
          );
        }
      }
    }

    // Only A1 and A2 change who sees the meeting.
    for (const [who, userId, allowed] of [
      ["the owner", A.user, true],
      ["a workspace admin", S.admin, true],
      ["a member with workspace access", S.member, false],
      ["a person it was shared with", S.person, false],
    ]) {
      await asService((c) =>
        c.query("update app.sessions set share_access = 'workspace', share_view = 'summary' where id = $1", [S.session]),
      );
      const changed = await asUser(userId, async (c) =>
        (await c.query("update app.sessions set share_view = 'full' where id = $1", [S.session])).rowCount,
      );
      check(`${who} ${allowed ? "can" : "cannot"} change the view level`, (changed === 1) === allowed);
    }
    check(
      "existing meetings default to restricted access and the full view",
      await asService(async (c) => {
        const r = await c.query("select share_access, share_view from app.sessions where id = $1", [A.session]);
        return r.rows[0]?.share_access === "restricted" && r.rows[0]?.share_view === "full";
      }),
    );
    // The settings are checked by the database, not only by the API.
    check(
      "an unknown access value is refused",
      await asService(async (c) => {
        try {
          await c.query("update app.sessions set share_access = 'public' where id = $1", [S.session]);
          return false;
        } catch {
          return true;
        }
      }),
    );
  }

  // 12 — organising (0016). Each new table must inherit §5.1, not restate it.
  // By here B's share of A's session has expired, so B is a stranger again.
  const refused = async (userId, sql, params) => {
    try {
      const r = await asUser(userId, (c) => c.query(sql, params));
      return r.rowCount === 0;
    } catch {
      return true;
    }
  };
  const foreignFolder = await asService(async (c) =>
    (
      await c.query("insert into app.folders (workspace_id, name, created_by) values ($1,'beta folder',$2) returning id", [
        B.workspace,
        B.user,
      ])
    ).rows[0].id,
  );
  check(
    "a session cannot be filed in another tenant's folder (A3 leak guard)",
    await refused(A.user, "update app.sessions set folder_id = $2 where id = $1", [A.session, foreignFolder]),
  );
  check(
    "the folder guard holds on the service role too",
    await asService(async (c) => {
      try {
        await c.query("update app.sessions set folder_id = $2 where id = $1", [A.session, foreignFolder]);
        await c.query("update app.sessions set folder_id = null where id = $1", [A.session]);
        return false;
      } catch {
        return true;
      }
    }),
  );
  await asUser(A.user, async (c) => {
    const own = await c.query(
      "insert into app.folders (workspace_id, name, created_by) values ($1,'alpha folder',$2) returning id",
      [A.workspace, A.user],
    );
    check("a member creates a folder in their own workspace", own.rowCount === 1);
  });
  check(
    "no one creates a folder in a workspace they do not belong to",
    await refused(A.user, "insert into app.folders (workspace_id, name, created_by) values ($1,'x',$2)", [
      B.workspace,
      A.user,
    ]),
  );

  await asService(async (c) => {
    await c.query("insert into app.session_tags (session_id, tag) values ($1,'confidential')", [A.session]);
    await c.query("insert into app.session_favorites (user_id, session_id) values ($1,$2)", [A.user, A.session]);
    await c.query(
      "insert into app.session_comments (session_id, author_user_id, author_name, at_ms, body) values ($1,$2,'alpha',0,'secret note')",
      [A.session, A.user],
    );
  });
  await asUser(B.user, async (c) => {
    const tags = await c.query("select tag from app.session_tags where session_id = $1", [A.session]);
    const favs = await c.query("select 1 from app.session_favorites");
    const comments = await c.query("select body from app.session_comments where session_id = $1", [A.session]);
    check("tags inherit the parent policy", tags.rowCount === 0);
    check("another person's favourites are invisible", favs.rowCount === 0);
    check("comments inherit the parent policy", comments.rowCount === 0);
  });
  await asUser(A.user, async (c) => {
    const tags = await c.query("select tag from app.session_tags where session_id = $1", [A.session]);
    const comments = await c.query("select body from app.session_comments where session_id = $1", [A.session]);
    check("the owner reads their session's tags and comments", tags.rowCount === 1 && comments.rowCount === 1);
  });
  check(
    "a stranger cannot tag a session",
    await refused(B.user, "insert into app.session_tags (session_id, tag) values ($1,'x')", [A.session]),
  );
  check(
    "a stranger cannot favourite a session they cannot read",
    await refused(B.user, "insert into app.session_favorites (user_id, session_id) values ($1,$2)", [
      B.user,
      A.session,
    ]),
  );
  check(
    "a stranger cannot comment on a session they cannot read",
    await refused(
      B.user,
      "insert into app.session_comments (session_id, author_user_id, at_ms, body) values ($1,$2,0,'x')",
      [A.session, B.user],
    ),
  );
  check(
    "no one comments under someone else's name",
    await refused(
      A.user,
      "insert into app.session_comments (session_id, author_user_id, at_ms, body) values ($1,$2,0,'x')",
      [A.session, B.user],
    ),
  );

  // 13 — a soft-deleted session leaves the readable set immediately, before the
  // purge job runs. §21.2
  await asService((c) =>
    c.query("update app.sessions set deleted_at = now() where id = $1", [A.session]),
  );
  await asUser(A.user, async (c) => {
    const r = await c.query("select id from app.sessions where id = $1", [A.session]);
    check("a soft-deleted session is unreadable even by its owner", r.rowCount === 0);
  });

  // 14 — the platform tables of 0041. None may widen what the API role reaches.
  const denied = async (userId, sql, params = []) => {
    try {
      await asUser(userId, (c) => c.query(sql, params));
      return false;
    } catch {
      return true;
    }
  };
  check("the API role cannot read rate-limit counters", await denied(A.user, "select 1 from app.rate_limits limit 1"));
  check("the API role cannot read SLI samples", await denied(A.user, "select 1 from app.sli_samples limit 1"));
  const month = (await asService((c) => c.query("select to_char(now(), 'YYYYMM') as m"))).rows[0].m;
  check(
    "a transcript partition cannot be read by name, around the parent's policy",
    await denied(B.user, `select 1 from app.utterances_${month} limit 1`),
  );
  check("nor an audit-log partition", await denied(B.user, `select 1 from app.audit_log_${month} limit 1`));

  // Idempotency keys: under RLS to their owner, so the API path needs no service pool.
  await asService((c) =>
    c.query(
      "insert into app.idempotency_keys (key, user_id, endpoint, request_hash) values ($1,$2,'POST /x','h')",
      [`${tag}-key`, A.user],
    ),
  );
  await asUser(B.user, async (c) => {
    const r = await c.query("select 1 from app.idempotency_keys where key = $1", [`${tag}-key`]);
    check("another user's idempotency keys are invisible", r.rowCount === 0);
  });
  await asUser(A.user, async (c) => {
    const r = await c.query("select 1 from app.idempotency_keys where key = $1", [`${tag}-key`]);
    check("a user sees their own idempotency keys", r.rowCount === 1);
    const claim = await c.query("select * from app.idempotency_claim($1, 'POST /x', 'h', 86400, 300)", [`${tag}-key`]);
    check("claiming an in-flight key does not claim it twice", claim.rows[0]?.claimed === false);
  });
  await asUser(B.user, async (c) => {
    // The same key string for another user is simply another key.
    const claim = await c.query("select * from app.idempotency_claim($1, 'POST /x', 'h', 86400, 300)", [`${tag}-key`]);
    check("keys are scoped to their user", claim.rows[0]?.claimed === true);
  });

  // Feature flags: members read their workspace's; nobody writes them through the API role.
  await asService((c) =>
    c.query("insert into app.feature_flags (workspace_id, flag, enabled) values ($1,'retention.media_sweep',false)", [
      A.workspace,
    ]),
  );
  await asUser(A.user, async (c) => {
    const r = await c.query("select enabled from app.feature_flags where workspace_id = $1", [A.workspace]);
    check("members read their workspace's feature flags", r.rowCount === 1);
  });
  await asUser(B.user, async (c) => {
    const r = await c.query("select 1 from app.feature_flags where workspace_id = $1", [A.workspace]);
    check("another tenant's feature flags are invisible", r.rowCount === 0);
  });
  check(
    "no one sets a feature flag through the API role",
    await denied(A.user, "update app.feature_flags set enabled = true where workspace_id = $1", [A.workspace]),
  );

  // 15 — the runtime assertion behind the "RLS bypass in API path" alert (§19.3):
  // the API role cannot bypass RLS, and can read no table that has none.
  const exposure = await asService((c) =>
    c.query(
      `select (select coalesce(max(r.rolbypassrls::int), 1) from pg_roles r where r.rolname = 'wiss_api') as bypass,
              (select string_agg(c.relname, ', ')
                 from pg_class c join pg_namespace n on n.oid = c.relnamespace
                where n.nspname = 'app' and c.relkind in ('r','p') and not c.relrowsecurity
                  and has_table_privilege('wiss_api', c.oid, 'SELECT')) as exposed`,
    ),
  );
  check("the API role does not bypass row-level security", exposure.rows[0].bypass === 0);
  check(
    "the API role can read no table without row-level security",
    !exposure.rows[0].exposed,
    `readable without RLS: ${exposure.rows[0].exposed}`,
  );
} catch (err) {
  failed++;
  console.error("\n  ERROR", err.message, "\n");
} finally {
  await cleanup();
  await pool.end();
}

console.log(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed ? 1 : 0);
