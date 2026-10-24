"use client";

import Image from "next/image";
import styles from "./Landing.module.css";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { openConsentSettings } from "@/lib/consent";
import { BrandLockup, brand } from "@/lib/brand";
import { useT } from "@/lib/i18n/client";
import type { TKey } from "@/lib/i18n/translate";

/**
 * The signed-out footer, built to the reference: a hairline, then the lockup at
 * the reading edge, the copyright in the middle and the legal links at the far
 * edge — with the wordmark set enormous and almost invisible underneath.
 *
 * The links are the ones NFR-013 requires everywhere plus the reference's own
 * three; the application's legal footer (AppChrome) still renders on every
 * other page, so nothing is lost by this page having its own.
 */

const LINKS = [
  ["/privacy", "privacy"],
  ["/terms", "terms"],
  ["/accessibility", "accessibility"],
  ["/data-deletion", "dataDeletion"],
  ["/support", "support"],
] as const;

export function LandingFooter() {
  const t = useT();
  const year = new Date().getFullYear();
  const mark = useRef<HTMLImageElement>(null);
  const reveal = useRef<HTMLDivElement>(null);
  const [shown, setShown] = useState(false);

  /**
   * The wordmark is revealed when the end of the page is actually reached. An
   * observer rather than a scroll handler, so nothing runs on the main thread
   * while the rest of the page is being read, and it disconnects once it has
   * fired. Where there is no observer the wordmark is simply there.
   */
  useEffect(() => {
    const el = mark.current;
    if (!el) return;
    if (typeof IntersectionObserver === "undefined") {
      setShown(true);
      return;
    }
    const io = new IntersectionObserver(
      ([entry]) => {
        if (!entry.isIntersecting) return;
        setShown(true);
        io.disconnect();
      },
      { threshold: 0.15 },
    );
    io.observe(el);
    return () => io.disconnect();
  }, []);

  // The reference's two circular masks contract as the wordmark scrolls in.
  useEffect(() => {
    const el = reveal.current;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
    if (!el || reduced.matches) return;
    let frame = 0;
    const update = () => {
      frame = 0;
      const rect = el.getBoundingClientRect();
      const progress = Math.max(0, Math.min(1, (window.innerHeight - rect.top) / Math.max(1, rect.height)));
      el.style.setProperty("--curtain-scale", String(1 - progress * .995));
      el.style.setProperty("--curtain-opacity", progress > .98 ? "0" : "1");
      el.style.setProperty("--curtain-x", `${20 * progress}px`);
      el.style.setProperty("--curtain-y", `${-145 * progress}px`);
      el.dataset.curtain = "active";
    };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(update); };
    update();
    window.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", schedule);
    return () => {
      window.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
      cancelAnimationFrame(frame);
      delete el.dataset.curtain;
    };
  }, []);

  return (
    <footer className="relative isolate overflow-hidden bg-[var(--page)] px-4 sm:px-10">
      <div className="mx-auto max-w-[1280px] border-t border-[var(--line)] py-8">
        <div className="flex flex-col items-center gap-6 min-[1200px]:flex-row min-[1200px]:justify-between">
          <Link
            href="/"
            className="shrink-0 rounded-lg focus-visible:outline-2 focus-visible:outline-[var(--color-brand-500)]"
          >
            <BrandLockup size={34} variant="light" />
          </Link>

          <p className="text-center text-[0.875rem] text-[var(--landing-quiet)]">
            © {year} <bdi>{brand.name}</bdi>. {t("landing.footer.rights")}
          </p>

          <nav
            aria-label={t("landing.footer.nav")}
            className="flex flex-wrap items-center justify-center gap-x-6 gap-y-2"
          >
            {LINKS.map(([href, key]) => (
              <Link
                key={href}
                href={`https://app.wiss.co.il${href}`}
                className="rounded text-[0.875rem] text-[var(--landing-quiet)] transition-colors hover:text-[var(--landing-ink)] focus-visible:outline-2 focus-visible:outline-[var(--color-brand-500)]"
              >
                {t(`landing.footer.${key}` as TKey)}
              </Link>
            ))}
            <a href="mailto:office@dply.co" className="rounded text-[0.875rem] text-[var(--landing-quiet)] transition-colors hover:text-[var(--landing-ink)] focus-visible:outline-2 focus-visible:outline-[var(--color-brand-500)]">
              {t.locale === "he" ? "תמיכה במייל" : "Email support"} · <bdi>office@dply.co</bdi>
            </a>
            {/* NFR-044: the storage choice is reachable from every page. */}
            <button
              type="button"
              onClick={openConsentSettings}
              className="rounded text-[0.875rem] text-[var(--landing-quiet)] transition-colors hover:text-[var(--landing-ink)] focus-visible:outline-2 focus-visible:outline-[var(--color-brand-500)]"
            >
              {t("plat.shell.storageSettings")}
            </button>
          </nav>
        </div>
      </div>

      {/* The wordmark closes the page. The artwork is already a watermark —
          rgba(27,71,86,0.07) — so it is drawn at full strength; fading it again
          is what made it a smudge. 424px tall and cropped to the column, as the
          reference sets it, and it rises into place as the footer is scrolled
          to. */}
      <div ref={reveal} className={`${styles.footerReveal} ${styles.footerWordmark} relative mx-auto w-full max-w-[1280px] overflow-hidden`}>
        <Image quality={90}
          ref={mark}
          src="/landing/footer-wordmark.webp"
          alt=""
          fill
          sizes="100vw"
          className={`object-contain object-center transition-[opacity,transform] duration-700 ease-out motion-reduce:transition-none ${
            shown ? "translate-y-0 opacity-100" : "translate-y-10 opacity-0"
          }`}
        />
        <span aria-hidden className={styles.footerCurtain} />
        <span aria-hidden className={`${styles.footerCurtain} ${styles.footerCurtainLight}`} />
      </div>
    </footer>
  );
}
