"use client";

import { useEffect, useRef, useState } from "react";
import { usePathname, useRouter } from "next/navigation";
import { api, ApiError, useStore } from "@/lib/store";
import { useLocale } from "@/lib/i18n/client";
import { phoneAuthDestination } from "@/lib/phone-auth-navigation";
import { normalizeIsraeliPhone } from "@/lib/phoneAuth";
import { AuthAlert, authSubmitClass } from "./AuthShell";

export function PhoneAuth({ mode, next, acceptedTerms = false, onComplete }: {
  mode: "signup" | "login" | "link"; next?: string; acceptedTerms?: boolean; onComplete?: () => void;
}) {
  const he = useLocale() === "he";
  const router = useRouter();
  const pathname = usePathname();
  const { refresh } = useStore();
  const [open, setOpen] = useState(false);
  const [phone, setPhone] = useState("");
  const [sentTo, setSentTo] = useState("");
  const [code, setCode] = useState("");
  const [wait, setWait] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [linked, setLinked] = useState(false);
  const locked = useRef(false);
  const codeInput = useRef<HTMLInputElement>(null);
  const deadline = useRef(0);
  useEffect(() => {
    const timer = setInterval(() => setWait(Math.max(0, Math.ceil((deadline.current - Date.now()) / 1000))), 1000);
    return () => clearInterval(timer);
  }, []);
  useEffect(() => { if (sentTo) codeInput.current?.focus(); }, [sentTo]);
  const label = mode === "link" ? (he ? "חיבור טלפון לכניסה בסמס" : "Add SMS sign-in") : (he ? "המשך עם קוד בסמס" : "Continue with SMS");
  function failure(err: unknown, verifying: boolean) {
    const kind = err instanceof ApiError ? err.code : "network";
    if (kind === "mfa_required") { router.push(`/mfa?next=${encodeURIComponent(next || "/dashboard")}`); return; }
    setError(kind === "rate_limited"
      ? (he ? "יותר מדי ניסיונות. נסו שוב בעוד כמה דקות." : "Too many attempts. Please try again in a few minutes.")
      : kind === "reauth_required" ? (he ? "לשמירה על החשבון, התחברו מחדש ואז חברו את הטלפון בהגדרות." : "Sign in again before adding a phone in Settings.")
      : kind === "conflict" ? (he ? "המספר כבר מחובר לחשבון אחר. התחברו לחשבון המקורי." : "This number is linked to another account. Sign in to that account.")
      : kind === "consent_required" ? (he ? "יש לאשר את תנאי השימוש לפני ההרשמה." : "Accept the terms before signing up.")
      : kind === "account_deleted" ? (he ? "החשבון בתהליך מחיקה. פנו לתמיכה." : "This account is scheduled for deletion. Contact support.")
      : verifying ? (he ? "הקוד שגוי או שפג תוקפו. בדקו את הקוד או בקשו חדש." : "The code is incorrect or expired. Try again or request a new code.")
      : (he ? "לא הצלחנו לשלוח קוד. בדקו את המספר ונסו שוב. לחשבון חדש בחרו הרשמה." : "Unable to send a code. Check the number and try again. For a new account, choose Sign up."));
  }
  async function send() {
    if (locked.current || wait > 0) return;
    if (mode === "signup" && !acceptedTerms) { setError(he ? "יש לאשר את תנאי השימוש לפני ההרשמה." : "Accept the terms before signing up."); return; }
    const normalized = normalizeIsraeliPhone(phone);
    if (!normalized) { setError(he ? "הזינו מספר נייד ישראלי תקין." : "Enter a valid Israeli mobile number."); return; }
    locked.current = true; setBusy(true); setError("");
    try {
      await api(`/auth/phone/${mode === "link" ? "link/send" : "send"}`, { method: "POST", json: { phone: normalized, mode, accepted_terms: acceptedTerms } });
      setSentTo(normalized); setCode(""); deadline.current = Date.now() + 60000; setWait(60);
    } catch (err) { failure(err, false); }
    finally { locked.current = false; setBusy(false); }
  }
  async function verify() {
    if (locked.current || !/^\d{6}$/.test(code)) return;
    locked.current = true; setBusy(true); setError("");
    try {
      await api(`/auth/phone/${mode === "link" ? "link/verify" : "verify"}`, { method: "POST", json: { phone: sentTo, code } });
      setCode(""); await refresh();
      if (mode === "link") { setLinked(true); onComplete?.(); }
      else {
        const destination = phoneAuthDestination(pathname, next, mode);
        // Onboarding owns the handoff after refresh: it adopts a new account's
        // draft or redirects an existing member. Do not navigate back over it.
        if (destination) router.replace(destination);
      }
    } catch (err) { failure(err, true); }
    finally { locked.current = false; setBusy(false); }
  }
  if (linked) return <p role="status" className="text-sm text-[var(--color-ok)]">{he ? "הטלפון אומת. אפשר להתחבר באמצעות קוד בסמס." : "Phone verified. SMS sign-in is ready."}</p>;
  return <div className="my-3">
    <button type="button" onClick={() => { setOpen(!open); setError(""); }} aria-expanded={open}
      className="flex min-h-12 w-full items-center justify-center gap-3 rounded-xl border border-[var(--line)] bg-[var(--surface)] px-4 py-3 text-sm font-medium text-[var(--ink-2)] hover:bg-[var(--sunken)] focus-visible:outline-2 focus-visible:outline-[#4e63f4]">
      <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true"><rect x="6" y="2" width="12" height="20" rx="3"/><path d="M10 18h4M10 5h4"/></svg>{label}
    </button>
    {open && <form className="mt-3 space-y-3 rounded-xl border border-[var(--line)] bg-[var(--surface)] p-4" onSubmit={(event) => { event.preventDefault(); void (sentTo ? verify() : send()); }}>
      {error && <AuthAlert>{error}</AuthAlert>}
      {!sentTo ? <>
        <label className="block text-sm font-semibold text-[var(--ink-2)]" htmlFor={`sms-phone-${mode}`}>{he ? "מספר הטלפון" : "Phone number"}</label>
        <input id={`sms-phone-${mode}`} type="tel" inputMode="tel" autoComplete="tel" dir="ltr" className="field rounded-xl text-start" placeholder="050-0000000" value={phone} onChange={e => setPhone(e.target.value)} maxLength={24} autoFocus />
        <button type="submit" disabled={busy || !normalizeIsraeliPhone(phone) || wait > 0} className={authSubmitClass(!busy && !!normalizeIsraeliPhone(phone) && wait === 0)}>{busy ? (he ? "שולחים קוד…" : "Sending…") : wait > 0 ? `${he ? "שליחה נוספת בעוד" : "Resend in"} ${wait}` : (he ? "שלחו לי קוד" : "Send me a code")}</button>
      </> : <>
        <p role="status" className="text-center text-sm text-[var(--ink-2)]">{he ? "הקוד בדרך אל" : "Code sent to"} <bdi dir="ltr">{sentTo}</bdi></p>
        <label className="sr-only" htmlFor={`sms-code-${mode}`}>{he ? "קוד אימות בן שש ספרות" : "Six-digit verification code"}</label>
        <input ref={codeInput} id={`sms-code-${mode}`} type="text" inputMode="numeric" autoComplete="one-time-code" dir="ltr" maxLength={6} className="field rounded-xl text-center text-xl tracking-[.3em]" placeholder="000000" value={code} onChange={e => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))} />
        <button type="submit" disabled={busy || !/^\d{6}$/.test(code)} className={authSubmitClass(!busy && /^\d{6}$/.test(code))}>{busy ? (he ? "מאמתים…" : "Verifying…") : (he ? "אימות והמשך" : "Verify and continue")}</button>
        <div className="flex items-center justify-between gap-2 text-xs text-[var(--ink-2)]">
          <button type="button" disabled={busy} onClick={() => { setSentTo(""); setCode(""); setError(""); }} className="underline">{he ? "שינוי מספר" : "Change number"}</button>
          <button type="button" disabled={busy || wait > 0} onClick={() => void send()} className="underline disabled:no-underline">{wait > 0 ? `${he ? "שליחה נוספת בעוד" : "Resend in"} ${wait}` : (he ? "שלחו קוד חדש" : "Resend code")}</button>
        </div>
      </>}
    </form>}
  </div>;
}
