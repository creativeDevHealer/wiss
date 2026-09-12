import AxeBuilder from "@axe-core/playwright";
import { expect, type APIRequestContext, type Browser, type BrowserContext, type Page } from "@playwright/test";

/**
 * Shared steps for the browser suites. Accounts are created confirmed through
 * the Supabase admin API (the product requires email confirmation, and a test
 * cannot click the link), then signed in through the app's own API so the
 * session cookies land in the browser context.
 */

export const APP = process.env.APP_URL ?? "http://localhost:3000";
const SUPABASE_URL = process.env.SUPABASE_URL ?? process.env.NEXT_PUBLIC_SUPABASE_URL;
const ADMIN_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const CRON = process.env.CRON_SECRET;

const stamp = () => `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

export async function newAccount(request: APIRequestContext, label: string) {
  if (!SUPABASE_URL || !ADMIN_KEY) {
    throw new Error("The browser suites need NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY.");
  }
  const email = `${label}_${stamp()}@example.test`;
  const password = `e2e-${stamp()}-pass`;
  const res = await request.post(`${SUPABASE_URL}/auth/v1/admin/users`, {
    headers: { apikey: ADMIN_KEY, authorization: `Bearer ${ADMIN_KEY}` },
    data: { email, password, email_confirm: true, user_metadata: { full_name: label } },
  });
  expect(res.ok(), `admin createUser: ${res.status()} ${await res.text()}`).toBeTruthy();
  return { email, password };
}

/**
 * A browser context signed in as a fresh account. `consent` pre-answers the
 * storage banner (necessary only) so it does not sit over the flows; the
 * consent suite passes false to test the banner itself.
 */
export async function signedIn(
  browser: Browser,
  label: string,
  opts: { consent?: boolean } = {},
): Promise<{ context: BrowserContext; page: Page; email: string }> {
  const context = await browser.newContext({
    baseURL: APP,
    locale: "he-IL",
    timezoneId: "Asia/Jerusalem",
    permissions: ["microphone"],
    viewport: { width: 1440, height: 900 },
  });
  if (opts.consent !== false) await answerConsent(context);
  const { email, password } = await newAccount(context.request, label);
  const res = await context.request.post("/api/v1/auth/login", { data: { email, password } });
  expect(res.status(), `login: ${await res.text()}`).toBe(200);
  const page = await context.newPage();
  return { context, page, email };
}

export async function answerConsent(context: BrowserContext, preferences = false) {
  await context.addCookies([
    { name: "wiss_consent", value: `v1.p${preferences ? 1 : 0}.${Math.floor(Date.now() / 1000)}`, url: APP },
  ]);
}

export async function drainWorker(request: APIRequestContext, rounds = 8) {
  if (!CRON) throw new Error("The browser suites need CRON_SECRET to drive the job runner.");
  for (let i = 0; i < rounds; i++) {
    const res = await request.post(`${APP}/api/v1/jobs/run`, { headers: { authorization: `Bearer ${CRON}` } });
    if (!res.ok()) return;
    const body = (await res.json()) as { jobs?: unknown[] };
    if (!body.jobs?.length) return;
  }
}

/** Drives the pipeline until the session is ready (or failed, which fails the test). */
export async function waitForReady(request: APIRequestContext, sessionId: string, timeoutMs = 120_000) {
  const until = Date.now() + timeoutMs;
  let last = "";
  while (Date.now() < until) {
    await drainWorker(request);
    const res = await request.get(`/api/v1/sessions/${sessionId}`);
    const body = (await res.json()) as { session?: { status?: string; failure_code?: string } };
    last = `${body.session?.status} ${body.session?.failure_code ?? ""}`;
    if (body.session?.status === "ready") return body;
    if (body.session?.status === "failed") throw new Error(`session failed: ${last}`);
    await new Promise((r) => setTimeout(r, 750));
  }
  throw new Error(`session not ready in time: ${last}`);
}

/** A PCM WAV: `seconds` of a quiet tone, 16 kHz mono — enough for the stub recogniser. */
export function wav(seconds: number): Buffer {
  const rate = 16_000;
  const samples = seconds * rate;
  const data = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) data.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 330 * i) / rate) * 4000), i * 2);
  const h = Buffer.alloc(44);
  h.write("RIFF", 0);
  h.writeUInt32LE(36 + data.length, 4);
  h.write("WAVEfmt ", 8);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write("data", 36);
  h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}

/** A ready meeting created through the API's upload path, for suites that start from one. */
export async function readyMeeting(request: APIRequestContext): Promise<string> {
  const audio = wav(8);
  const reserve = await request.post("/api/v1/sessions/upload", {
    data: { filename: "e2e-meeting.wav", bytes: audio.length, mime: "audio/wav", duration_hint: 8 },
  });
  expect(reserve.status(), await reserve.text()).toBe(201);
  const r = (await reserve.json()) as {
    session_id: string;
    upload_url: string;
    upload_headers?: Record<string, string>;
    storage_key?: string;
  };
  const put = await request.put(r.upload_url, { headers: r.upload_headers ?? {}, data: audio });
  expect(put.ok(), `upload PUT ${put.status()}`).toBeTruthy();
  const done = await request.post(`/api/v1/sessions/${r.session_id}/upload-complete`, {
    data: { storage_key: r.storage_key },
  });
  expect(done.ok(), await done.text()).toBeTruthy();
  await waitForReady(request, r.session_id);
  return r.session_id;
}

/** axe over the page; returns the serious and critical violations (§18.4: those fail the build). */
export async function seriousViolations(page: Page) {
  const results = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
  return results.violations
    .filter((v) => v.impact === "serious" || v.impact === "critical")
    .map((v) => ({ id: v.id, impact: v.impact, help: v.help, targets: v.nodes.slice(0, 5).map((n) => n.target.join(" ")) }));
}

/** Landmarks every page must have (NFR-013): one main, and the legal footer. */
export async function expectLandmarks(page: Page) {
  await expect(page.locator("main")).toHaveCount(1);
  const footer = page.getByRole("contentinfo");
  await expect(footer).toHaveCount(1);
  for (const name of ["מדיניות פרטיות", "תנאי שימוש", "הצהרת נגישות", "מחיקת נתונים"]) {
    await expect(footer.getByRole("link", { name })).toBeVisible();
  }
}
