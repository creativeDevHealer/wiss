"use client";

import Link from "next/link";
import { useSyncExternalStore } from "react";
import { Button } from "@/components/ui/Button";
import {
  consentSnapshot,
  parseConsent,
  subscribeConsent,
  writeConsent,
} from "@/lib/consent";
import { useT } from "@/lib/i18n/client";
import { marketingAttribution, marketingSnapshot, parseMarketingConsent, subscribeMarketing, writeMarketingConsent } from "@/lib/marketing";
import { api } from "@/lib/store";

/** Inline privacy settings. Never mounted as a floating banner. */
export function ConsentBanner() {
  const t = useT();
  const raw = useSyncExternalStore(subscribeConsent, consentSnapshot, () => SERVER);
  const marketing = useSyncExternalStore(subscribeMarketing, marketingSnapshot, () => null);
  if (raw === SERVER) return null;
  const current = parseConsent(raw);

  const choose = (preferences: boolean) => {
    writeConsent(preferences);
    // For a signed-in visitor the choice also joins the audit trail; an
    // anonymous one stays in this browser only. Best effort either way.
    void api("/privacy/consent", { method: "POST", json: { preferences } }).catch(() => {});
  };

  // Meta measurement: this browser's cookie (the pixel) and, for a signed-in
  // user, the server's record (the Conversions API) — both only from these
  // two buttons. Allowing first sets the cookie, so the browser's Meta ids
  // exist to send along; withdrawing erases them on both sides.
  const chooseMarketing = (granted: boolean) => {
    writeMarketingConsent(granted);
    void api("/privacy/marketing-consent", {
      method: "POST",
      json: { granted, ...(granted ? marketingAttribution() : {}) },
    }).catch(() => {});
  };

  return (
    <section
      id="storage-settings"
      role="region"
      aria-labelledby="consent-title"
      className="my-6 scroll-mt-24 rounded-2xl border border-[var(--line)] bg-[var(--surface)] print:hidden"
    >
      <div className="flex flex-col gap-4 p-5">
        <div className="min-w-0 max-w-2xl">
          <h2
            id="consent-title"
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
              <Button variant="secondary" aria-pressed={parseMarketingConsent(marketing) === false} onClick={() => chooseMarketing(false)}>{t.locale === "he" ? "ללא מדידה" : "No measurement"}</Button>
              <Button variant="secondary" aria-pressed={parseMarketingConsent(marketing) === true} onClick={() => chooseMarketing(true)}>{t.locale === "he" ? "אישור מדידה" : "Allow measurement"}</Button>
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
        </div>
      </div>
    </section>
  );
}

const SERVER = " server";
