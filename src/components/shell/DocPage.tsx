"use client";

import type { ReactNode } from "react";
import { useT } from "@/lib/i18n/client";
import { PageHeader } from "./PageHeader";

export interface TocItem {
  id: string;
  label: string;
}

/**
 * Shared layout for the public documents: docs, support and the legal pages.
 *
 * The legal links that used to sit at the bottom of this component now live in
 * the footer every page carries (AppChrome), so a visitor reaches them from the
 * dashboard, the sign-in screen and a share link alike — not only from here.
 *
 * `toc` renders an in-page contents list linking to each section's id. Print
 * drops the contents and the back control and keeps the text, in the page's
 * own direction (globals.css, NFR-005).
 *
 * A client component for its own few words (C22); the pages that use it stay
 * Server Components and hand their already-translated text in as props.
 */
export function DocPage({
  title,
  subtitle,
  toc,
  updated,
  draft,
  children,
}: {
  title: string;
  subtitle?: string;
  toc?: TocItem[];
  /** A date string, already formatted for the locale; shown at the end as the last revision. */
  updated?: string;
  /** Marks the page as a draft awaiting legal review, with this explanation. */
  draft?: ReactNode;
  children: ReactNode;
}) {
  const t = useT();
  return (
    <>
      <PageHeader title={title} subtitle={subtitle} width="narrow" backHref="/" backLabel={t("plat.doc.backHome")} />
      <main
        id="main"
        tabIndex={-1}
        className="mx-auto max-w-3xl px-6 py-10 outline-none print:max-w-none print:px-0 print:py-4 [&_h2]:mb-2 [&_h2]:mt-9 [&_h2]:scroll-mt-6 [&_h2]:text-[1.0625rem] [&_h2]:font-bold [&_h2]:text-[var(--ink)] [&_h3]:mb-1.5 [&_h3]:mt-5 [&_h3]:text-[0.9375rem] [&_h3]:font-bold [&_h3]:text-[var(--ink)] [&_li]:leading-7 [&_ol]:list-decimal [&_ol]:space-y-1 [&_ol]:ps-5 [&_ol]:text-[var(--ink-2)] [&_p]:leading-7 [&_p]:text-[var(--ink-2)] [&_ul]:list-disc [&_ul]:space-y-1 [&_ul]:ps-5 [&_ul]:text-[var(--ink-2)]"
      >
        {draft ? <DraftNotice>{draft}</DraftNotice> : null}

        {toc?.length ? (
          <nav
            aria-labelledby="doc-contents"
            className="mb-6 mt-2 rounded-2xl border border-[var(--line)] bg-[var(--surface)] px-5 py-4 print:hidden"
          >
            <h2 id="doc-contents" className="!mt-0">
              {t("plat.doc.contents")}
            </h2>
            <ol className="columns-1 gap-8 sm:columns-2">
              {toc.map((item) => (
                <li key={item.id} className="break-inside-avoid">
                  <a
                    href={`#${item.id}`}
                    className="text-[var(--accent-brand)] underline-offset-4 hover:underline"
                  >
                    {item.label}
                  </a>
                </li>
              ))}
            </ol>
          </nav>
        ) : null}

        <div className="space-y-3 text-[0.9375rem]">{children}</div>

        {updated ? (
          <div className="mt-10 border-t border-[var(--line)] pt-4 text-[0.8125rem] text-[var(--muted)]">
            {t.rich("plat.doc.updated", { date: <bdi>{updated}</bdi> })}
          </div>
        ) : null}
      </main>
    </>
  );
}

/**
 * A draft awaiting counsel. The facts on the page come from configuration and
 * the code; the legal wording, the controller's obligations and the transfer
 * mechanisms are for the company's lawyer, and the page says so — in every
 * interface language — rather than implying it is finished. A div, not a p:
 * DocPage styles paragraphs, and the notice keeps its own colours.
 */
export function DraftNotice({ children }: { children: ReactNode }) {
  const t = useT();
  return (
    <div
      role="note"
      className="mb-6 rounded-2xl border border-[color-mix(in_oklab,var(--color-warn)_35%,transparent)] bg-[var(--color-warn-soft)] px-5 py-4 text-[0.875rem] leading-6 text-[var(--color-warn)]"
    >
      <strong className="font-bold">{t("plat.doc.draft")} </strong>
      {children}
    </div>
  );
}

/** A named field that configuration has not supplied yet — shown as outstanding, never invented. */
export function Outstanding({ what }: { what: string }) {
  const t = useT();
  return (
    <span className="rounded bg-[var(--color-warn-soft)] px-1.5 py-0.5 text-[var(--color-warn)]">
      {t("plat.doc.outstanding", { what })}
    </span>
  );
}

/** Kept for existing imports. */
export function LegalPlaceholder({ what }: { what: string }) {
  const t = useT();
  return <DraftNotice>{t("plat.doc.placeholder", { what })}</DraftNotice>;
}
