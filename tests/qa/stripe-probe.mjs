// Local Stripe-init probe. QA ONLY — never deployed.
//
// Serves ONE page on 127.0.0.1 that replays Wiss's embedded-checkout
// initialisation stage by stage against a REAL checkout session:
//   dahlia script → Stripe(pk) → initCheckoutElementsSdk → loadActions →
//   getSession → createPaymentElement(accordion) → ready/loaderror
// with a timestamped result line per stage. It never calls confirm and never
// collects a card. The publishable key and client secret are PASTED at
// runtime and live only in that page's memory — nothing here or in logs
// holds a secret, and session_* / client_secret values are redacted from
// any error text before display.
//
//   node tests/qa/stripe-probe.mjs      → http://127.0.0.1:4779
import { createServer } from "node:http";

const PAGE = /* html */ `<!doctype html>
<html lang="he" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Wiss Stripe probe</title>
<style>
  body { font: 14px/1.5 system-ui, sans-serif; margin: 0 auto; max-width: 720px; padding: 24px 16px; background: #fafbfe; color: #16203a; }
  h1 { font-size: 1.1rem; } .note { color: #5b6478; font-size: .8rem; }
  label { display: block; margin-top: 10px; font-weight: 600; font-size: .85rem; }
  input[type=password], input[type=text] { width: 100%; box-sizing: border-box; padding: 8px 10px; border: 1px solid #c9d2e4; border-radius: 8px; font-family: monospace; }
  button { margin-top: 14px; padding: 10px 18px; border: 0; border-radius: 999px; background: #3068ff; color: #fff; font-weight: 700; cursor: pointer; }
  #log { margin-top: 18px; display: grid; gap: 4px; }
  .row { padding: 6px 10px; border-radius: 8px; background: #fff; border: 1px solid #e3e8f2; font-family: monospace; font-size: .78rem; white-space: pre-wrap; word-break: break-word; }
  .ok { border-color: #9ad6ae; } .bad { border-color: #f0a099; background: #fff5f4; }
  #mount { margin-top: 18px; min-height: 40px; border: 1px dashed #c9d2e4; border-radius: 12px; padding: 10px; background: #fff; }
  .opts { margin-top: 8px; font-size: .82rem; }
</style></head><body>
<h1>Wiss embedded-checkout probe · 127.0.0.1 בלבד</h1>
<p class="note">מדביקים publishable key ו-client_secret של session פתוח (cs_live_…_secret_…), ומריצים. אין confirm, אין איסוף כרטיס, שום ערך לא נשלח לשום מקום מלבד Stripe. ערכי secret מוסתרים מכל פלט שגיאה.</p>
<label>Publishable key <input id="pk" type="text" autocomplete="off" placeholder="pk_live_…"></label>
<label>Client secret <input id="cs" type="password" autocomplete="off" placeholder="cs_live_…_secret_…"></label>
<div class="opts">
  <label style="display:inline;font-weight:400"><input id="font" type="checkbox" checked> פונט האתר (כמו בייצור)</label>
  <label style="display:inline;font-weight:400;margin-inline-start:12px"><input id="appearance" type="checkbox" checked> Appearance של Wiss</label>
</div>
<button id="run">הרצת שלבים</button>
<div id="log"></div>
<div id="mount"></div>
<script>
const logEl = document.getElementById("log");
const t0 = () => performance.now();
function redact(s) {
  return String(s ?? "")
    .replace(/cs_(live|test)_[A-Za-z0-9_]+/g, "cs_[redacted]")
    .replace(/_secret_[A-Za-z0-9]+/g, "_secret_[redacted]")
    .replace(/(pk|sk|rk)_(live|test)_[A-Za-z0-9]+/g, "$1_[redacted]");
}
function line(ok, stage, start, detail) {
  const el = document.createElement("div");
  el.className = "row " + (ok ? "ok" : "bad");
  el.textContent = (ok ? "OK  " : "FAIL") + " · " + stage + " · " + Math.round(performance.now() - start) + "ms" + (detail ? " · " + redact(detail) : "");
  logEl.appendChild(el);
}
function describeError(e) {
  if (!e) return "(empty)";
  const f = (k) => (typeof e[k] === "string" ? k + "=" + e[k] : null);
  const fields = [f("type"), f("code"), f("name")].filter(Boolean).join(" ");
  const msg = typeof e.message === "string" ? e.message : JSON.stringify(e);
  return (fields ? fields + " · " : "") + msg;
}
// The exact element options the app uses (PaymentForm.tsx ACCORDION_OPTIONS).
const ACCORDION_OPTIONS = {
  layout: { type: "accordion", defaultCollapsed: false, radios: "never", spacedAccordionItems: true },
  paymentMethodOrder: ["apple_pay", "google_pay", "card"],
  wallets: { applePay: "auto", googlePay: "auto", link: "never" },
  fields: { billingDetails: { address: "if_required" } },
};
// A static rendering of wissAppearance() with the light theme's resolved colours.
const WISS_APPEARANCE = {
  theme: "stripe", labels: "floating",
  variables: {
    fontFamily: '"Talent FS", "Segoe UI", system-ui, sans-serif', fontSizeBase: "14px",
    colorPrimary: "rgb(48, 104, 255)", colorBackground: "rgb(255, 255, 255)", colorText: "rgb(22, 32, 58)",
    colorDanger: "rgb(217, 48, 37)", borderRadius: "12px", spacingUnit: "4px", gridRowSpacing: "12px",
  },
};
const FONTS = [{ family: "Talent FS", src: "url(https://app.wiss.co.il/fonts/TalentFS-400.woff2)", weight: "400", display: "swap" }];

// Reachability of the hosts the custom-checkout controller talks to. An
// extension or network filter that blocks one fails FAST with a TypeError,
// while a clean profile returns an (opaque) response — this is what tells a
// browser-profile block apart from a slow Stripe backend when loadActions
// hangs. no-cors: we only need "was the request allowed to leave".
async function connectivity() {
  const hosts = [
    "https://js.stripe.com/dahlia/stripe.js",
    "https://api.stripe.com/healthcheck",
    "https://merchant-ui-api.stripe.com/",
    "https://r.stripe.com/b",
  ];
  for (const url of hosts) {
    const start = t0();
    try {
      await fetch(url, { mode: "no-cors", cache: "no-store" });
      line(true, "reach " + new URL(url).host, start);
    } catch (e) {
      line(false, "reach " + new URL(url).host, start, "blocked at the browser/network level (" + (e && e.name) + ")");
    }
  }
}

document.getElementById("run").onclick = async () => {
  logEl.textContent = "";
  document.getElementById("mount").textContent = "";
  const pk = document.getElementById("pk").value.trim();
  const cs = document.getElementById("cs").value.trim();
  if (!pk || !cs) { line(false, "input", t0(), "missing pk or client_secret"); return; }
  await connectivity();

  let start = t0();
  try {
    await new Promise((resolve, reject) => {
      if (window.Stripe) return resolve();
      const s = document.createElement("script");
      s.src = "https://js.stripe.com/dahlia/stripe.js";
      s.onload = resolve; s.onerror = () => reject(new Error("script blocked"));
      document.head.appendChild(s);
    });
    line(true, "dahlia script", start);
  } catch (e) { line(false, "dahlia script", start, describeError(e)); return; }

  start = t0();
  let stripe;
  try { stripe = window.Stripe(pk, { locale: "he" }); line(true, "Stripe(pk)", start); }
  catch (e) { line(false, "Stripe(pk)", start, describeError(e)); return; }

  start = t0();
  let checkout;
  try {
    checkout = stripe.initCheckoutElementsSdk({
      clientSecret: cs,
      elementsOptions: {
        loader: "never",
        ...(document.getElementById("appearance").checked ? { appearance: WISS_APPEARANCE } : {}),
        ...(document.getElementById("font").checked ? { fonts: FONTS } : {}),
      },
    });
    line(true, "initCheckoutElementsSdk", start);
  } catch (e) { line(false, "initCheckoutElementsSdk", start, describeError(e)); return; }

  start = t0();
  let actions;
  try {
    const r = await Promise.race([
      checkout.loadActions(),
      new Promise((_, rej) => setTimeout(() => rej(new Error("loadActions timeout 25s")), 25000)),
    ]);
    if (r.type === "error") { line(false, "loadActions", start, describeError(r.error)); return; }
    actions = r.actions;
    line(true, "loadActions", start);
  } catch (e) { line(false, "loadActions", start, describeError(e)); return; }

  start = t0();
  try {
    const s = actions.getSession();
    line(true, "getSession", start, "currency=" + s.currency + " total=" + (s.total && s.total.total && s.total.total.amount) + " livemode≈" + String(cs.startsWith("cs_live")));
  } catch (e) { line(false, "getSession", start, describeError(e)); }

  start = t0();
  try {
    const el = checkout.createPaymentElement(ACCORDION_OPTIONS);
    const done = new Promise((resolve, reject) => {
      el.on("ready", resolve);
      el.on("loaderror", (ev) => reject((ev && ev.error) || new Error("loaderror")));
      setTimeout(() => reject(new Error("element ready timeout 25s")), 25000);
    });
    el.mount("#mount");
    await done;
    line(true, "createPaymentElement ready", start);
    const note = document.createElement("div");
    note.className = "row ok";
    note.textContent = "הטופס עלה. לא מבצעים confirm — זה סוף הבדיקה.";
    logEl.appendChild(note);
  } catch (e) { line(false, "createPaymentElement", start, describeError(e)); }
};
</script></body></html>`;

const server = createServer((req, res) => {
  res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
  res.end(PAGE);
});
server.listen(4779, "127.0.0.1", () => {
  console.log("Stripe probe ready at http://127.0.0.1:4779 (127.0.0.1 only, no confirm, no secrets stored)");
});
