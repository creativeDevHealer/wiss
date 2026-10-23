// The platform-admin dashboard with isolated API fixtures: Hebrew RTL rendering,
// the shared date filter, the unavailable-is-not-zero rule, and user search.
import { build } from "esbuild";
import { chromium, expect } from "@playwright/test";
import { createServer } from "node:http";
import { mkdirSync, readFileSync } from "node:fs";
import postcss from "postcss";
import tailwind from "@tailwindcss/postcss";
import assert from "node:assert/strict";

const output = ".data/admin-dashboard-ui";
mkdirSync(output, { recursive: true });
const css = (await postcss([tailwind()]).process(readFileSync("src/app/globals.css", "utf8"), { from: "src/app/globals.css" })).css;
const compiled = await build({
  entryPoints: ["tests/ui/admin-dashboard-entry.tsx"], bundle: true, write: false, platform: "browser", format: "esm", jsx: "automatic",
  define: { "process.env.NODE_ENV": '"development"', "process.env": "{}" },
});

const range = (from, to) => ({ fromDay: from, toDay: to, preset: null, days: 1 });
// Two shapes of the same period: "today" has complete webhook coverage, a
// custom old range does not — the card must then say unavailable, not 0.
const overview = (complete) => ({
  range: range("2026-10-21", "2026-10-21"), generated_at: new Date().toISOString(),
  signups: 12, onboarded: 9, trials_started: 4,
  billing: {
    charges_count: 7, revenue_agorot: 1234500, refunds_agorot: 34500, refunds_count: 1, net_agorot: 1200000,
    by_kind: [{ kind: "subscription", count: 6, amount_agorot: 1100000 }, { kind: "topup", count: 1, amount_agorot: 134500 }],
    failures: complete
      ? { events: 3, customers: 2, window_complete: true }
      : { events: null, customers: null, window_complete: false, partial_events: 1 },
  },
  conversion: { new_paying_workspaces: 2, trials_started: 4, ratio: 0.5 },
  cancellations: { deleted_events: complete ? 1 : null, window_complete: complete, renewal_off_now: 5 },
  snapshot: { users_total: 310, trialing: 11, active: 42, past_due: 3, canceled: 17, ever_paid_workspaces: 55, auto_recharge_disabled: 2 },
});
const onboarding = {
  range: range("2026-10-21", "2026-10-21"),
  funnel: { signups: 12, verified: 10, onboarded: 9, chose_plan: 8, chose_trial: 5, chose_free: 3 },
  milestones: { calendar_connected: 6, first_meeting: 4, card_trial: 2 },
  stuck_now: [
    { step: 0, count: 2, stale_48h: 1 },
    { step: 3, count: 4, stale_48h: 2 },
    { step: 7, count: 1, stale_48h: 0 },
  ],
  attribution: [
    { answer: "חבר המליץ", count: 5 }, { answer: "גוגל", count: 3 }, { answer: null, count: 4 },
  ],
  roles: [{ answer: "מנהל/ת מכירות", count: 6 }, { answer: null, count: 6 }],
};
const sources = (available) =>
  available
    ? {
        range: range("2026-10-23", "2026-10-23"), available: true,
        visits: { loads: 220, unknown_loads: 80 },
        visits_by_source: [
          { key: "facebook", loads: 84 },
          { key: "www.google.com", loads: 56 },
          { key: null, loads: 80 },
        ],
        funnel_by_source: [
          { key: "facebook", signups: 10, calendar: 6, meeting: 5, trial: 3, paid: 1 },
          { key: null, signups: 4, calendar: 1, meeting: 1, trial: 0, paid: 0 },
        ],
        coverage: { users_created: 18, signup_touches: 14, unmeasured: 4 },
        checkout: { workspaces: 7, trialed: 3 },
      }
    : { range: range("2026-01-01", "2026-01-31"), available: false, reason: "not_migrated" };
