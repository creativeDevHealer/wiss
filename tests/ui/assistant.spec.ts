import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";

const id = "assistant-ui-test";
const path = `/live/${id}/float`;
const info = {
  session_id: id, title: "Product planning", status: "capturing", source: "bot", live: true,
  assistant_enabled: true, can_write: true,
  entitled: { assistant: true, live_interim: true, kb: true },
  cadence: 3, muted: false, profile_version: "test", private: true,
  profile: { meeting_type: "sales", custom_meeting_type: "", style: "concise", has_objective: true, drafts_excluded: false },
};
const segment = { start_ms: 1000, end_ms: 3500, speaker: "Alex", text: "Can we confirm the launch date?" };

async function setup(context: BrowserContext, locale = "en") {
  const response = await context.request.get("http://127.0.0.1:4351/test-session");
  const session = await response.json();
  await context.addCookies([
    { name: "sb-127-auth-token", value: `base64-${Buffer.from(JSON.stringify(session)).toString("base64url")}` },
    { name: "wiss_onb", value: session.user.id },
    { name: "wiss_locale", value: locale },
    { name: "wiss_consent", value: `v1.p1.${Math.floor(Date.now() / 1000)}` },
  ].map((cookie) => ({ ...cookie, url: "http://127.0.0.1:4350" })));

  const events: Record<string, unknown>[] = [];
  const sessionRequests: string[] = [];
  await context.route("**/api/v1/**", async (route) => {
    const url = new URL(route.request().url());
    const pathname = url.pathname;
    if (pathname.startsWith(`/api/v1/sessions/${id}/`)) sessionRequests.push(pathname);
    if (pathname.endsWith("/assistant/events")) {
      const event = route.request().postDataJSON();
      events.push(event);
      if (event.t === "window") return route.fulfill({ json: { fired: false } });
      return route.fulfill({ json: event.t === "summarise_now" ? { points: ["Confirm the launch date and scope."] } : {
        fired: true,
        suggestion: { id: `suggestion-${events.length}`, trigger: "manual", text: "Let's confirm the scope before setting the launch date.", rationale: "The launch date is still open.", source_document: null },
      } });
    }
    if (pathname.endsWith("/assistant/stream")) {
      return route.fulfill({ contentType: "text/event-stream", body: `retry: 60000\nevent: ready\ndata: ${JSON.stringify(info)}\n\n` });
    }
    if (pathname.endsWith(`/${id}/assistant`)) return route.fulfill({ json: info });
    if (pathname.endsWith(`/${id}/live`)) return route.fulfill({ json: { status: "capturing", replace: true, segments: [segment] } });
    // All unrelated API requests are denied locally, never sent to the real backend.
    return route.fulfill({ status: 401, json: { code: "unauthenticated" } });
  });
  return { events, sessionRequests };
}

async function expectNoHorizontalOverflow(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  const headerButtons = await page.locator("aside header button").evaluateAll((buttons) => buttons.map((button) => {
    const rect = button.getBoundingClientRect();
    return { left: rect.left, right: rect.right, width: rect.width, scroll: button.scrollWidth, client: button.clientWidth };
  }));
  for (const button of headerButtons) {
    expect(button.left).toBeGreaterThanOrEqual(0);
    expect(button.right).toBeLessThanOrEqual((await page.evaluate(() => innerWidth)) + 1);
    expect(button.scroll).toBeLessThanOrEqual(button.client + 1);
  }
}

test("blocked automatic popup has a working click fallback and no duplicate assistant", async ({ context, page }) => {
  const { sessionRequests } = await setup(context);
  await page.addInitScript(() => {
    const open = window.open.bind(window);
    let attempted = false;
    window.open = ((...args: Parameters<typeof open>) => {
      if (!attempted) {
        attempted = true;
        return null;
      }
      return open(...args);
    }) as typeof window.open;
    window.close = () => {}; // Simulate a browser-owned tab that cannot close itself.
  });
  await page.goto(path);
  const button = page.getByRole("button", { name: "Open floating assistant" });
  await expect(button).toBeVisible();
  expect(sessionRequests).toHaveLength(0);
  const popupEvent = context.waitForEvent("page");
  await button.click();
  const popup = await popupEvent;
  await expect(popup).toHaveURL(new RegExp(`${path}\\?window=1$`));
  await expect(popup.getByRole("heading", { name: "Wiss AI" })).toBeVisible();
  expect(await popup.evaluate(() => ({ width: innerWidth, height: innerHeight }))).toEqual({ width: 560, height: 460 });
  await page.getByRole("button", { name: "Focus assistant window" }).click();
  expect(context.pages()).toHaveLength(2);
  await popup.close();
  await expect(button).toBeVisible();
  await page.screenshot({ path: test.info().outputPath("launcher.png") });
});

