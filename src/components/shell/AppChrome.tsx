"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import type { ReactNode } from "react";
import { useStore } from "@/lib/store";
import { brand } from "@/lib/brand";
import { openConsentSettings } from "@/lib/consent";
import { useT } from "@/lib/i18n/client";
import type { TKey } from "@/lib/i18n/translate";
import { AppShell } from "./AppShell";
import { MarketingConsent } from "@/components/marketing/MarketingConsent";
import { ConsentBanner } from "./ConsentBanner";
import { AppChromeContext, chromeFor } from "./chromeRoutes";

/**
 * The global chrome, mounted once in the root layout. NFR-013, NFR-044, §14.
 *
 * Every page gets the legal footer (the requirements: "linked from every page
 * footer") and on-demand storage settings opened from that footer.
 * Signed-in application pages also get the application shell — navigation,
 * top bar with the capture controls, notification centre and tour restart.
 * Which pages are which is `chromeFor` (chromeRoutes.ts).
 *
 * Keyed on the pathname rather than mounted per layout, so the shell persists
 * between application pages and only the content column changes.
 */
export function AppChrome({ children }: { children: ReactNode }) {
  const pathname = usePathname() ?? "/";
  const { signedIn } = useStore();
  const mode = chromeFor(pathname, signedIn);
  // The home screen matches the existing app, which has no footer there, and
  // the signed-out landing carries its own (components/landing/Footer), and the
  // floating assistant popup is a tool window of /live/[id], not a page; every
  // other page keeps the legal links.
  const footer =
    mode === "print" || pathname === "/dashboard" || pathname === "/" || pathname === "/welcome" || /^\/live\/[^/]+\/float\/?$/.test(pathname)
      ? null
      : <LegalFooter />;

  return (
    <AppChromeContext.Provider value={mode}>
      {mode === "app" ? (
        <AppShell footer={footer}>{children}</AppShell>
      ) : (
        <>
          {children}
          {footer}
        </>
      )}
      {mode === "print" ? null : <><ConsentBanner /><MarketingConsent /></>}
    </AppChromeContext.Provider>
  );
}

/** The footer's documents, labelled by the same keys as the pages they open. */
const LEGAL_LINKS: readonly { href: string; label: TKey }[] = [
  { href: "/privacy", label: "common.privacy" },
  { href: "/terms", label: "common.terms" },
  { href: "/accessibility", label: "landing.footer.accessibility" },
  { href: "/data-deletion", label: "landing.footer.dataDeletion" },
  { href: "/docs", label: "plat.docs.title" },
  { href: "/support", label: "landing.footer.support" },
];

/** The footer every page carries: the legal documents, support, and the storage choice. */
export function LegalFooter() {
  const t = useT();
  return (
    <footer className="border-t border-[var(--line)] bg-[var(--page)] px-6 py-5 text-[0.8125rem] text-[var(--muted)] print:hidden">
      <div className="mx-auto flex max-w-5xl flex-wrap items-center justify-between gap-x-6 gap-y-3">
        <nav aria-label={t("plat.shell.footerNav")}>
          <ul className="flex flex-wrap items-center gap-x-4 gap-y-1.5">
            {LEGAL_LINKS.map((link) => (
              <li key={link.href}>
                <Link href={link.href} className="underline-offset-4 hover:text-[var(--ink)] hover:underline">
                  {t(link.label)}
                </Link>
              </li>
            ))}
            <li>
              <button
                type="button"
                onClick={openConsentSettings}
                className="underline-offset-4 hover:text-[var(--ink)] hover:underline"
              >
                {t("plat.shell.storageSettings")}
              </button>
            </li>
          </ul>
        </nav>
        <p>
          © <bdi>{new Date().getFullYear()}</bdi> <bdi>{brand.name}</bdi>
        </p>
      </div>
    </footer>
  );
}
