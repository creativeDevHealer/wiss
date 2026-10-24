import { test } from "node:test";
import assert from "node:assert/strict";
import type { Pool } from "pg";
import { adoptOnboardingAnswers, seedOnboardingFromSignup } from "../../src/lib/server/api/auth";
import { ONBOARDING_TRIAL_STEP } from "../../src/lib/onboarding-steps";

/**
 * A visitor's answers reach an account through one write. Over stubbed pools
 * (the meetstream-lifecycle pattern) these pin what reaches the database:
 * only an account with no onboarding progress takes them, so signing in to
 * an existing account never overwrites it; nothing but sanitised answers is
 * written; and a failure on the sign-up path never breaks the sign-up.
 */

const USER = "01H00000000000000000000001";

async function withDatabase(
  answer: (sql: string, params: readonly unknown[]) => { rows: unknown[]; rowCount?: number } | undefined,
  run: (calls: { sql: string; params: readonly unknown[] }[]) => Promise<void>,
) {
  const g = globalThis as typeof globalThis & { __wissPools?: { api: Pool | null; service: Pool | null } };
  g.__wissPools ??= { api: null, service: null };
  const pools = g.__wissPools;
  const before = { ...pools };
  const calls: { sql: string; params: readonly unknown[] }[] = [];
  const pool = {
    async connect() {
      return {
        async query(sql: string, params: readonly unknown[] = []) {
          if (/^(begin|commit|rollback)/i.test(sql) || /set local role|set_config/i.test(sql)) return { rows: [], rowCount: 0 };
          calls.push({ sql, params });
          const r = answer(sql, params) ?? { rows: [], rowCount: 0 };
          return { rows: r.rows, rowCount: r.rowCount ?? r.rows.length };
        },
        release() {},
      };
    },
  } as unknown as Pool;
  pools.api = pool;
  pools.service = pool;
  try {
    await run(calls);
  } finally {
    pools.api = before.api;
    pools.service = before.service;
  }
}

const updates = (calls: { sql: string; params: readonly unknown[] }[]) => calls.filter((c) => /update app\.users set onboarding_state/.test(c.sql));

test("a new account with no progress takes the draft, at the step it was sent", async () => {
  await withDatabase(
    (sql) => (/update app\.users/.test(sql) ? { rows: [], rowCount: 1 } : undefined),
    async (calls) => {
      const adopted = await adoptOnboardingAnswers(USER, ONBOARDING_TRIAL_STEP, { display_name: "Dana", from_guest: true });
      assert.equal(adopted, true);
      const [u] = updates(calls);
      const state = JSON.parse(u.params[1] as string);
      assert.equal(state.step, ONBOARDING_TRIAL_STEP);
      assert.equal(state.answers.display_name, "Dana");
      assert.equal(state.answers.from_guest, true);
    },
  );
});

test("an existing account with progress is never overwritten: the guard is in the write itself", async () => {
  await withDatabase(
    // The database finds no row matching the guard: the account has progress.
    (sql) => (/update app\.users/.test(sql) ? { rows: [], rowCount: 0 } : undefined),
    async (calls) => {
      const adopted = await adoptOnboardingAnswers(USER, ONBOARDING_TRIAL_STEP, { display_name: "Visitor" });
      assert.equal(adopted, false, "the client keeps its draft and the account keeps its answers");
      const [u] = updates(calls);
      assert.match(u.sql, /onboarding_done_at is null/);
      assert.match(u.sql, /onboarding_state is null or onboarding_state = '\{\}'::jsonb or onboarding_state->>'step' is null/);
    },
  );
});

test("only sanitised answers are written — never a phone, plan, trial or registered flag", async () => {
  await withDatabase(
    (sql) => (/update app\.users/.test(sql) ? { rows: [], rowCount: 1 } : undefined),
    async (calls) => {
      await adoptOnboardingAnswers(USER, 3, {
        display_name: "Dana",
        phone_e164: "+972501234567",
        plan_choice: "trial",
        registered: true,
        onboarding_done_at: "2026-10-24",
        company_description: "y".repeat(5000),
      });
      const state = JSON.parse(updates(calls)[0].params[1] as string);
      for (const k of ["phone_e164", "plan_choice", "registered", "onboarding_done_at"]) assert.ok(!(k in state.answers), k);
      assert.equal(state.answers.company_description.length, 2000);
    },
  );
});

test("empty answers write nothing", async () => {
  await withDatabase(
    () => undefined,
    async (calls) => {
      assert.equal(await adoptOnboardingAnswers(USER, 1, { unknown: "x" }), false);
      assert.equal(updates(calls).length, 0);
    },
  );
});

test("the email sign-up's carried answers seed the paywall step, and a database failure never breaks the sign-up", async () => {
  await withDatabase(
    (sql) => (/update app\.users/.test(sql) ? { rows: [], rowCount: 1 } : undefined),
    async (calls) => {
      assert.equal(await seedOnboardingFromSignup(USER, { display_name: "Dana" }), true);
      assert.equal(JSON.parse(updates(calls)[0].params[1] as string).step, ONBOARDING_TRIAL_STEP);
    },
  );
  await withDatabase(
    () => {
      throw new Error("connection reset");
    },
    async () => {
      assert.equal(await seedOnboardingFromSignup(USER, { display_name: "Dana" }), false);
    },
  );
});
