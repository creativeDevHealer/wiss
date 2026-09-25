import { defineConfig, devices } from "@playwright/test";

// Isolated UI coverage: no production auth, database, or meeting provider calls.
export default defineConfig({
  testDir: "tests/ui",
  testMatch: "assistant.spec.ts",
  timeout: 60_000,
  expect: { timeout: 15_000 },
  workers: 1,
  reporter: "list",
  use: {
    ...devices["Desktop Chrome"],
    // Exercise actual browser windows, including Document Picture-in-Picture.
    channel: "chromium",
    baseURL: "http://127.0.0.1:4350",
    screenshot: "only-on-failure",
    // Snapshot scripts can grant user activation and mask Chrome's popup blocker.
    trace: "off",
  },
  webServer: [
    {
      command: "node tests/ui/auth-server.mjs",
      url: "http://127.0.0.1:4351/health",
    },
    {
      command: "node node_modules/next/dist/bin/next dev --webpack --hostname 127.0.0.1 --port 4350",
      url: "http://127.0.0.1:4350/login",
      timeout: 180_000,
      env: {
        NEXT_PUBLIC_SUPABASE_URL: "http://127.0.0.1:4351",
        NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: "ui-test-only",
        SUPABASE_SERVICE_ROLE_KEY: "ui-test-only",
        DATABASE_URL: "postgres://unused:unused@127.0.0.1:1/unused",
      },
    },
  ],
});
