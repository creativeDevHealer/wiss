import { useState } from "react";
import { createRoot } from "react-dom/client";
import { PaymentForm, type PaymentSession } from "../../src/components/billing/PaymentForm";

/**
 * QA ONLY. The REAL PaymentForm against the REAL Stripe SDK: everything the
 * bare probe skipped runs here exactly as in production — stripeFor (with its
 * developerTools option), the sdks cache, wissAppearance read live from the
 * page's CSS tokens, fonts(), the mount/card effects and the session report.
 * pk and client_secret are typed in the browser only; confirm is hard-blocked
 * by a beforeConfirm that always rejects, so nothing can be charged even by
 * an accidental click.
 */
function Harness() {
  const [pk, setPk] = useState("");
  const [cs, setCs] = useState("");
  const [session, setSession] = useState<PaymentSession | null>(null);
  const [epoch, setEpoch] = useState(0);
  const [shown, setShown] = useState(true);
  const [log, setLog] = useState<string[]>([]);
  const add = (m: string) => setLog((l) => [...l, `${new Date().toISOString().slice(11, 19)} ${m}`]);

  return (
    <div style={{ maxWidth: 560, margin: "0 auto" }}>
      <h1 style={{ fontSize: "1.05rem" }}>PaymentForm אמיתי · SDK אמיתי · 127.0.0.1 בלבד</h1>
      <p style={{ fontSize: ".8rem", color: "var(--muted)" }}>
        confirm חסום קשיח (beforeConfirm דוחה תמיד). אין לשלוח סודות לשום מקום מלבד Stripe.
      </p>
      <input dir="ltr" style={{ width: "100%" }} placeholder="pk_live_…" value={pk} onChange={(e) => setPk(e.target.value)} />
      <input dir="ltr" style={{ width: "100%", marginTop: 6 }} type="password" placeholder="cs_live_…_secret_…" value={cs} onChange={(e) => setCs(e.target.value)} />
      <div style={{ display: "flex", gap: 8, marginTop: 8, flexWrap: "wrap" }}>
        <button onClick={() => { setSession({ clientSecret: cs.trim(), publishableKey: pk.trim() }); setEpoch((n) => n + 1); add("mount"); }}>
          הרכבה
        </button>
        <button onClick={() => { setShown((s) => !s); add(shown ? "unmount (hide)" : "remount (show, same secret → sdk cache)"); }} disabled={!session}>
          הסתר/הצג (בדיקת cache)
        </button>
        <button onClick={() => { setEpoch((n) => n + 1); add("fresh mount, same secret (new component)"); }} disabled={!session}>
          הרכבה מחדש
        </button>
      </div>
      <div style={{ margin: "14px 0", border: "1px dashed var(--line)", borderRadius: 12, padding: 12, background: "var(--surface)" }}>
        {session && shown ? (
          <PaymentForm
            key={epoch}
            session={session}
            layout="accordion"
            amountAgorot={0}
            payLabel={(amount) => `בדיקה בלבד — לא ללחוץ (${amount})`}
            consent={<span style={{ fontSize: ".75rem" }}>harness: ללא הסכמה וללא חיוב</span>}
            beforeConfirm={() => {
              add("confirm blocked by harness");
              return Promise.reject(new Error("probe_confirm_disabled"));
            }}
            onPaid={() => add("UNEXPECTED onPaid")}
            onFallback={() => add("onFallback offered (hosted)")}
            onSession={(s, total) => add(`onSession: currency=${s.currency} total=${"agorot" in total ? total.agorot + " agorot" : "text"}`)}
          />
        ) : (
          <span style={{ fontSize: ".8rem", color: "var(--muted)" }}>אין טופס מורכב</span>
        )}
      </div>
      <div style={{ fontFamily: "monospace", fontSize: ".72rem", whiteSpace: "pre-wrap" }}>{log.join("\n")}</div>
    </div>
  );
}

// Console errors and rejections, mirrored onto the page for screenshots.
const err = document.createElement("div");
err.style.cssText = "font-family:monospace;font-size:.72rem;color:#b3261e;white-space:pre-wrap;max-width:560px;margin:8px auto";
document.body.appendChild(err);
const redact = (s: string) =>
  s.replace(/cs_(live|test)_[A-Za-z0-9_]+/g, "cs_[redacted]").replace(/_secret_[A-Za-z0-9]+/g, "_secret_[redacted]");
const origError = console.error.bind(console);
console.error = (...args: unknown[]) => {
  origError(...args);
  err.textContent += redact(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" ")) + "\n";
};
window.addEventListener("unhandledrejection", (e) => {
  err.textContent += "unhandledrejection: " + redact(String(e.reason)) + "\n";
});
window.addEventListener("error", (e) => {
  err.textContent += "window.error: " + redact(e.message) + "\n";
});

createRoot(document.getElementById("root")!).render(<Harness />);
