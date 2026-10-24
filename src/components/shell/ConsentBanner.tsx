"use client";

import Link from "next/link";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Button } from "@/components/ui/Button";
import {
  CONSENT_OPEN_EVENT,
  consentSnapshot,
  parseConsent,
  subscribeConsent,
  writeConsent,
} from "@/lib/consent";
import { useT } from "@/lib/i18n/client";
import { marketingSnapshot, parseMarketingConsent, subscribeMarketing, writeMarketingConsent } from "@/lib/marketing";
import { api } from "@/lib/store";

/**
 * The storage-consent banner. NFR-044, Amendment 13.
 *
 * Opened only from the footer ("browser storage settings") when the visitor
 * wants to choose or change preference storage. Never shown automatically. Two
 * choices of equal weight: allow preference storage, or keep to what is
 * necessary. Until an answer is given nothing non-essential is written
 * (lib/consent.ts).
 *
 * Not a modal: the page stays usable behind it, and it is a labelled region a
 * screen reader can find. Rendered after hydration only — on the server there
 * is no cookie to read, and a banner that flashed for visitors who had already
 * answered would be worse than one that appears a moment late.
 */
export function ConsentBanner() {
  const t = useT();
  const raw = useSyncExternalStore(subscribeConsent, consentSnapshot, () => SERVER);
  const marketing = useSyncExternalStore(subscribeMarketing, marketingSnapshot, () => null);
  const [open, setOpen] = useState(false);
  const headingRef = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    const onOpen = () => {
      setOpen(true);
      // After the region renders, take focus to it so a keyboard user who
      // pressed the footer link lands on the choice.
      window.setTimeout(() => headingRef.current?.focus(), 0);
    };
    window.addEventListener(CONSENT_OPEN_EVENT, onOpen);
    return () => window.removeEventListener(CONSENT_OPEN_EVENT, onOpen);
  }, []);

  if (raw === SERVER || !open) return null;
  const current = parseConsent(raw);

  const choose = (preferences: boolean) => {
    writeConsent(preferences);
    setOpen(false);
    // For a signed-in visitor the choice also joins the audit trail; an
    // anonymous one stays in this browser only. Best effort either way.
    void api("/privacy/consent", { method: "POST", json: { preferences } }).catch(() => {});
  };

  return (
    <section
      role="region"
      aria-labelledby="consent-title"
      className="fixed inset-x-0 bottom-0 z-[60] border-t border-[var(--line-strong)] bg-[var(--surface)] shadow-[var(--shadow-pop)] print:hidden"
    >
      <div className="mx-auto flex max-w-5xl flex-col gap-4 px-6 py-5 md:flex-row md:items-end md:justify-between">
        <div className="min-w-0 max-w-2xl">
          <h2
            id="consent-title"
            ref={headingRef}
            tabIndex={-1}
            className="text-[0.9375rem] font-bold text-[var(--ink)] outline-none"
          >
            {t("plat.consent.title")}
          </h2>
          <p className="mt-1 text-[0.8125rem] leading-6 text-[var(--ink-2)]">
            {t("plat.consent.body")}{" "}
            <Link href="/privacy#storage" className="text-[var(--accent-brand)] underline underline-offset-4">
              {t("plat.consent.details")}
            </Link>
          </p>
          <div className="mt-3 border-t border-[var(--line)] pt-3">
            <p>{t.locale === "he" ? "מדידת פרסום ב־Meta (ביקורים, הרשמות וניסיונות בלבד)" : "Meta ad measurement (visits, registrations and trials only)"}</p>
            <div className="mt-2 flex gap-2">
              <Button variant="secondary" aria-pressed={parseMarketingConsent(marketing) === false} onClick={() => writeMarketingConsent(false)}>{t.locale === "he" ? "ללא מדידה" : "No measurement"}</Button>
              <Button variant="secondary" aria-pressed={parseMarketingConsent(marketing) === true} onClick={() => writeMarketingConsent(true)}>{t.locale === "he" ? "אישור מדידה" : "Allow measurement"}</Button>
            </div>
          </div>
          {current ? (
            <p className="mt-1 text-[0.8125rem] text-[var(--muted)]" aria-live="polite">
              {t("plat.consent.current", {
                choice: t(current.preferences ? "plat.consent.currentPreferences" : "plat.consent.currentNecessary"),
              })}
            </p>
          ) : null}
        </div>
        <div className="flex shrink-0 flex-wrap gap-2">
          <Button variant="secondary" onClick={() => choose(false)}>
            {t("plat.consent.necessary")}
          </Button>
          <Button variant="secondary" onClick={() => choose(true)}>
            {t("plat.consent.allow")}
          </Button>
          <Button variant="ghost" onClick={() => setOpen(false)}>
            {t("common.close")}
          </Button>
        </div>
      </div>
    </section>
  );
}

const SERVER = " server";