const series = { range: range("2026-10-15", "2026-10-21"), data: Array.from({ length: 7 }, (_, i) => ({
  day: `2026-10-${15 + i}`, signups: [3, 0, 5, 2, 8, 1, 12][i], revenue_agorot: [0, 120000, 0, 450000, 90000, 0, 1234500][i],
  meetings: [4, 6, 0, 9, 7, 3, 11][i], meetings_failed: [0, 1, 0, 0, 2, 0, 1][i],
})) };
const meetings = {
  range: range("2026-10-21", "2026-10-21"),
  totals: { created: 40, ready: 33, failed: 4, cancelled: 1, in_flight: 2, by_source: { bot: 31, upload: 6, browser: 3 }, billable_seconds: 100800 },
  punctuality: { ratio: 0.9, measured: 30, on_time: 27, median_delay_seconds: 22 },
  platforms: [{ platform: "zoom", count: 18 }, { platform: "meet", count: 10 }, { platform: "teams", count: 3 }, { platform: null, count: 9 }],
  failures: [
    { failure_code: "not_admitted", count: 2, stage: "join" },
    { failure_code: "asr_failed", count: 1, stage: "transcribe" },
    { failure_code: "llm_timeout", count: 1, stage: "summarise" },
  ],
  recent_failures: [{ id: "01TESTSESSION0000000000001", created_at: "2026-10-21T08:12:00Z", platform: "zoom", source: "bot",
    failure_code: "not_admitted", workspace_name: "צוות מכירות", owner_email: "owner@example.com" }],
};
const usage = {
  range: range("2026-10-21", "2026-10-21"),
  in_range: { consumed_seconds: 54000, meetings: 23, topup_seconds: 36000, topups: 2, active_workspaces: 14 },
  current_period: { period: "2026-10", top_workspaces: [
    { workspace_id: "01W1", workspace_name: "צוות מכירות", plan_code: "pro", entitled_seconds: 144000, consumed_seconds: 100000, balance_seconds: 44000 },
    { workspace_id: "01W2", workspace_name: "סטודיו דנה", plan_code: "trial", entitled_seconds: 18000, consumed_seconds: 19000, balance_seconds: -1000 },
  ] },
};
const calendar = {
  generated_at: new Date().toISOString(),
  states: [
    { kind: "google_calendar", status: "active", count: 61 }, { kind: "google_calendar", status: "expired", count: 4 },
    { kind: "zoom", status: "active", count: 12 }, { kind: "whatsapp", status: "error", count: 1 },
  ],
  expiring_7d: 3, stale_sync_24h: 2, never_synced: 1, pending_revocations: 0,
};
const users = (q) => ({
  data: [
    { id: "01U1", email: "dana@example.com", display_name: "דנה לוי", created_at: "2026-10-01T08:00:00Z", onboarding_done_at: "2026-10-01T09:00:00Z",
      deleted_at: null, workspace_name: "סטודיו דנה", plan_code: "pro", sub_status: "active", cancel_at_period_end: false,
      current_period_end: "2026-11-01T00:00:00Z", trial_end: null, sessions_total: 38 },
    { id: "01U2", email: "yossi@example.com", display_name: "יוסי כהן", created_at: "2026-10-18T10:00:00Z", onboarding_done_at: null,
      deleted_at: null, workspace_name: "יוסי", plan_code: "trial", sub_status: "trialing", cancel_at_period_end: true,
      current_period_end: null, trial_end: "2026-10-25T00:00:00Z", sessions_total: 2 },
  ].filter((u) => !q || u.email.includes(q) || u.display_name.includes(q)),
  next_cursor: null,
});

