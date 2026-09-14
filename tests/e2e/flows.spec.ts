import { expect, test, type Page } from "@playwright/test";
import { APP, drainWorker, readyMeeting, seriousViolations, signedIn, waitForReady, wav } from "./helpers";

/**
 * The five browser flows of §23.1 — onboarding, upload → ready, record →
 * ready, share, export — against stub providers. Each starts from a fresh
 * account. Where a step is a UI interaction it is driven through the page;
 * where the UI only displays the result, the API is used to check it.
 */

/** Pulls a session id out of the first API response that carries one. */
function sessionIdFrom(url: string): string | null {
  return /\/sessions\/([0-9A-HJKMNP-TV-Z]{26})\//.exec(url)?.[1] ?? null;
}

async function fillAndChoose(page: Page) {
  // Any empty text field on a step gets a plausible answer; any unanswered
  // choice gets its first option. The flow is under test, not the answers.
  for (const input of await page.locator("main input[type=text]:visible, main input:not([type]):visible").all()) {
    if (!(await input.inputValue())) await input.fill("דנה בודקת");
  }
  const radios = page.locator("main [role=radio]:visible, main input[type=radio]:visible");
  if ((await radios.count()) && !(await page.locator("main [aria-checked=true], main input[type=radio]:checked").count())) {
    await radios.first().click();
  }
  // Chip groups (onboarding's role and "how did you hear") are toggle buttons;
  // the role step needs one before it continues.
  const chips = page.locator("main button[aria-pressed]:visible");
  if ((await chips.count()) && !(await page.locator("main button[aria-pressed=true]").count())) {
    await chips.first().click();
  }
}

test("onboarding: a new account walks the steps and lands on the dashboard", async ({ browser }) => {
  const { context, page } = await signedIn(browser, "onboarding");
  await page.goto("/");
  await expect(page).toHaveURL(/\/onboarding/);
  for (let step = 0; step < 20; step++) {
    if (/\/dashboard/.test(page.url())) break;
    await fillAndChoose(page);
    const forward = page
      // The last match is taken, so a step with a skip ("דלג", "דלגו", "אולי אחר
      // כך") is skipped, and step 9 continues on Basic rather than to checkout.
      .getByRole("button", {
        name: /^(המשך|הבא|דילוג|לדלג|דלג|אולי אחר כך|סיום|לסיים|בואו נתחיל|להתחיל|מתחילים|כניסה לדשבורד)/,
      })
      .and(page.locator(":not([disabled])"));
    if (!(await forward.count())) break;
    await forward.last().click();
    await page.waitForTimeout(500);
  }
  await expect(page).toHaveURL(/\/dashboard/, { timeout: 30_000 });
  const me = await (await context.request.get("/api/v1/me")).json();
  expect(me.user?.onboarding_done).toBe(true);
  await context.close();
});

test("upload → ready: a file dropped on /upload becomes a transcribed meeting", async ({ browser }) => {
  const { context, page } = await signedIn(browser, "upload");
  await page.goto("/upload");
  const completed = page.waitForResponse((r) => /\/upload-complete$/.test(r.url()) && r.request().method() === "POST", {
    timeout: 60_000,
  });
  await page.locator("input[type=file]").setInputFiles({ name: "weekly.wav", mimeType: "audio/wav", buffer: wav(8) });
  const response = await completed;
  expect(response.ok()).toBeTruthy();
  const sessionId = sessionIdFrom(response.url());
  expect(sessionId).not.toBeNull();
  await waitForReady(context.request, sessionId!);

  await page.goto(`/meetings/${sessionId}`);
  await expect(page.getByRole("heading", { name: "תמלול" })).toBeVisible();
  await expect(page.getByText("התמחור").first()).toBeVisible();
  expect(await seriousViolations(page)).toEqual([]);
  await context.close();
});

test("record → ready: a browser recording becomes a transcribed meeting", async ({ browser }) => {
  const { context, page } = await signedIn(browser, "record");
  await page.goto("/record");
  // Headless has no real screen to share; the microphone-only source is enough here.
  const micOnly = page.getByRole("radio", { name: /מיקרופון בלבד/ }).or(page.getByRole("button", { name: /מיקרופון בלבד/ }));
  if (await micOnly.count()) await micOnly.first().click();
  await page.getByRole("button", { name: /התחל|להתחיל|הקלטה/ }).first().click();
  await page.waitForTimeout(6_000);
  const completed = page.waitForResponse((r) => /\/upload-complete$/.test(r.url()) && r.request().method() === "POST", {
    timeout: 90_000,
  });
  await page.getByRole("button", { name: /עצירה|לעצור|סיום|לסיים/ }).first().click();
  const response = await completed;
  expect(response.ok()).toBeTruthy();
  const sessionId = sessionIdFrom(response.url());
  await waitForReady(context.request, sessionId!);
  const body = await (await context.request.get(`/api/v1/sessions/${sessionId}`)).json();
  expect(body.session.source).toBe("browser");
  await context.close();
});

test("share: a public link opens the meeting signed out, without the application chrome", async ({ browser }) => {
  const { context } = await signedIn(browser, "share");
  const sessionId = await readyMeeting(context.request);
  const share = await context.request.post(`/api/v1/sessions/${sessionId}/share`, {
    data: { mode: "link", expires_in_hours: 1 },
  });
  expect(share.status()).toBe(201);
  const { url } = (await share.json()) as { url: string };
  const token = url.split("/s/")[1];

  const anonymous = await browser.newContext({ baseURL: APP, locale: "he-IL" });
  const page = await anonymous.newPage();
  await page.goto(`/s/${token}`);
  await expect(page.getByText("התמחור").first()).toBeVisible();
  await expect(page.getByRole("navigation", { name: "ניווט ראשי" })).toHaveCount(0);
  await expect(page.getByRole("contentinfo").getByRole("link", { name: "מדיניות פרטיות" })).toBeVisible();
  expect(await seriousViolations(page)).toEqual([]);

  // Revocation ends it at once.
  const shareId = ((await (await context.request.get(`/api/v1/sessions/${sessionId}/shares`)).json()).data ?? [])[0]?.id;
  await context.request.delete(`/api/v1/shares/${shareId}`);
  const gone = await anonymous.request.get(`/api/v1/public/shares/${token}`);
  expect(gone.status()).toBe(404);
  await anonymous.close();
  await context.close();
});

test("export: a meeting exports as text, and prints right-to-left", async ({ browser }) => {
  const { context, page } = await signedIn(browser, "export");
  const sessionId = await readyMeeting(context.request);
  const requested = await context.request.post(`/api/v1/sessions/${sessionId}/export`, { data: { format: "txt" } });
  expect(requested.status()).toBe(202);
  const { export_id: exportId } = (await requested.json()) as { export_id: string };

  let url: string | null = null;
  for (let i = 0; i < 20 && !url; i++) {
    await drainWorker(context.request);
    const poll = await (await context.request.get(`/api/v1/exports/${exportId}`)).json();
    url = poll.url ?? null;
    if (!url) await page.waitForTimeout(500);
  }
  expect(url, "the export produced a signed URL").not.toBeNull();
  const file = await context.request.get(url!);
  expect(file.ok()).toBeTruthy();
  expect(await file.text()).toContain("התמחור");

  await page.goto(`/meetings/${sessionId}/print`);
  expect(await page.evaluate(() => document.documentElement.dir)).toBe("rtl");
  await expect(page.getByText("התמחור").first()).toBeVisible();
  await context.close();
});
