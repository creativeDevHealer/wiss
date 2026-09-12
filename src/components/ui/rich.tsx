import { Fragment, type ReactNode } from "react";
import { brand } from "@/lib/brand";
import type { Locale } from "@/lib/i18n/config";
import { templateParts, type TKey } from "@/lib/i18n/translate";

/**
 * Rich interpolation without a hook — the server-side twin of useT().rich
 * (C22). Server Components (the legal and help pages) get their translator
 * from getT(), which returns plain strings; a sentence with a link or a <bdi>
 * inside it goes through here instead, so the words stay in the dictionary
 * and only the elements stay in the page.
 *
 *   richText(locale, "plat.docs.disconnect", { link: <Link …>{…}</Link> })
 *
 * `{brand}` is filled in everywhere, isolated in a <bdi> as the client does.
 */
export function richText(locale: Locale, key: TKey, vars: Record<string, ReactNode> = {}): ReactNode {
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
}
