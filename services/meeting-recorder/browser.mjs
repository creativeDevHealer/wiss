import { chromium } from "playwright-core";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

export async function openBrowser() {
  const profile = await mkdtemp(path.join(tmpdir(), "wiss-chromium-"));
  let context;
  try { context = await chromium.launchPersistentContext(profile, {
    executablePath: process.env.CHROMIUM_PATH || "/usr/bin/chromium",
    headless: false,
    chromiumSandbox: process.env.CHROMIUM_SANDBOX !== "false",
    ignoreDefaultArgs: ["--mute-audio", "--enable-automation"],
    viewport: null, locale: "en-US", permissions: ["microphone", "camera"],
    args: ["--kiosk", "--window-position=0,0", "--window-size=1280,720", "--force-device-scale-factor=1",
      "--autoplay-policy=no-user-gesture-required", "--no-first-run", "--disable-session-crashed-bubble",
      "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream",
      "--use-file-for-fake-video-capture=/app/cover.y4m"],
  }); } catch (err) { await rm(profile, { recursive: true, force: true }); throw err; }
  const browser = { async close() { try { await context.close(); } finally { await rm(profile, { recursive: true, force: true }); } } };
  try {
    // Kiosk mode applies to the startup window, not a later new-context window.
    const page = context.pages()[0] || await context.newPage();
    page.setDefaultTimeout(5000);
    return { browser, page };
  } catch (err) { await browser.close(); throw err; }
}
