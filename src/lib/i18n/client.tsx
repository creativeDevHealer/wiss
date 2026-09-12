"use client";

import { createContext, Fragment, useContext, useMemo, type ReactNode } from "react";
import { brand } from "@/lib/brand";
import { DEFAULT_LOCALE, dirFor, INTL_LOCALE, LOCALE_COOKIE, type Locale } from "./config";
import { templateParts, translate, type TKey, type Vars } from "./translate";

/**
 * useT() — the client half of C22.
 *
 * The locale is decided on the server (root layout, from the `wiss_locale`
 * cookie that the API keeps in step with users.ui_locale) and handed down
 * here, so the server render and the first client render agree and nothing
 * flashes from one language to the other.
 *
 *   const t = useT();
 *   t("auth.login.title")                       → string
 *   t("team.members.seats", { used: 2, limit: 3 })
 *   t.rich("auth.verify.sentTo", { email: <bdi>{email}</bdi> })   → nodes
 *
 * `{brand}` is filled in everywhere without being passed.
 */

const LocaleContext = createContext<Locale>(DEFAULT_LOCALE);

export function I18nProvider({ locale, children }: { locale: Locale; children: ReactNode }) {
  return <LocaleContext.Provider value={locale}>{children}</LocaleContext.Provider>;
}

export interface Translator {
  (key: TKey, vars?: Vars): string;
  /** Interpolates React nodes — a <bdi> around an address, a link inside a sentence. */
  rich: (key: TKey, vars: Record<string, ReactNode>) => ReactNode;
  locale: Locale;
  dir: "rtl" | "ltr";
  /** BCP 47 tag for Intl formatting. */
  intl: string;
}

export function useLocale(): Locale {
  return useContext(LocaleContext);
}

export function useT(): Translator {
  const locale = useContext(LocaleContext);
  return useMemo(() => {
    const base = { brand: brand.name };
    const t = ((key: TKey, vars?: Vars) => translate(locale, key, { ...base, ...vars })) as Translator;
    t.rich = (key, vars) => {
      const all: Record<string, ReactNode> = { brand: <bdi>{brand.name}</bdi>, ...vars };
      return (
        <>
          {templateParts(locale, key).map((part, i) =>
            typeof part === "string" ? (
              <Fragment key={i}>{part}</Fragment>
            ) : (
              <Fragment key={i}>{part.name in all ? all[part.name] : `{${part.name}}`}</Fragment>
            ),
          )}
        </>
      );
    };
    t.locale = locale;
    t.dir = dirFor(locale);
    t.intl = INTL_LOCALE[locale];
    return t;
  }, [locale]);
}

/**
 * Switches the interface language for this browser and reloads, so the root
 * layout re-renders `<html lang dir>` and every server-rendered string. Signed-
 * in callers also PATCH /profile first so the choice follows the account.
 */
export function applyLocale(locale: Locale): void {
  try {
    document.cookie = `${LOCALE_COOKIE}=${locale}; path=/; max-age=${365 * 24 * 3600}; samesite=lax`;
  } catch {
    /* cookies disabled: the reload still shows the server's choice */
  }
  window.location.reload();
}
