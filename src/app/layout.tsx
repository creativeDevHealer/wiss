import type { Metadata, Viewport } from "next";
import localFont from "next/font/local";
import { Suspense } from "react";
import "./globals.css";
import { NavigationProgress } from "@/components/NavigationProgress";
import { AppChrome } from "@/components/shell/AppChrome";
import { StoreProvider } from "@/lib/store";
import { brand } from "@/lib/brand";
import { I18nProvider } from "@/lib/i18n/client";
import { dirFor } from "@/lib/i18n/config";
import { getT } from "@/lib/i18n/server";
import { StoreErrorToast } from "@/components/ui/StoreErrorToast";
import { CheckoutDialogHost } from "@/components/billing/CheckoutDialogHost";

/**
 * Talent FS — self-hosted, no third-party request on first paint. Both cuts
 * carry alef–tav, A–Z, digits and ₪ in one file, so a Hebrew sentence
 * containing a Latin product name never changes font mid-line (NFR-003).
 *
 * The family ships two weights only: Light (300) and Regular (400). Anything
 * heavier is synthesised by the browser. See `--weight-*` in globals.css for
 * how the interface's weight scale is mapped onto that.
 */
const talent = localFont({
  src: [
    { path: "../fonts/TalentFS-300.woff2", weight: "300", style: "normal" },
    { path: "../fonts/TalentFS-400.woff2", weight: "400", style: "normal" },
  ],
  variable: "--font-talent",
  display: "swap",
  fallback: ["Segoe UI", "Arial Hebrew", "Noto Sans Hebrew", "system-ui", "sans-serif"],
});

/** The default title and description in the interface language (C22). */
export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getT();
  return {
    title: {
      default: t("common.metaTitle"),
      template: `%s · ${brand.name}`,
    },
    description: t("common.metaDescription"),
    verification: {
      google: "7i41GHjCmfdkurg8HXpaRBJWjOg4uIB6eSXsvI_mVvE",
    },
  };
}

export const viewport: Viewport = {
  viewportFit: "cover",
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#f4f6f9" },
    { media: "(prefers-color-scheme: dark)", color: "#0d1017" },
  ],
};

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  // [account] C22: the interface language — users.ui_locale, mirrored into the
  // wiss_locale cookie by the API — decides lang and dir before any client
  // code runs. RTL stays the default (ADR-06); LTR is the English locale.
  const { t, locale } = await getT();
  return (
    <html data-theme="light" lang={locale} dir={dirFor(locale)} className={talent.variable} suppressHydrationWarning>
      <head>
        {/* Apply the stored theme before first paint so the page never flashes. */}
        <script
          dangerouslySetInnerHTML={{
            __html: `try{var t=localStorage.getItem('wiss.theme');if(t==='dark'||t==='light')document.documentElement.setAttribute('data-theme',t);else if(t==='system')document.documentElement.removeAttribute('data-theme');}catch(e){}`,
          }}
        />
      </head>
      <body className="antialiased">
        <a
          href="#main"
          className="sr-only focus:not-sr-only focus:absolute focus:top-3 focus:start-3 focus:z-[100] focus:rounded-lg focus:bg-[var(--surface)] focus:px-4 focus:py-2 focus:font-semibold focus:shadow-lg"
        >
          {t("common.skipToContent")}
        </a>
        {/* useSearchParams inside needs a Suspense boundary, or every static
            page bails out of prerendering at build time. */}
        <Suspense fallback={null}>
          <NavigationProgress />
        </Suspense>
        {/* AppChrome: the application shell on signed-in pages, the legal
            footer and the storage-consent banner on every page (NFR-013,
            NFR-044). It sits outside the per-route template, so it persists
            across navigations. */}
        <I18nProvider locale={locale}>
          <StoreProvider>
            <AppChrome>{children}</AppChrome>
            {/* [account] FR-SET-003: a failed save is said out loud. */}
            <StoreErrorToast />
            {/* The payment dialog every plan button and the top-up open over
                the current screen (lib/checkout.ts). Here, outside the
                per-route content, so it survives the navigation that
                onboarding starts together with it. */}
            <CheckoutDialogHost />
          </StoreProvider>
        </I18nProvider>
      </body>
    </html>
  );
}