const server = createServer((req, res) => {
  const url = new URL(req.url, "http://x");
  if (url.pathname === "/test.js") { res.writeHead(200, { "content-type": "text/javascript" }); res.end(compiled.outputFiles[0].text); return; }
  const api = (body) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
  if (url.pathname === "/api/v1/admin/overview") return api(overview(!url.searchParams.get("from")));
  if (url.pathname === "/api/v1/admin/onboarding") return api(onboarding);
  if (url.pathname === "/api/v1/admin/sources") return api(sources(!url.searchParams.get("from")));
  if (url.pathname === "/api/v1/admin/series") return api(series);
  if (url.pathname === "/api/v1/admin/meetings") return api(meetings);
  if (url.pathname === "/api/v1/admin/usage") return api(usage);
  if (url.pathname === "/api/v1/admin/calendar") return api(calendar);
  if (url.pathname === "/api/v1/admin/users") return api(users(url.searchParams.get("q") ?? ""));
  res.writeHead(200, { "content-type": "text/html" });
  res.end(`<!doctype html><html lang="he" dir="rtl" data-theme="light"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style></head><body><div id="root"></div><script type="module" src="/test.js"></script></body></html>`);
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({ channel: "chromium", headless: true });
try {
  for (const width of [1440, 390]) {
    const page = await browser.newPage({ viewport: { width, height: 1400 } });
    const errors = [];
    page.on("pageerror", (err) => errors.push(err.message));
    await page.route("**/*", (r) => (r.request().url().startsWith(origin) ? r.continue() : r.abort()));
    await page.goto(origin);

    // RTL Hebrew shell and the headline cards, with money truncated, not rounded.
    await expect(page.getByRole("heading", { name: "ניהול Wiss" })).toBeVisible();
    assert.equal(await page.locator("div[dir=rtl]").first().isVisible(), true);
    await expect(page.getByText("נכנס בתקופה")).toBeVisible();
    await expect(page.getByText("₪12,000")).toBeVisible(); // 1,200,000 agorot net
    await expect(page.getByText("7 חיובים שעברו")).toBeVisible();
    await expect(page.getByText("אצל 2 לקוחות · מאירועי הספק")).toBeVisible();
    await expect(page.getByText("2 שילמו לראשונה ÷ 4 ניסיונות", { exact: false })).toBeVisible();

    // Sources: entries by source, the explicit unknown bucket, per-source
    // conversion, unmeasured coverage, and checkout abandonment.
    await expect(page.getByText("מקורות והמרה")).toBeVisible();
    await expect(page.getByText("טעינות דפי נחיתה")).toBeVisible();
    await expect(page.getByText("אין זיהוי בין ביקורים", { exact: false }).first()).toBeVisible();
    await expect(page.getByText("הוקלטה פגישה", { exact: false }).first()).toBeVisible();
    await expect(page.getByText("facebook").first()).toBeVisible();
    await expect(page.getByText("לא ידוע (ללא UTM וללא מפנה)").first()).toBeVisible();
    await expect(page.getByText("ועוד 4 חשבונות ללא מדידה", { exact: false })).toBeVisible();
    await expect(page.getByText("מתוכם 3 התחילו ניסיון", { exact: false })).toBeVisible();
    await expect(page.getByText("נטשו בדף התשלום")).toBeVisible();
    await expect(page.getByText("3 (30%)")).toBeVisible(); // facebook trial 3 of 10

    // Onboarding funnel: cohort shares, drop-off per stage, and who is stuck now.
    await expect(page.getByText("השלימו אונבורדינג")).toBeVisible();
    await expect(page.getByText("9 · 75% מהנרשמים · עזבו כאן: 1")).toBeVisible(); // onboarded of 12, after 10 verified
    await expect(page.getByText("בחירת המסלול: 5 ניסיון · 3 חינם")).toBeVisible();
    await expect(page.getByText("תקועים באונבורדינג עכשיו · 7 חשבונות")).toBeVisible();
    await expect(page.getByText("צעד 3 מתוך 12")).toBeVisible();
    await expect(page.getByText("לא התחילו (אף צעד לא נשמר)")).toBeVisible();
    await expect(page.getByText("חבר המליץ")).toBeVisible();
    await expect(page.getByText("לא ענו (השאלה ניתנת לדילוג)").first()).toBeVisible();

    // Meetings: outcomes, punctuality and the failure table in Hebrew.
    await expect(page.getByText("89.2%")).toBeVisible(); // ready ÷ concluded = 33 ÷ (33+4)
    await expect(page.getByText("הבוט לא הוכנס לפגישה").first()).toBeVisible();
    await expect(page.getByText("27 מתוך 30 בתוך דקה מהמתוכנן", { exact: false })).toBeVisible();

    // Usage: the over-budget workspace is marked.
    await expect(page.getByText("סטודיו דנה").first()).toBeVisible();

    // Users: emails render LTR inside the RTL table, and search narrows.
    await expect(page.getByText("dana@example.com")).toBeVisible();
    await page.getByPlaceholder("אימייל או שם…").fill("yossi");
    await page.getByRole("button", { name: "חיפוש" }).click();
    await expect(page.getByText("yossi@example.com")).toBeVisible();
    await expect(page.getByText("dana@example.com")).toHaveCount(0);
    await expect(page.getByText("החידוש בוטל")).toBeVisible();

    // No horizontal page scroll, in both widths.
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);

    await page.screenshot({ path: `${output}/admin-${width}.png`, fullPage: true, animations: "disabled" });

    // A custom range outside the webhook window: failures say unavailable, never zero.
    await page.locator('input[type="date"]').first().fill("2026-01-01");
    await page.locator('input[type="date"]').nth(1).fill("2026-01-31");
    await expect(page.getByText("לא זמין").first()).toBeVisible();
    await expect(page.getByText("בחלון הזמין: 1", { exact: false })).toBeVisible();
    // Sources before the migration ran: an explicit not-available state, no zeros.
    await expect(page.getByText("טרם הורצה על בסיס הנתונים", { exact: false })).toBeVisible();
    await page.screenshot({ path: `${output}/admin-${width}-unavailable.png`, fullPage: false, animations: "disabled" });

    assert.deepEqual(errors, []);
    console.log(`PASS ${width}: RTL shell, KPIs, meetings, usage, user search, unavailable-not-zero`);
    await page.close();
  }
} finally { await browser.close(); await new Promise((resolve) => server.close(resolve)); }
