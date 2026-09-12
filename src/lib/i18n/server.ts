import "server-only";
import { cookies, headers } from "next/headers";
import { brand } from "@/lib/brand";
import { DEFAULT_LOCALE, dirFor, isLocale, LOCALE_COOKIE, type Locale } from "./config";
import { translate, type TKey, type Vars } from "./translate";

/**
 * getLocale() — the server half of C22.
 *
 *   1. The `wiss_locale` cookie: the account's users.ui_locale, mirrored by
 *      GET /me and PATCH /profile, or a signed-out visitor's own choice.
 *   2. Otherwise Hebrew. The browser's Accept-Language is deliberately not
 *      consulted: this is a Hebrew-first product (ADR-06), and an Israeli user
 *      on an English-language OS should not land in English by accident.
 */
export async function getLocale(): Promise<Locale> {
  try {
    const value = (await cookies()).get(LOCALE_COOKIE)?.value;
    if (isLocale(value)) return value;
  } catch {
    /* outside a request (build): the default */
  }
  return DEFAULT_LOCALE;
}

/** A translator for Server Components (the landing page, metadata). */
export async function getT(): Promise<{
  t: (key: TKey, vars?: Vars) => string;
  locale: Locale;
  dir: "rtl" | "ltr";
}> {
  const locale = await getLocale();
  return {
    t: (key, vars) => translate(locale, key, { brand: brand.name, ...vars }),
    locale,
    dir: dirFor(locale),
  };
}

/** Whether the request carries a Supabase session cookie — a hint, not a check. */
export async function hasSessionCookie(): Promise<boolean> {
  try {
    return (await cookies()).getAll().some((c) => /^sb-.+-auth-token/.test(c.name));
  } catch {
    return false;
  }
}

/** The request's own origin, for absolute links in server-rendered pages. */
export async function requestOrigin(): Promise<string | null> {
  try {
    const h = await headers();
    const host = h.get("x-forwarded-host") ?? h.get("host");
    const proto = h.get("x-forwarded-proto") ?? "https";
    return host ? `${proto}://${host}` : null;
  } catch {
    return null;
  }
}
