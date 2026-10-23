// QA ONLY — the REAL PaymentForm with the REAL @stripe/stripe-js, served on
// 127.0.0.1 for inspection in the CUA browser. Only app infrastructure is
// stubbed (i18n, buttons, icons); nothing Stripe-related is. The page carries
// the site's compiled globals.css, so wissAppearance() reads the same tokens
// it reads in production. No secret appears here or in the bundle; pk and
// client_secret are typed into the page at run time. confirm is hard-blocked.
//
//   node tests/qa/payment-form-live-harness.mjs   → http://127.0.0.1:4781
import { build } from "esbuild";
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import postcss from "postcss";
import tailwind from "@tailwindcss/postcss";

const css = (await postcss([tailwind()]).process(readFileSync("src/app/globals.css", "utf8"), { from: "src/app/globals.css" })).css;

const MOCKS = {
  i18n: `
    const table = {
      "plat.checkout.formLoading": "טוענים את טופס התשלום…",
      "plat.checkout.formFailed": "טופס התשלום לא נטען.",
      "plat.checkout.openPaymentPage": "לדף התשלום",
      "plat.checkout.paying": "מעבדים…",
      "plat.checkout.consentFailed": "רישום ההסכמה נכשל.",
      "plat.checkout.payError.generic": "התשלום לא עבר.",
      "plat.checkout.quickLoading": "טוענים אפשרויות מהירות…",
      "plat.checkout.cardLoading": "טוענים את טופס הכרטיס…",
      "plat.checkout.payByCard": "תשלום בכרטיס",
      "plat.checkout.orPayByCard": "או בכרטיס",
      "plat.checkout.processedBy": "הסליקה מאובטחת על ידי Stripe",
    };
    const t = (k) => table[k] ?? k; t.locale = "he"; t.dir = "rtl"; t.rich = (k) => table[k] ?? k;
    export const useT = () => t;`,
  sheet: `
    import React from "react";
    export const PillButton = ({ children, onClick, disabled, busy }) =>
      React.createElement("button", { onClick, disabled, style: { width: "100%", padding: 12, borderRadius: 999 } }, busy ? "…" : children);
    export const useFrameBusy = () => () => {};`,
  misc: `
    import React from "react";
    export const Button = ({ children, onClick }) => React.createElement("button", { onClick }, children);
    export const Spinner = () => React.createElement("span", null, "⏳");
    export const CreditCard = () => null; export const Lock = () => null;
    export const payErrorText = (t, e) => "שגיאת תשלום (" + (e && (e.code || e.declineCode) || "?") + ")";
    export const formatAgorot = (v, locale) => (v === null || v === undefined ? null : "₪" + Math.trunc(v / 100));`,
};

const compiled = await build({
  entryPoints: ["tests/qa/payment-form-live-entry.tsx"], bundle: true, write: false, platform: "browser", format: "esm", jsx: "automatic",
  define: { "process.env.NODE_ENV": '"production"', "process.env": "{}" },
  plugins: [{ name: "mocks", setup(b) {
    const route = (filter, key) => b.onResolve({ filter }, () => ({ path: key, namespace: "mock" }));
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
<style>${css}</style><style>body{padding:20px 14px;background:var(--page);color:var(--ink)}input{border:1px solid var(--line);border-radius:8px;padding:8px 10px;font-family:monospace}button{border:1px solid var(--line);border-radius:999px;padding:8px 14px;background:var(--surface);cursor:pointer}</style>
</head><body><div id="root"></div><script type="module" src="/test.js"></script></body></html>`);
});
server.listen(4781, "127.0.0.1", () => {
  console.log("Live PaymentForm harness at http://127.0.0.1:4781 (real SDK, confirm blocked)");
});
