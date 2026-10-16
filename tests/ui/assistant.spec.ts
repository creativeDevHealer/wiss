import { chromium, expect, test, type BrowserContext, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { LiveNotesSnapshot } from "../../src/lib/live-notes";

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

async function setup(context: BrowserContext, locale = "en", routeApi = true) {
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
  if (!routeApi) return { events, sessionRequests };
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
  const heading = page.locator("aside header h2");
  expect(await heading.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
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

test("blocked automatic popup immediately shows the assistant with an optional pop-out", async ({ context, page }) => {
  const { sessionRequests } = await setup(context);
  await page.addInitScript(() => {
    Object.defineProperty(window, "documentPictureInPicture", { value: undefined });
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
  await expect(page.getByRole("heading", { name: "Wiss AI" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Open floating assistant" })).toHaveCount(0);
  const button = page.getByRole("button", { name: "Open in a small window" });
  await expect(button).toBeVisible();
  await expect.poll(() => sessionRequests.filter((url) => url.endsWith("/assistant/stream")).length).toBe(1);
  const popupEvent = context.waitForEvent("page");
  await button.click();
  const popup = await popupEvent;
  await expect(popup).toHaveURL(new RegExp(`${path}\\?window=1$`));
  await expect(popup.getByRole("heading", { name: "Wiss AI" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Wiss AI" })).toHaveCount(0);
  expect(await popup.evaluate(() => ({ width: innerWidth, height: innerHeight }))).toEqual({ width: 560, height: 460 });
  await page.getByRole("button", { name: "Focus assistant window" }).click();
  expect(context.pages()).toHaveLength(2);
  await popup.close();
  await expect(button).toBeVisible();
  await page.screenshot({ path: test.info().outputPath("inline-assistant.png") });
});

test("returning after a blocked attempt retries once, but closing the popup does not reopen it", async ({ context, page }) => {
  await setup(context);
  await page.addInitScript(() => {
    const open = window.open.bind(window);
    let attempts = 0;
    window.open = ((...args: Parameters<typeof open>) => {
      attempts += 1;
      document.documentElement.dataset.popupAttempts = String(attempts);
      return attempts === 1 ? null : open(...args);
    }) as typeof window.open;
    window.close = () => {};
  });
  await page.goto(path);
  await expect(page.getByRole("heading", { name: "Wiss AI" })).toBeVisible();
  await expect(page.getByRole("alert").filter({ hasText: "A separate window couldn't be opened." })).toBeVisible();
  const popupEvent = context.waitForEvent("page");
  // Model leaving for site settings and returning after allowing popups.
  await page.evaluate(() => {
    window.dispatchEvent(new Event("blur"));
    window.dispatchEvent(new Event("focus"));
    window.dispatchEvent(new Event("focus"));
  });
  const popup = await popupEvent;
  await expect(popup.getByRole("heading", { name: "Wiss AI" })).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("data-popup-attempts", "2");
  expect(context.pages()).toHaveLength(2);
  await popup.close();
  await expect(page.getByRole("heading", { name: "Wiss AI" })).toBeVisible();
  await expect(page.getByRole("alert").filter({ hasText: "A separate window couldn't be opened." })).toHaveCount(0);
  await page.evaluate(() => {
    window.dispatchEvent(new Event("blur"));
    window.dispatchEvent(new Event("focus"));
  });
  await expect(page.locator("html")).toHaveAttribute("data-popup-attempts", "2");
  expect(context.pages()).toHaveLength(1);
});

for (const allowed of [false, true]) {
  test(`Chrome site popup permission ${allowed ? "allowed" : "blocked"} governs automatic opening`, async () => {
    const profile = test.info().outputPath("chrome-profile");
    await mkdir(join(profile, "Default"), { recursive: true });
    // Only this disposable browser profile is changed, never the user's Chrome.
    await writeFile(join(profile, "Default", "Preferences"), JSON.stringify({
      profile: { content_settings: { exceptions: { popups: allowed ? {
        "http://127.0.0.1:4350,*": { setting: 1 },
      } : {} } } },
    }));
    const context = await chromium.launchPersistentContext(profile, {
      channel: "chromium",
      headless: true,
      // Playwright normally disables the popup blocker. Test actual Chrome policy.
      ignoreDefaultArgs: ["--disable-popup-blocking"],
    });
    try {
      await setup(context);
      await context.addInitScript(() => {
        const open = window.open.bind(window);
        window.open = ((...args: Parameters<typeof open>) => {
          const active = navigator.userActivation.isActive;
          const result = open(...args);
          console.log("popup-policy-check", JSON.stringify({ active, opened: !!result }));
          return result;
        }) as typeof window.open;
      });
      const chat = context.pages()[0];
      await chat.goto("http://127.0.0.1:4351/meeting-chat");
      const launcherEvent = context.waitForEvent("page");
      const attemptEvent = context.waitForEvent("console", { predicate: (message) => message.text().startsWith("popup-policy-check ") });
      // Register before the click: the popup can load before the tab's page event.
      let openedPages = 0;
      const popupEvent = allowed
        ? context.waitForEvent("page", { predicate: () => ++openedPages === 2 })
        : null;
      await chat.getByRole("link", { name: "Meeting assistant" }).click();
      const launcher = await launcherEvent;
      // Wait for the native attempt before locator assertions execute page code.
      const attempt = JSON.parse((await attemptEvent).text().slice("popup-policy-check ".length));
      expect(attempt).toEqual({ active: false, opened: allowed });
      if (popupEvent) {
        const popup = await popupEvent;
        await expect(popup).toHaveURL(new RegExp(`${path}\\?window=1$`));
        await expect(popup.getByRole("heading", { name: "Wiss AI" })).toBeVisible();
        expect(await popup.evaluate(() => ({ width: innerWidth, height: innerHeight }))).toEqual({ width: 560, height: 460 });
        await expect.poll(() => launcher.isClosed()).toBe(true);
        await expectNoHorizontalOverflow(popup);
        await popup.screenshot({ path: test.info().outputPath("allowed-popup.png") });
      } else {
        await expect(launcher.getByRole("heading", { name: "Wiss AI" })).toBeVisible();
        await expect(launcher).toHaveURL(new RegExp(`${path}$`));
        expect(context.pages()).toHaveLength(2);
      }
    } finally {
      await context.close();
    }
  });
}

test("Chrome opens a working PiP assistant even when ordinary popups are blocked", async ({ context, page }) => {
  await setup(context, "en", false);
  // CDP request interception stalls image/font requests in Chrome's PiP target.
  // Stub the owning page's API clients here, leaving real asset loading intact.
  await page.addInitScript(({ info, segment }) => {
    window.open = () => null;
    const fetch = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input), location.href);
      if (!url.pathname.startsWith("/api/v1/")) return fetch(input, init);
      if (url.pathname.endsWith("/assistant/events")) {
        const event = JSON.parse(String(init?.body ?? "{}"));
        return Response.json(event.t === "help_now" ? {
          fired: true,
          suggestion: { id: "pip-suggestion", trigger: "manual", text: "Let's confirm the scope before setting the launch date.", rationale: "The launch date is still open.", source_document: null },
        } : { fired: false });
      }
      if (url.pathname.endsWith(`/${info.session_id}/assistant`)) return Response.json(info);
      if (url.pathname.endsWith(`/${info.session_id}/live`)) return Response.json({ status: "capturing", replace: true, segments: [segment] });
      return Response.json({ code: "unauthenticated" }, { status: 401 });
    };
    window.EventSource = class extends EventTarget {
      static CLOSED = 2;
      readyState = 1;
      timer: ReturnType<typeof setTimeout>;
      constructor() {
        super();
        this.timer = setTimeout(() => this.dispatchEvent(new MessageEvent("ready", { data: JSON.stringify(info) })), 0);
      }
      close() {
        clearTimeout(this.timer);
        this.readyState = 2;
      }
    } as unknown as typeof EventSource;
  }, { info, segment });
  await page.goto(path);
  const launch = page.getByRole("button", { name: "Open in a small window" });
  await expect(launch).toBeVisible();
  await page.getByRole("button", { name: "What should I say?" }).click();
  await expect(page.getByText("Let's confirm the scope before setting the launch date.")).toBeVisible();
  const pipEvent = context.waitForEvent("page");
  await launch.click();
  const pip = await pipEvent;
  await expect(pip.getByRole("heading", { name: "Wiss AI" })).toBeVisible();
  expect(page.isClosed()).toBe(false);
  await pip.setViewportSize({ width: 560, height: 460 });
  // Existing suggestions survive moving into PiP and returning to the tab.
  await expect(pip.getByText("Let's confirm the scope before setting the launch date.")).toBeVisible();
  await pip.getByRole("switch").click();
  await expect(pip.getByRole("log")).toContainText(segment.text);
  const logo = pip.locator('img[src*="mark.webp"]');
  await expect.poll(() => logo.evaluate((img) => (img as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
  await expectNoHorizontalOverflow(pip);
  await pip.screenshot({ path: test.info().outputPath("pip-assistant.png"), animations: "disabled", timeout: 5000 });
  await page.getByRole("button", { name: "Focus assistant window" }).click();
  expect(context.pages()).toHaveLength(2);
  await expect(pip.getByText("Let's confirm the scope before setting the launch date.")).toBeVisible();
  await pip.getByRole("button", { name: "Close the assistant (recording continues)" }).click();
  await expect.poll(() => pip.isClosed()).toBe(true);
  expect(page.isClosed()).toBe(false);
  await expect(launch).toBeVisible();
  await expect(page.getByText("Let's confirm the scope before setting the launch date.")).toBeVisible();
  await expect(page.getByRole("log")).toContainText(segment.text);
});

for (const failure of ["blocked", "throws"] as const) {
  test(`automatic popup ${failure}: assistant works without an Open button`, async ({ context, page }) => {
    const { sessionRequests } = await setup(context);
    await page.addInitScript((mode) => {
      Object.defineProperty(window, "documentPictureInPicture", { value: {
        requestWindow: () => Promise.reject(new DOMException("Denied", "NotAllowedError")),
        window: null,
      } });
      window.open = () => {
        if (mode === "throws") throw new DOMException("Denied", "SecurityError");
        return null;
      };
    }, failure);
    if (failure === "blocked") await page.setViewportSize({ width: 320, height: 568 });
    await page.goto(path);
    await expect(page.getByRole("heading", { name: "Wiss AI" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Open floating assistant" })).toHaveCount(0);
    await expect(page.getByRole("link", { name: "Open assistant here" })).toHaveCount(0);
    await expect(page).toHaveURL(new RegExp(`${path}$`));
    await page.getByRole("button", { name: "What should I say?" }).click();
    await expect(page.getByText("Let's confirm the scope before setting the launch date.")).toBeVisible();
    await page.getByRole("button", { name: "Open in a small window" }).click();
    await expect(page.getByRole("alert").filter({ hasText: "A separate window couldn't be opened." })).toBeVisible();
    await expect.poll(() => sessionRequests.filter((url) => url.endsWith("/assistant/stream")).length).toBe(1);
    await expect(page.getByText("Let's confirm the scope before setting the launch date.")).toBeVisible();
    await expectNoHorizontalOverflow(page);
    await page.screenshot({ path: test.info().outputPath(`window-${failure}.png`), animations: "disabled" });
    expect(context.pages()).toHaveLength(1);
  });
}

test("clicking a chat link automatically opens the small window and closes its intermediate tab", async ({ context, page }) => {
  await setup(context);
  await page.goto("/login");
  const launcherEvent = context.waitForEvent("page");
  await page.evaluate((url) => {
    const link = document.createElement("a");
    link.href = url;
    link.target = "_blank";
    link.rel = "noopener";
    link.textContent = "Meeting assistant";
    document.body.append(link);
  }, path);
  await page.getByRole("link", { name: "Meeting assistant", exact: true }).click();
  const launcher = await launcherEvent;
  const popup = await context.waitForEvent("page", { predicate: (candidate) => candidate !== launcher });
  await expect(popup.getByRole("heading", { name: "Wiss AI" })).toBeVisible();
  await expect(popup).toHaveURL(new RegExp(`${path}\\?window=1$`));
  expect(await popup.evaluate(() => ({ width: innerWidth, height: innerHeight }))).toEqual({ width: 560, height: 460 });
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

test("expired API authentication in the blocked launcher preserves automatic launch after sign-in", async ({ context, page }) => {
  await setup(context);
  await page.addInitScript(() => { window.open = () => null; });
  await context.route(`**/api/v1/sessions/${id}/assistant`, async (route) => {
    await context.clearCookies({ name: "sb-127-auth-token" });
    await route.fulfill({ status: 401, json: { code: "unauthenticated" } });
  });
  await page.goto(path);
  await expect(page).toHaveURL(new RegExp("/login\\?next="));
  expect(new URL(page.url()).searchParams.get("next")).toBe(path);
});

for (const locale of ["en", "he"]) {
  for (const width of [1440, 390]) {
    test(`live meeting notes update and survive completion ${locale} ${width}px`, async ({ context, page }) => {
      await setup(context, locale);
      await page.setViewportSize({ width, height: 1000 });
      await page.clock.install();
      let status = "capturing";
      let notes: LiveNotesSnapshot | null = null;
      let source = [segment];
      let generations = 0;
      let fail = false;
      const errors: string[] = [];
      page.on("pageerror", error => errors.push(error.message));
      await context.route(`**/api/v1/sessions/${id}/**`, async route => {
        const url = new URL(route.request().url());
        if (url.pathname.endsWith("/assistant")) return route.fulfill({ json: { ...info, status } });
        if (url.pathname.endsWith("/live")) return route.fulfill({ json: { status, replace: true, segments: source } });
        if (url.pathname.endsWith("/notes")) return route.fulfill({ json: { notes, updating: false } });
        if (url.pathname.endsWith("/events") && route.request().postDataJSON().t === "live_notes") {
          generations++;
          if (fail) return route.fulfill({ status: 503, json: { code: "unavailable" } });
          notes = {
            summary: locale === "he" ? "הצוות דן בהשקת המוצר ובתוכנית הבדיקות." : "The team discussed the product launch and testing plan.",
            key_points: ["The launch scope includes reporting and exports."],
            decisions: generations > 1 ? ["Launch is scheduled for Friday."] : [],
            action_items: [{ text: "Prepare the test plan.", owner: null, due: "Thursday" }],
            open_questions: ["Who will approve the release?"],
            as_of_ms: source.at(-1)!.end_ms, revision: generations, updated_at: new Date().toISOString(),
          };
          return route.fulfill({ json: { notes, updating: false } });
        }
        return route.fallback();
      });
      await page.goto(`/live/${id}`);
      await expect(page.getByText("The launch scope includes reporting and exports.")).toBeVisible();
      await expect(page.getByText(locale === "en" ? "Owner unconfirmed" : "ללא אחראי מאומת", { exact: false })).toBeVisible();
      expect(generations).toBe(1);
      await page.clock.fastForward(35_000);
      expect(generations).toBe(1);
      source = [...source, { ...segment, start_ms: 5000, end_ms: 8000, text: "We agree to launch on Friday." }];
      await page.clock.fastForward(35_000);
      await expect(page.getByText("Launch is scheduled for Friday.")).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      const mark = page.locator('main img[src*="mark.webp"]');
      await expect.poll(() => mark.first().evaluate(img => (img as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
      await page.screenshot({ path: test.info().outputPath(`live-notes-${locale}-${width}.png`), fullPage: true });
      if (locale === "en" && width === 1440) {
        const accessibility = await new AxeBuilder({ page }).include("main").analyze();
        expect(accessibility.violations).toEqual([]);
        fail = true;
        source = [...source, { ...segment, start_ms: 9000, end_ms: 12000, text: "Let's review the plan." }];
        await page.clock.fastForward(35_000);
        await expect(page.getByRole("alert").filter({ hasText: "Notes couldn't update" })).toBeVisible();
        await expect(page.getByText("Launch is scheduled for Friday.")).toBeVisible();
      }
      status = "captured";
      await page.clock.fastForward(12_000);
      await expect(page.getByText(locale === "en" ? "Preparing the final transcript and summary" : "מכין את התמלול והסיכום הסופיים")).toBeVisible();
      const atEnd = generations;
      await page.clock.fastForward(40_000);
      expect(generations).toBe(atEnd);
      await expect(page.getByText("Launch is scheduled for Friday.")).toBeVisible();
      status = "ready";
      await page.clock.fastForward(12_000);
      await expect(page.getByText(locale === "en" ? "Meeting ready" : "הפגישה מוכנה")).toBeVisible();
      await page.reload();
      await expect(page.getByText("Launch is scheduled for Friday.")).toBeVisible();
      expect(errors).toEqual([]);
    });
  }
}
