"use client";

import Link from "next/link";
import { api, useStore } from "@/lib/store";
import { useEffect, useSyncExternalStore } from "react";
import { usePathname } from "next/navigation";
import { marketingSnapshot, parseMarketingConsent, subscribeMarketing, writeMarketingConsent, trackMarketing, marketingPage, isConfirmedTrial } from "@/lib/marketing";
import { useT } from "@/lib/i18n/client";

export function MarketingConsent() {
  const t = useT();
  const he = t.locale === "he";
  const pathname = usePathname() ?? "/";
  const { signedIn, user } = useStore();
  const raw = useSyncExternalStore(subscribeMarketing, marketingSnapshot, () => "server");
  useEffect(() => {
    if (parseMarketingConsent(raw) === true && marketingPage(pathname)) trackMarketing("PageView", pathname);
  }, [raw, pathname]);
  useEffect(() => {
    if (!signedIn || parseMarketingConsent(raw) !== true) return;
    let cancelled = false;
    void api<{ registration_event?: string | null }>("/me").then((me) => {
      if (!cancelled && me.registration_event) trackMarketing("CompleteRegistration", "/register", me.registration_event);
    }).catch(() => {});
    void api<{ subscription: { status: string; trial_end: string | null } | null }>("/billing/subscription").then(({ subscription }) => {
      if (!cancelled && isConfirmedTrial(subscription)) trackMarketing("StartTrial", "/onboarding", `${user.id}:${subscription!.trial_end}`);
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [raw, signedIn, user.id]);
  const publicEntry = pathname === "/" || pathname === "/register" || pathname === "/onboarding";
  if (raw === "server" || (!publicEntry || parseMarketingConsent(raw) !== null)) return null;
  const choose = (allow: boolean) => { writeMarketingConsent(allow); };
  return (
    <section aria-label={he ? "מדידת פרסום" : "Ad measurement"} className="fixed bottom-3 start-3 end-3 z-[61] mx-auto max-w-md rounded-2xl border border-[var(--line)] bg-[var(--surface)] p-4 text-[0.8125rem] shadow-[var(--shadow-pop)] print:hidden">
      <p className="leading-5 text-[var(--ink-2)]">{he ? "באישורכם, נשתף עם Meta ביקורים, הרשמות והתחלת ניסיון כדי לשפר את הפרסום. תוכן הפגישות לא נשלח." : "With your permission, we share visits, registrations and trial starts with Meta to improve advertising. Meeting content is never sent."} <Link href="/privacy#storage" className="underline">{he ? "פרטים" : "Details"}</Link></p>
      <div className="mt-3 flex gap-2">
        <button type="button" onClick={() => choose(false)} className="flex-1 rounded-xl border border-[var(--line-strong)] px-3 py-2">{he ? "ללא מדידה" : "No measurement"}</button>
        <button type="button" onClick={() => choose(true)} className="flex-1 rounded-xl border border-[var(--line-strong)] px-3 py-2">{he ? "אישור מדידה" : "Allow measurement"}</button>
      </div>
    </section>
  );
}
