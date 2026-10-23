// The payment form's failure paths, with Stripe stubbed: a loadActions error
// must reach the failed state with a SAFE stage+code (never the message, which
// can carry the client secret), and the init timeout must reach it too — the
// first cut of the diagnostics set `cancelled` before failing, which left the
// timeout stuck on the spinner forever.
import { build } from "esbuild";
import { chromium, expect } from "@playwright/test";
import { createServer } from "node:http";
import assert from "node:assert/strict";

const MOCKS = {
  "stripe-pure": `
    export function loadStripe() {
      const mode = new URLSearchParams(location.search).get("mode");
      if (mode === "hang") return new Promise(() => {});
      return Promise.resolve({
        initCheckoutElementsSdk() {
          return {
            loadActions: () => Promise.resolve({
              type: "error",
              // The message deliberately looks like a leaked secret: the UI
              // and console must never show it.
              error: { message: "boom cs_live_LEAKME_secret_123", code: "probe_failed_code" },
            }),
            on() {}, changeAppearance() {},
          };
        },
      });
    }`,
  i18n: `
    const t = (k) => k; t.locale = "he"; t.dir = "rtl"; t.rich = (k) => k;
    export const useT = () => t;`,
  sheet: `
    import React from "react";
    export const PillButton = ({ children, onClick, disabled }) =>
      React.createElement("button", { onClick, disabled }, children);
    export const useFrameBusy = () => () => {};`,
  misc: `
    import React from "react";
    export const Button = ({ children, onClick }) => React.createElement("button", { onClick }, children);
    export const Spinner = () => React.createElement("span", null, "spin");
    export const CreditCard = () => null; export const Lock = () => null;
    export const payErrorText = () => "pay-error";
    export const formatAgorot = (v) => (v === null ? null : String(v));`,
};

const compiled = await build({
  entryPoints: ["tests/ui/payment-form-entry.tsx"], bundle: true, write: false, platform: "browser", format: "esm", jsx: "automatic",
  define: { "process.env.NODE_ENV": '"production"', "process.env": "{}" },
  plugins: [{ name: "mocks", setup(b) {
    const route = (filter, key) => b.onResolve({ filter }, () => ({ path: key, namespace: "mock" }));
    route(/^@stripe\/stripe-js\/pure$/, "stripe-pure");
    route(/^@stripe\/stripe-js$/, "stripe-pure");
    route(/^@\/lib\/i18n\/client$/, "i18n");
    route(/CheckoutSheet$/, "sheet");
    route(/^@\/(components\/icons|components\/ui\/Button|components\/ui\/Spinner|lib\/payment-errors|lib\/usePlans)$/, "misc");
    b.onLoad({ filter: /.*/, namespace: "mock" }, ({ path }) => ({
      loader: "jsx", resolveDir: process.cwd(),
      contents: path === "misc" ? MOCKS.misc : MOCKS[path] ?? MOCKS.misc,
    }));
  } }],
});

const server = createServer((req, res) => {
  if (req.url.startsWith("/test.js")) { res.writeHead(200, { "content-type": "text/javascript" }); res.end(compiled.outputFiles[0].text); return; }
  res.writeHead(200, { "content-type": "text/html" });
  res.end(`<!doctype html><html dir="rtl"><head><meta charset="utf-8"></head><body><div id="root"></div><script type="module" src="/test.js"></script></body></html>`);
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const origin = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({ channel: "chromium", headless: true });
try {
  // 1) loadActions returns an error: failed state, stage+safe code only.
  {
    const page = await browser.newPage();
    const logs = [];
    page.on("console", (m) => logs.push(m.text()));
    await page.goto(`${origin}/?mode=error`);
    await expect(page.getByText("plat.checkout.formFailed")).toBeVisible();
    await expect(page.getByText("loadActions (Error)")).toBeVisible();
    const body = await page.locator("body").innerText();
    assert.ok(!body.includes("LEAKME"), "the error message must never reach the screen");
    assert.ok(!logs.some((l) => l.includes("LEAKME")), "the error message must never reach the console");
    assert.ok(logs.some((l) => l.includes("[checkout] form failed")), "the failure must be logged");
    await page.close();
    console.log("PASS loadActions error: failed state, safe label, no secret anywhere");
  }
  // 2) The 20-second init timeout must land on failed, not hang on the spinner.
  {
    const page = await browser.newPage();
    await page.goto(`${origin}/?mode=hang`);
    await expect(page.getByText("plat.checkout.formLoading")).toBeVisible();
    await expect(page.getByText("plat.checkout.formFailed")).toBeVisible({ timeout: 25_000 });
    await expect(page.getByText("init_timeout_20s")).toBeVisible();
    await page.close();
    console.log("PASS init timeout: reaches the failed state with its stage named");
  }
} finally { await browser.close(); await new Promise((r) => server.close(r)); }
