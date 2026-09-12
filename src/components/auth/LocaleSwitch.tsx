"use client";

import { Globe } from "@/components/icons";
import { applyLocale, useLocale } from "@/lib/i18n/client";
import { LOCALE_NAME, type Locale } from "@/lib/i18n/config";

/**
 * The interface-language switch for signed-out pages (landing, sign-in).
 * Signed-in people switch in Settings → General, which also saves the choice
 * to the account (users.ui_locale). Labelled in the language it switches TO,
 * so it is findable by someone who cannot read the current one.
 */
export function LocaleSwitch({ className = "" }: { className?: string }) {
  const locale = useLocale();
  const other: Locale = locale === "he" ? "en" : "he";
  return (
    <button
      type="button"
      lang={other}
      onClick={() => applyLocale(other)}
      className={`inline-flex items-center gap-1.5 rounded-lg px-2 py-1 text-[0.8125rem] font-medium transition hover:bg-[var(--sunken)] focus-visible:outline-2 focus-visible:outline-[var(--color-brand-500)] ${className}`}
    >
      <Globe size={15} />
      {LOCALE_NAME[other]}
    </button>
  );
}
