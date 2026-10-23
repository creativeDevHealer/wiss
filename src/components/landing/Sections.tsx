"use client";

import Image from "next/image";
import styles from "./Landing.module.css";
import { Fragment } from "react";
import { useT } from "@/lib/i18n/client";
import type { TKey } from "@/lib/i18n/translate";
import { CheckList, CtaLink, SectionHeading, SectionLead } from "./Shared";

/**
 * The three sections under the hero: the proof strip, the three steps, and the
 * three capability blocks. Built to the wiss.co.il reference, on the theme's
 * own surfaces — see Shared.tsx for which colours stay pinned and why.
 */

const METRICS = ["sales", "process", "hours", "productivity"] as const;
const STEPS = ["one", "two", "three"] as const;

/** The small blue rise over each figure — 24px, its own line, as in the reference. */
function Rise() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden className="size-5 shrink-0 text-[#476cff] sm:size-6">
      <path
        d="M12 19V5m0 0-5.5 5.5M12 5l5.5 5.5"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** Original dot-textured strip: four columns on desktop, four rows on phones. */
export function Metrics() {
  const t = useT();
  return (
    <section aria-label={t("landing.metrics.label")} className={styles.metricsSection}>
      <div className={styles.metricsFrame}>
        <div className={styles.metricsPanel}>
          <div
            aria-hidden
            className={styles.metricsTexture}
          />
          <ul className={styles.metricsGrid}>
            {METRICS.map((key, i) => (
              <Fragment key={key}>
                {i > 0 ? (
                  <li aria-hidden className={styles.metricsDivider} />
                ) : null}
                <li data-reveal data-motion-delay={100 + i * 100} className={styles.metric}>
                  <Rise />
                  <span className="text-[1.75rem] leading-tight text-[#476cff] sm:text-[2.25rem] sm:leading-[72px]">
                    <bdi>{t(`landing.metrics.${key}.value` as TKey)}</bdi>
                  </span>
                  <span className="text-[1rem] leading-6 text-[var(--landing-quiet)]">
                    {t(`landing.metrics.${key}.label` as TKey)}
                  </span>
                </li>
              </Fragment>
            ))}
          </ul>
        </div>
      </div>
    </section>
  );
}

/**
 * Connect, be helped, get the summary. The cards run in the reading direction,
 * so in Hebrew step 1 sits on the right — the numbered badge says so either way.
 */
export function Steps() {
  const t = useT();
  return (
    <section aria-labelledby="steps-title" className={styles.stepsSection}>
      <div className="mx-auto max-w-[1280px]">
        <SectionHeading
          id="steps-title"
          first={t("landing.steps.titleA")}
          second={t("landing.steps.titleB")}
          highlight="first"
        />
        <SectionLead className="mt-5">{t("landing.steps.sub")}</SectionLead>

        <ol className={styles.steps}>
          {STEPS.map((key, i) => (
            <li data-reveal data-motion-spring="soft" data-motion-delay={200 + i * 200} key={key} className={styles.step}>
              <div className={styles.stepImage}>
                <Image quality={90}
                  src={`/landing/step-${["calendar", "assistant", "inbox"][i]}.webp`}
                  alt={t(`landing.steps.${key}.alt` as TKey)}
                  fill
                  sizes="(max-width: 400px) calc(100vw - 40px), (max-width: 809px) 360px, 400px"
                  className="object-cover object-top"
                />
              </div>
              <div className={styles.stepHeading}>
                <span className="grid size-7 shrink-0 place-items-center rounded-full bg-[#4d6df2] text-[0.8125rem] text-white">
                  <bdi>{i + 1}</bdi>
                </span>
                <h3 className="min-w-0 text-[1.5rem] leading-tight text-[var(--landing-ink)]">
                  {t(`landing.steps.${key}.title` as TKey)}
                </h3>
              </div>
              <p className="mt-2 text-[1rem] leading-[1.6] text-[var(--landing-quiet)]">
                {t(`landing.steps.${key}.body` as TKey)}
              </p>
            </li>
          ))}
        </ol>
      </div>
    </section>
  );
}

