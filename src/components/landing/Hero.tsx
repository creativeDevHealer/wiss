"use client";

import Image from "next/image";
import { Shield } from "@/components/icons";
import { useT } from "@/lib/i18n/client";
import { CtaLink } from "./Shared";
import styles from "./Landing.module.css";

const CONTROLS = ["mic", "video", "share", "settings", "end"] as const;

export function LandingHero() {
  const t = useT();
  return (
    <section className={`${styles.hero} relative isolate`}>
      <Image quality={90} src="/landing/hero-sky.webp" alt="" fill priority sizes="calc(100vw + 756px)" className={`${styles.heroSky} -z-20`} />
      <div aria-hidden className={styles.heroBackgroundFade} />
      <div className={styles.heroCopy}>
        <div data-reveal-load data-motion-delay="0" className={`${styles.heroBadge} relative`}>
          <div aria-hidden className="absolute -inset-x-10 -inset-y-2 bg-white blur-[46px]" />
          <img src="/landing/hero-wreath.svg" alt="" className={styles.heroWreath} />
          <p className="relative flex items-center gap-1 whitespace-nowrap rounded-full bg-white/30 px-3 py-2 text-[0.875rem] tracking-[-0.01em] text-[#30325b] shadow-[0_2.7px_10px_rgba(0,0,0,0.12)] sm:py-3 sm:text-[1.125rem]">
            <img src="/landing/flag-il.svg" alt="" className="size-5 sm:size-8" />
            {t("landing.heroBadge")}
            <img src="/landing/flag-il.svg" alt="" className="size-5 sm:size-8" />
          </p>
        </div>
        <h1 className={styles.heroTitle}>
          <span className="text-[#4d6df2]">{t("landing.heroLine1").split(" ").map((word, i) => <span key={i} data-reveal-load data-motion-word data-motion-y="10" data-motion-delay={40 + i * 30}>{word}{" "}</span>)}</span>
          <br />
          <span className="text-[#30325b]">{t("landing.heroLine2").split(" ").map((word, i) => <span key={i} data-reveal-load data-motion-word data-motion-y="10" data-motion-delay={100 + i * 30}>{word}{" "}</span>)}</span>
        </h1>
        <p data-reveal-load data-motion-delay="0" className={styles.heroLead}>{t.rich("landing.heroSub", {})}</p>
        <div data-reveal-load data-motion-delay="0" className={styles.heroAction}>
          <CtaLink>{t("landing.ctaPrimary")}</CtaLink>
          <p className="mt-1 text-[0.875rem] text-black/60">{t("landing.noCard")}</p>
          <a href={`https://app.wiss.co.il/privacy?lang=${t.dir === "rtl" ? "he" : "en"}#security`} className={styles.heroPrivacy} title={t("common.privacy")}>
            <Shield size={15} aria-hidden="true" className="shrink-0" />
            <span>{t("landing.privacyReassurance")}</span>
          </a>
        </div>
      </div>
      <div dir="ltr" role="img" aria-label={t("landing.mock.label")} className={styles.heroDemo}>
        <div className={styles.heroStage}>
          <div data-reveal-load data-motion-delay="160" className={styles.heroWhatsapp}>
            <img src="/landing/hero-whatsapp.svg" alt="" className={styles.heroWhatsappArt} />
          </div>
          {/* Original compositions rendered at 4×: foreignObject SVG scales incorrectly in iOS Safari. */}
          <picture data-reveal-load data-motion-delay="180" className={`${styles.heroAssistant} ${styles.heroAssistantOriginal}`}>
            <source media="(max-width: 809px)" width={316} height={238.1875} srcSet="/landing/hero-assistant-mobile-4x.webp" />
            <source media="(max-width: 1199px)" width={429} height={290} srcSet="/landing/hero-assistant-tablet-4x.webp" />
            <img src="/landing/hero-assistant-desktop-4x.webp" alt="" width={582} height={316} className={styles.originalArtwork} />
          </picture>
          <div dir={t.dir} data-reveal-load data-motion-delay="160" className={styles.heroAssistantCompact}>
            <div className={styles.heroAssistantHeading}>
              <img src="/brand/mark.webp" width={24} height={24} alt="" />
              <span>{t("landing.mock.assistant")}</span>
            </div>
            <p className={styles.heroAssistantQuestion}>{t("landing.mock.question")}</p>
            <p className={styles.heroAssistantAnswer}>{t("landing.mock.shortAnswer")}</p>
          </div>
          <div data-reveal-load data-motion-delay="160" className={styles.heroSpeakers}>
            {["a", "b"].map((speaker) => (
              <div key={speaker} className={styles.heroSpeaker}>
                <Image quality={90} src={`/landing/hero-speaker-${speaker}.webp`} alt="" fill priority sizes="(max-width: 809px) 46vw, (max-width: 1360px) 45vw, 626px" className="object-cover" />
              </div>
            ))}
          </div>
          <div aria-hidden className={styles.heroFade} />
          <div data-reveal-load data-motion-delay="160" className={styles.heroControls}>
            {CONTROLS.map(name => <img key={name} src={`/landing/mock-${name}.svg`} alt="" className="size-[26px] lg:size-[50px]" />)}
          </div>
        </div>
      </div>
    </section>
  );
}
