"use client";

import { VisitBeacon, useSourceSuffix } from "@/components/growth/Funnel";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { LocaleSwitch } from "@/components/auth/LocaleSwitch";
import { Shield } from "@/components/icons";
import styles from "@/components/landing/Landing.module.css";
import { LandingHero } from "@/components/landing/Hero";
import { FeatureBlocks, Metrics, Steps } from "@/components/landing/Sections";
import { Faq, FinalCta, Pricing, Testimonials } from "@/components/landing/Proof";
import { useLandingMotion } from "./useLandingMotion";
import { LandingFooter } from "@/components/landing/Footer";
import { BrandLockup } from "@/lib/brand";
import { useStore } from "@/lib/store";
import { useT } from "@/lib/i18n/client";

/**
 * The signed-out landing page (§14). Middleware sends a signed-in visitor
 * straight to the dashboard; the effect below is the same rule for the rare
 * case middleware could not tell (auth unconfigured at the edge).
 *
 * Copy is this product's own. What it says is what the product does: Free
 * really needs no card, recordings really are served only by signed links,
 * summaries really go only to the owner by default (FR-ONB-005).
 */

export function Landing({ redirectSignedIn = true }: { redirectSignedIn?: boolean }) {
  const t = useT();
  const sourceSuffix = useSourceSuffix();
  const shell = useRef<HTMLDivElement>(null);
  useLandingMotion(shell);
  const router = useRouter();
  const { ready, signedIn } = useStore();
  const [scrolled, setScrolled] = useState(false);

  useEffect(() => {
    const update = () => setScrolled(window.scrollY > 24);
    update();
    window.addEventListener("scroll", update, { passive: true });
    return () => window.removeEventListener("scroll", update);
  }, []);

  useEffect(() => {
    if (redirectSignedIn && ready && signedIn) router.replace("/dashboard");
  }, [ready, signedIn, router, redirectSignedIn]);

  return (
    <div ref={shell} dir={t.dir} lang={t.locale} className={`${styles.shell} relative min-h-dvh bg-[var(--page)] text-[var(--ink)]`}>
      {/* First-party visit beacon (no cookie); renders nothing. */}
      <VisitBeacon />
      {/* The header floats over the hero's sky rather than sitting above it, so
          it carries the hero's pinned light colours (see LandingHero) instead
          of the theme's. */}
      <header data-reveal-load data-motion-y="-24" data-motion-delay="0" data-scrolled={scrolled} className={`${styles.header} fixed inset-x-0 top-0 z-20 mx-auto flex max-w-[1280px] items-center justify-between gap-2 px-4 py-4 sm:gap-3 sm:px-7`}>
        <Link href="/" className="shrink-0 rounded-lg focus-visible:outline-2 focus-visible:outline-[#30325b]">
          <BrandLockup size={62} variant="light" priority className={styles.logo} />
        </Link>
        <nav className="flex items-center gap-1 sm:gap-3">
          <div className="hidden min-[1440px]:block"><LocaleSwitch className="text-[#30325b]" /></div>
          {/* The reference's gradient ring: a 4px lit edge around a pale pill. */}
          <Link
            href={`https://app.wiss.co.il/register?lang=${t.locale}${sourceSuffix}`}
            className="group rounded-[18px] bg-[radial-gradient(ellipse_46%_50%_at_50%_50%,#b9d9f1_0%,#9cd8fd_32%,#547edb_59%,#9aa9e9_91%)] p-[4px] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#3068ff]"
          >
            <span className="block whitespace-nowrap rounded-[14px] bg-[#efedfb] px-3 py-2 text-[0.8125rem] leading-6 text-[#3068ff] transition-colors group-hover:bg-white sm:px-8 sm:text-[0.875rem]">
              {t("landing.tryFree")}
            </span>
          </Link>
        </nav>
      </header>

      <main id="main">
        <LandingHero />

        <Metrics />
        <Steps />
        <FeatureBlocks />
        <p className={styles.privacyNote}>
          <a href={`https://app.wiss.co.il/privacy?lang=${t.locale}#security`} className={styles.privacyLink} title={t("common.privacy")}>
            <Shield size={15} aria-hidden="true" className="shrink-0" />
            <span>{t("landing.privacyReassurance")}</span>
          </a>
        </p>
        <Testimonials />
        <Pricing />
        <Faq />
        <FinalCta />
      </main>

      <LandingFooter />

    </div>
  );
}


