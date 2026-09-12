import { defineConfig, devices } from "@playwright/test";

/**
 * Browser flows and accessibility. §18.4, §23.1
 *
 * Runs against an app that is already up — CI builds and starts it with stub
 * providers (USE_STUB_PROVIDERS=true) and a local Supabase stack; locally, point
 * APP_URL at a running dev server. The suites create their own accounts through
 * the Supabase admin API (SUPABASE_SERVICE_ROLE_KEY) and drive the pipeline
 * through /api/v1/jobs/run (CRON_SECRET), exactly as scripts/test.mjs does.
 *
 *   npx playwright test
 *
 * One worker: the flows share one job queue, and each drains it.
 */
export default defineConfig({
  testDir: "tests/e2e",
  timeout: 180_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [["list"], ["html", { open: "never" }]] : "list",
  use: {
    baseURL: process.env.APP_URL ?? "http://localhost:3000",
    locale: "he-IL",
    timezoneId: "Asia/Jerusalem",
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    permissions: ["microphone"],
    launchOptions: {
      // A synthetic microphone and screen source, so /record can run headless.
      args: [
        "--use-fake-device-for-media-stream",
        "--use-fake-ui-for-media-stream",
        "--auto-select-desktop-capture-source=Entire screen",
      ],
    },
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } } }],
});
