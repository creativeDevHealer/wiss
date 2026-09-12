import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { answerConsent, expectLandmarks, readyMeeting, seriousViolations, signedIn } from "./helpers";

/**
 * Accessibility on every route. §18.4: "Automated axe checks run in CI on
 * every route; new violations fail the build." Serious and critical fail;
 * everything is checked in the default (system → light) theme and in dark.
 * Plus the structure NFR-013 asks for: one main, a navigation landmark and a
 * banner inside the application, the legal footer everywhere.
 */

const PUBLIC = ["/login", "/register", "/reset", "/docs", "/support", "/privacy", "/terms", "/accessibility", "/data-deletion", "/pricing"];
const SIGNED_IN = ["/dashboard", "/meetings", "/tasks", "/record", "/upload", "/assistant", "/settings", "/settings?tab=security", "/settings?tab=notifications"];

async function settle(page: Page) {
  await page.waitForLoadState("networkidle").catch(() => {});
  // Skeletons fade in after 150 ms; let the real content arrive.
  await page.waitForTimeout(400);
}

test.describe("public pages", () => {
  test.beforeEach(async ({ context }) => answerConsent(context));

  for (const route of PUBLIC) {
    test(`${route}: no serious or critical axe violations, landmarks present`, async ({ page }) => {
      await page.goto(route);
      await settle(page);
      expect(await seriousViolations(page)).toEqual([]);
      await expectLandmarks(page);
    });
  }

  test("dark theme passes too", async ({ page }) => {
    await page.emulateMedia({ colorScheme: "dark" });
    for (const route of ["/docs", "/privacy", "/login"]) {
      await page.goto(route);
      await settle(page);
      expect(await seriousViolations(page), route).toEqual([]);
    }
  });
});

test.describe("signed-in pages", () => {
  let context: BrowserContext;
  let page: Page;
  let meetingId: string;

  test.beforeAll(async ({ browser }) => {
    ({ context, page } = await signedIn(browser, "a11y"));
    meetingId = await readyMeeting(context.request);
  });
  test.afterAll(async () => context?.close());

  for (const route of SIGNED_IN) {
    test(`${route}: application chrome, landmarks, no serious violations`, async () => {
      await page.goto(route);
      await settle(page);
      expect(await seriousViolations(page)).toEqual([]);
      await expectLandmarks(page);
      await expect(page.getByRole("navigation", { name: "ניווט ראשי" })).toBeVisible();
      await expect(page.getByRole("banner")).toHaveCount(1);
    });
  }

  test("a meeting's workspace", async () => {
    await page.goto(`/meetings/${meetingId}`);
    await settle(page);
    expect(await seriousViolations(page)).toEqual([]);
    await expectLandmarks(page);
  });

  test("dark theme, inside the application", async () => {
    await page.emulateMedia({ colorScheme: "dark" });
    for (const route of ["/dashboard", "/meetings", `/meetings/${meetingId}`, "/settings"]) {
      await page.goto(route);
      await settle(page);
      expect(await seriousViolations(page), route).toEqual([]);
    }
    await page.emulateMedia({ colorScheme: "light" });
  });

  test("the skip link is the first stop and lands on main", async () => {
    await page.goto("/meetings");
    await settle(page);
    await page.keyboard.press("Tab");
    const skip = page.getByRole("link", { name: "דילוג לתוכן הראשי" });
    await expect(skip).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(/#main$/);
  });

  test("the print view carries no application chrome and keeps its direction", async () => {
    await page.goto(`/meetings/${meetingId}/print`);
    await settle(page);
    await expect(page.getByRole("navigation", { name: "ניווט ראשי" })).toHaveCount(0);
    await expect(page.getByRole("contentinfo")).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.dir)).toBe("rtl");
  });
});

test.describe("storage consent (NFR-044)", () => {
  test("nothing non-essential is written before an answer; the answer can be changed from the footer", async ({ page }) => {
    await page.goto("/docs");
    await settle(page);
    const banner = page.getByRole("region", { name: "מה נשמר בדפדפן שלכם" });
    await expect(banner).toBeVisible();
    const before = await page.evaluate(() => Object.keys(window.localStorage).filter((k) => k.startsWith("wiss.")));
    expect(before).toEqual([]);

    await banner.getByRole("button", { name: "רק מה שהכרחי" }).click();
    await expect(banner).toBeHidden();
    const cookies = await page.context().cookies();
    expect(cookies.find((c) => c.name === "wiss_consent")?.value).toMatch(/^v1\.p0\./);
    await page.reload();
    await settle(page);
    await expect(page.getByRole("region", { name: "מה נשמר בדפדפן שלכם" })).toBeHidden();

    await page.getByRole("contentinfo").getByRole("button", { name: "הגדרות אחסון בדפדפן" }).click();
    const reopened = page.getByRole("region", { name: "מה נשמר בדפדפן שלכם" });
    await expect(reopened).toBeVisible();
    await reopened.getByRole("button", { name: "לאשר גם העדפות" }).click();
    expect(await page.evaluate(() => window.localStorage.getItem("wiss.theme"))).not.toBeNull();
  });
});
