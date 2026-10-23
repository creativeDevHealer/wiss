// Failure-path harness for the REAL PaymentForm component, with Stripe
// stubbed. QA ONLY — never deployed, and run only as a local server for
// inspection in the CUA browser (no headless automation here).
//
//   node tests/qa/payment-form-failure-harness.mjs   → http://127.0.0.1:4780
//
// Modes, chosen by query string:
//   /?mode=error  Stripe resolves but loadActions returns an error whose
//                 message LOOKS like a leaked secret ("cs_live_LEAKME…").
//                 Expected on screen: the failed card with "loadActions"
//                 and NO trace of LEAKME anywhere (DOM or console).
//   /?mode=hang   Stripe never resolves. Expected: the loading spinner, and
//                 after the 20-second init timeout the failed card with
//                 "init_timeout_20s" — never a spinner that stays forever.
import { build } from "esbuild";
import { createServer } from "node:http";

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
              error: { message: "boom cs_live_LEAKME_secret_123", code: "cs_live_LEAKME_secret_123" },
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
  entryPoints: ["tests/qa/payment-form-entry.tsx"], bundle: true, write: false, platform: "browser", format: "esm", jsx: "automatic",
  define: { "process.env.NODE_ENV": '"production"', "process.env": "{}" },
  plugins: [{ name: "mocks", setup(b) {
    const route = (filter, key) => b.onResolve({ filter }, () => ({ path: key, namespace: "mock" }));
    route(/^@stripe\/stripe-js\/pure$/, "stripe-pure");
    route(/^@stripe\/stripe-js$/, "stripe-pure");
    route(/^@\/lib\/i18n\/client$/, "i18n");
    route(/CheckoutSheet$/, "sheet");
    route(/^@\/(components\/icons|components\/ui\/Button|components\/ui\/Spinner|lib\/payment-errors|lib\/usePlans)$/, "misc");
    b.onLoad({ filter: /.*/, namespace: "mock" }, ({ path }) => ({
      loader: "jsx", resolveDir: process.cwd(), contents: MOCKS[path] ?? MOCKS.misc,
    }));
  } }],
});

const server = createServer((req, res) => {
  if (req.url.startsWith("/test.js")) { res.writeHead(200, { "content-type": "text/javascript" }); res.end(compiled.outputFiles[0].text); return; }
  res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
  res.end(`<!doctype html><html lang="he" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<style>body{font:14px system-ui;max-width:560px;margin:24px auto;padding:0 16px}nav a{margin-inline-end:12px}</style></head>
<body><nav><a href="/?mode=error">mode=error (loadActions)</a><a href="/?mode=hang">mode=hang (timeout 20s)</a></nav>
<div id="root"></div><script type="module" src="/test.js"></script></body></html>`);
});
server.listen(4780, "127.0.0.1", () => {
  console.log("PaymentForm failure harness at http://127.0.0.1:4780 (?mode=error | ?mode=hang)");
});
