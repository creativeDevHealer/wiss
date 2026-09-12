import type { Locale } from "./config";
import { he as heCore } from "./dictionaries/he";
import { en as enCore } from "./dictionaries/en";
import { meetingsEn, meetingsHe } from "./dictionaries/areas/meetings";
import { captureEn, captureHe } from "./dictionaries/areas/capture";
import { platformEn, platformHe } from "./dictionaries/areas/platform";

/**
 * The full dictionaries: the core (auth, onboarding, settings shell, team,
 * landing) plus one namespace per product area, each in its own file so the
 * areas can be written and translated independently.
 */
const he = { ...heCore, mtg: meetingsHe, cap: captureHe, plat: platformHe } as const;
const en = { ...enCore, mtg: meetingsEn, cap: captureEn, plat: platformEn };

/**
 * The translation core: typed keys, one lookup, `{name}` interpolation.
 * Pure — no React, no server-only imports — so the client hook and the server
 * helper share it. C22.
 *
 * Hebrew is the source dictionary; the English one must have exactly its shape
 * (the compiler holds that), so a key added to one and forgotten in the other
 * fails the typecheck instead of rendering a raw key.
 */

/** The Hebrew shape with every leaf widened to string — what both locales satisfy. */
type Widen<T> = { readonly [K in keyof T]: T[K] extends string ? string : Widen<T[K]> };
export type Dictionary = Widen<typeof he>;

/** Every dotted path to a string in the dictionary: "auth.login.title", … */
type Leaves<T, P extends string = ""> = {
  [K in keyof T & string]: T[K] extends string ? `${P}${K}` : Leaves<T[K], `${P}${K}.`>;
}[keyof T & string];

export type TKey = Leaves<Dictionary>;
export type Vars = Record<string, string | number>;

export const DICTIONARIES: Record<Locale, Dictionary> = { he, en };

function lookup(dict: unknown, key: string): string | null {
  let node: unknown = dict;
  for (const part of key.split(".")) {
    if (!node || typeof node !== "object") return null;
    node = (node as Record<string, unknown>)[part];
  }
  return typeof node === "string" ? node : null;
}

/** "{count} meetings" + {count: 3} → "3 meetings". Unknown placeholders stay visible. */
export function interpolate(template: string, vars: Vars = {}): string {
  return template.replace(/\{(\w+)\}/g, (whole, name: string) =>
    Object.prototype.hasOwnProperty.call(vars, name) ? String(vars[name]) : whole,
  );
}

/**
 * The string for a key in a locale. A key missing from the requested locale
 * falls back to Hebrew (the product's first language), and a key missing
 * everywhere renders as itself — visibly wrong, never silently blank.
 */
export function translate(locale: Locale, key: TKey | string, vars?: Vars): string {
  const template = lookup(DICTIONARIES[locale], key) ?? lookup(DICTIONARIES.he, key) ?? key;
  return interpolate(template, vars);
}

/** Splits a template around its placeholders, for rich (element) interpolation. */
export function templateParts(locale: Locale, key: TKey | string): (string | { name: string })[] {
  const template = lookup(DICTIONARIES[locale], key) ?? lookup(DICTIONARIES.he, key) ?? key;
  const parts: (string | { name: string })[] = [];
  let last = 0;
  for (const match of template.matchAll(/\{(\w+)\}/g)) {
    if (match.index! > last) parts.push(template.slice(last, match.index));
    parts.push({ name: match[1] });
    last = match.index! + match[0].length;
  }
  if (last < template.length) parts.push(template.slice(last));
  return parts;
}