test("chat launcher closes after the small window is ready and the assistant survives", async ({ context, page }) => {
  await setup(context);
  await page.goto("/login");
  const launcherEvent = context.waitForEvent("page");
  await page.evaluate((url) => window.open(url, "_blank"), path);
  const launcher = await launcherEvent;
  const popup = await context.waitForEvent("page", { predicate: (candidate) => candidate !== launcher });
  await expect(popup.getByRole("heading", { name: "Wiss AI" })).toBeVisible();
  await expect.poll(() => launcher.isClosed()).toBe(true);
  await expect(popup.getByRole("button", { name: "What should I say?" })).toBeEnabled();
  await popup.getByRole("button", { name: "What should I say?" }).click();
  await expect(popup.getByText("Let's confirm the scope before setting the launch date.")).toBeVisible();
});

for (const locale of ["en", "he"]) {
  for (const viewport of [{ width: 560, height: 460 }, { width: 320, height: 568 }]) {
    test(`compact assistant and transcript ${locale} ${viewport.width}px`, async ({ context, page }) => {
      const { events } = await setup(context, locale);
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.setViewportSize(viewport);
      await page.goto(`${path}?window=1`);
      const transcript = page.getByRole("switch");
      await expect(transcript).toHaveAttribute("aria-checked", "false");
      await expect(page.getByRole("log")).toHaveCount(0);
      const answer = page.getByRole("button", { name: locale === "en" ? "What should I say?" : "מה לענות?" });
      await expect(answer).toBeEnabled();
      expect(context.pages()).toHaveLength(1);
      await answer.click();
      await expect(page.getByText("Let's confirm the scope before setting the launch date.")).toBeVisible();
      expect(events.find((event) => event.t === "help_now")?.segments).toEqual([segment]);
      const image = page.locator('img[src*="mark.webp"]');
      await expect(image).toBeVisible();
      await expect.poll(() => image.evaluate((img) => (img as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
      await expectNoHorizontalOverflow(page);
      if (locale === "en" && viewport.width === 560) {
        const results = await new AxeBuilder({ page }).include("aside").analyze();
        expect(results.violations).toEqual([]);
      }
      await page.screenshot({ path: test.info().outputPath(`assistant-${locale}-${viewport.width}.png`) });
      await transcript.click();
      await expect(page.getByRole("log")).toContainText(segment.text);
      await expect(transcript).toHaveAttribute("aria-checked", "true");
      await expectNoHorizontalOverflow(page);
      await page.screenshot({ path: test.info().outputPath(`transcript-${locale}-${viewport.width}.png`) });
      await transcript.click();
      await page.getByRole("button", { name: locale === "en" ? "Recap" : "סיכום", exact: true }).click();
      await expect(page.getByText("Confirm the launch date and scope.")).toBeVisible();
      expect(errors).toEqual([]);
    });
  }
}

test("sign-in redirects preserve popup mode", async ({ context, page }) => {
  await setup(context);
  await context.clearCookies({ name: "sb-127-auth-token" });
  await page.goto(`${path}?window=1`);
  await expect(page).toHaveURL(new RegExp("/login\\?next="));
  expect(new URL(page.url()).searchParams.get("next")).toBe(`${path}?window=1`);
});

test("expired API authentication preserves popup mode too", async ({ context, page }) => {
  await setup(context);
  await context.route(`**/api/v1/sessions/${id}/assistant`, async (route) => {
    await context.clearCookies({ name: "sb-127-auth-token" });
    await route.fulfill({ status: 401, json: { code: "unauthenticated" } });
  });
  await page.goto(`${path}?window=1`);
  await expect(page).toHaveURL(new RegExp("/login\\?next="));
  expect(new URL(page.url()).searchParams.get("next")).toBe(`${path}?window=1`);
  expect(context.pages()).toHaveLength(1);
});