/** One capability: words on one side, a still of the product on the other. */
function Block({
  id,
  first,
  second,
  highlight,
  inline,
  body,
  points,
  cta,
  flip,
  children,
}: {
  id: string;
  first: string;
  second: string;
  /** Which half of the heading carries the streak; "both" strikes the line. */
  highlight?: "first" | "second" | "both";
  /** Keeps both halves of the heading on one line, as the chat block does. */
  inline?: boolean;
  body: string;
  points: string[];
  cta: string;
  /** Puts the still on the reading side instead of the far side. */
  flip?: boolean;
  children: React.ReactNode;
}) {
  return (
    <section aria-labelledby={id} className={styles.featureSection}>
      <div
        className={`${styles.featureRow} ${flip ? styles.featureReversed : ""}`}
      >
        <div className={styles.featureCopy}>
          <SectionHeading id={id} first={first} second={second} highlight={highlight} inline={inline} align="start" />
          <SectionLead align="start" className="mt-5">
            {body}
          </SectionLead>
          <CheckList items={points} className="mt-7" />
          <div className="mt-8">
            <CtaLink>{cta}</CtaLink>
          </div>
        </div>
        <div data-reveal data-motion-delay="200" className={styles.featureArt}>{children}</div>
      </div>
    </section>
  );
}

export function FeatureBlocks() {
  const t = useT();
  return (
    <>
      <Block
        id="block-assistant"
        first={t("landing.blocks.assistant.titleA")}
        second={t("landing.blocks.assistant.titleB")}
        body={t("landing.blocks.assistant.body")}
        points={[
          t("landing.blocks.assistant.one"),
          t("landing.blocks.assistant.two"),
          t("landing.blocks.assistant.three"),
        ]}
        cta={t("landing.blocks.assistant.cta")}
      >
        <Image quality={90}
          src="/landing/feature-assistant.webp"
          alt={t("landing.blocks.assistant.alt")}
          width={622}
          height={532}
          sizes="(max-width: 400px) calc(100vw - 40px), (max-width: 809px) 360px, 500px"
          className="h-auto w-full"
        />
      </Block>

      <Block
        id="block-summary"
        first={t("landing.blocks.summary.titleA")}
        second={t("landing.blocks.summary.titleB")}
        body={t("landing.blocks.summary.body")}
        points={[
          t("landing.blocks.summary.one"),
          t("landing.blocks.summary.two"),
          t("landing.blocks.summary.three"),
          t("landing.blocks.summary.recording"),
        ]}
        cta={t("landing.blocks.summary.cta")}
        flip
      >
        <picture>
          <source media="(max-width: 1199px)" srcSet="/landing/feature-summary-mobile.webp" />
          <img src="/landing/feature-summary-original.svg" alt={t("landing.summaryCard.alt")} width={500} height={549} loading="lazy" className={`${styles.originalArtwork} ${styles.summaryArtwork}`} />
        </picture>
      </Block>

      <Block
        id="block-chat"
        first={t("landing.blocks.chat.titleA")}
        second={t("landing.blocks.chat.titleB")}
        highlight="both"
        inline
        body={t("landing.blocks.chat.body")}
        points={[t("landing.blocks.chat.one"), t("landing.blocks.chat.two"), t("landing.blocks.chat.three")]}
        cta={t("landing.blocks.chat.cta")}
      >
        <Image quality={90}
          src="/landing/feature-chat.webp"
          alt={t("landing.blocks.chat.alt")}
          width={1169}
          height={856}
          sizes="(max-width: 400px) calc(100vw - 40px), (max-width: 809px) 360px, 500px"
          className="h-auto w-full"
        />
      </Block>
    </>
  );
}
