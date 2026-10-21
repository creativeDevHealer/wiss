"use client";

import Image from "next/image";
import styles from "./Landing.module.css";
import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowLeft } from "@/components/icons";
import { useT } from "@/lib/i18n/client";
import type { TKey } from "@/lib/i18n/translate";
import { LandingPlans } from "./Plans";
import { CtaLink, SectionHeading, SectionLead } from "./Shared";

/**
 * What users say, what it costs, what people ask, and the last invitation.
 *
 * Built to the wiss.co.il reference. The three panels here sit on cloud
 * photographs, so each one keeps its own light ink while the cards and the
 * accordion around them follow the theme (Shared.tsx).
 */

// The four quotes the product's own site publishes. Two more that filled the
// layout were placeholder text with invented names, and are gone until real
// customers give quotes and permission to name them.
const QUOTES = ["one", "two", "three", "four"] as const;
const QUESTIONS = ["one", "two", "three", "four"] as const;

/** The reference's oversized quote glyph, top and bottom of every card. */
function Quote({ className = "" }: { className?: string }) {
  return (
    <span aria-hidden className={`text-[2.25rem] leading-none text-[#4d6df2] ${className}`}>
      &#8220;
    </span>
  );
}

export function Testimonials() {
  const t = useT();
  const strip = useRef<HTMLUListElement>(null);
  const [edge, setEdge] = useState({ atStart: true, atEnd: false });

  /**
   * The strip is a real scroll container, not a transform: one card is one
   * scroll step at every breakpoint, a trackpad or a thumb moves it, and
   * tabbing to a card brings it into view on its own. In RTL Chrome counts
   * scrollLeft down from zero, hence the absolute value and the flipped step.
   */
  const readEdges = useCallback(() => {
    const el = strip.current;
    if (!el) return;
    const x = Math.abs(el.scrollLeft);
    setEdge({ atStart: x <= 4, atEnd: x + el.clientWidth >= el.scrollWidth - 4 });
  }, []);

  useEffect(() => {
    const el = strip.current;
    if (!el) return;
    const resize = new ResizeObserver(readEdges);
    resize.observe(el);
    readEdges();
    return () => resize.disconnect();
  }, [readEdges, t.dir]);

  const move = (step: 1 | -1) => {
    const el = strip.current;
    if (!el) return;
    const card = el.firstElementChild as HTMLElement | null;
    const by = (card ? card.clientWidth + 20 : el.clientWidth) * step;
    el.scrollBy({ left: t.dir === "rtl" ? -by : by, behavior: "smooth" });
  };

  return (
    <section aria-labelledby="voices-title" className="bg-[var(--page)] py-16 lg:py-24">
      <div className="mx-auto max-w-[1280px] px-4 sm:px-10">
        <SectionHeading
          id="voices-title"
          first={t("landing.testimonials.titleA")}
          second={t("landing.testimonials.titleB")}
          inline
        />
        <SectionLead className="mt-5 max-w-[560px]">{t("landing.testimonials.sub")}</SectionLead>
      </div>

      {/* The strip runs the full width, so a further card is always partly in
          view — that is what says the list keeps going. */}
      <div data-reveal className="mt-12">
        <ul
          dir={t.dir}
          ref={strip}
          onScroll={readEdges}
          className="flex snap-x snap-mandatory scroll-px-4 gap-5 overflow-x-auto px-4 pb-3 sm:scroll-px-10 sm:px-10 [-ms-overflow-style:none] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        >
          {QUOTES.map((key) => (
            <li
              key={key}
              dir={t.dir}
              className="flex w-[86%] shrink-0 snap-start flex-col gap-5 rounded-[20px] bg-[var(--surface)] px-8 py-9 shadow-[0_18px_40px_-30px_rgba(15,23,42,0.6)] sm:w-[calc((100%-1.25rem)/2)] lg:w-[calc((100%-2.5rem)/3.15)]"
            >
              <Quote />
              <div className="flex items-start justify-between gap-4">
                <span className="min-w-0 text-start">
                  <span className="block text-[1rem] text-[var(--landing-ink)]">
                    <bdi>{t(`landing.testimonials.${key}.name` as TKey)}</bdi>
                  </span>
                  <span className="block text-[1rem] text-[var(--landing-quiet)]">
                    {t(`landing.testimonials.${key}.role` as TKey)}
                  </span>
                </span>
                <span aria-label={t("landing.testimonials.rating")} className="shrink-0 text-[1.25rem] leading-none text-[#4d6df2]">
                  <span aria-hidden dir="ltr">★★★★★</span>
                </span>
              </div>
              <p className="text-start text-[1rem] leading-[1.7] text-[var(--landing-quiet)]">
                {t(`landing.testimonials.${key}.quote` as TKey)}
              </p>
              <Quote className="self-start" />
            </li>
          ))}
        </ul>

        <div className="mt-8 flex items-center justify-center gap-6">
          {/* Back points the way reading came from, forward the way it goes. */}
          <button
            type="button"
            onClick={() => move(-1)}
            disabled={edge.atStart}
            aria-label={t("landing.testimonials.prev")}
            className="rounded-full p-2 text-[var(--ink)] transition hover:bg-[var(--sunken)] disabled:opacity-30 focus-visible:outline-2 focus-visible:outline-[var(--color-brand-500)]"
          >
            <ArrowLeft size={20} className="rtl:rotate-180" />
          </button>
          <button
            type="button"
            onClick={() => move(1)}
            disabled={edge.atEnd}
            aria-label={t("landing.testimonials.next")}
            className="rounded-full p-2 text-[var(--ink)] transition hover:bg-[var(--sunken)] disabled:opacity-30 focus-visible:outline-2 focus-visible:outline-[var(--color-brand-500)]"
          >
            <ArrowLeft size={20} className="ltr:rotate-180" />
          </button>
        </div>
      </div>
    </section>
  );
}

/**
 * The plans, on the reference's cloud panel. The cards are LandingPlans
 * (Plans.tsx), drawn from the live plan rows — so the prices, hours and seats
 * on this page are the numbers enforcement reads (C6).
 */
export function Pricing() {
  const t = useT();

  return (
    <section aria-labelledby="plans-title" className="bg-[var(--page)]">
      {/* The sky runs the full width of the window — only what sits on it is
          held to the page's column. */}
      <div className="relative isolate overflow-hidden">
        <Image quality={90}
          src="/landing/pricing-sky.webp"
          alt=""
          fill
          sizes="100vw"
          className="-z-20 object-cover object-center"
        />
        {/* The same per-theme scrim every other cloud surface uses, so the
            photograph dims in dark theme instead of standing as a bright band
            over a dark page (see .bg-clouds in globals.css). */}
        <div aria-hidden className="absolute inset-0 -z-10 bg-[image:var(--clouds-scrim)]" />
        <div className="mx-auto max-w-[1280px] px-4 py-14 sm:px-10 lg:py-20">
          <h2 data-reveal
            id="plans-title"
            className="text-center text-[2rem] leading-[1.18] tracking-[-0.02em] text-[var(--landing-panel-ink)] sm:text-[2.5rem] lg:text-[3rem]"
          >
            {t("landing.pricing.title")}
          </h2>
          <p className="mx-auto mt-4 max-w-[520px] text-center text-[0.9375rem] leading-6 text-[var(--landing-quiet)] sm:text-[1rem]">
            {t("landing.pricing.sub")}
          </p>
          <LandingPlans className="mt-9" />
        </div>
      </div>
    </section>
  );
}

/** A plus that becomes a minus, drawn rather than swapped for a second icon. */
function Sign({ open }: { open: boolean }) {
  return (
    <span aria-hidden className="relative grid size-7 shrink-0 place-items-center rounded-full bg-[var(--tint-brand)]">
      <span className="absolute h-[1.5px] w-3 rounded bg-[#4d6df2]" />
      <span
        className={`absolute h-3 w-[1.5px] rounded bg-[#4d6df2] transition-transform duration-200 ${
          open ? "scale-y-0" : "scale-y-100"
        }`}
      />
    </span>
  );
}

export function Faq() {
  const t = useT();
  const [open, setOpen] = useState<string | null>("one");

  return (
    <section aria-labelledby="faq-title" className="bg-[var(--page)] px-4 py-16 sm:px-10 lg:py-24">
      <div className="mx-auto flex max-w-[1280px] flex-col gap-8 min-[1200px]:flex-row min-[1200px]:items-start min-[1200px]:gap-12">
        {/* A fixed height, the reference's 433x534: stretching it would make the
            card grow and shrink every time an answer opened. */}
        <div className={`${styles.faqTitleCard} relative isolate w-full shrink-0 overflow-hidden rounded-[22px] px-6 py-10 min-[1200px]:min-h-[534px] min-[1200px]:w-[430px] lg:px-10 lg:py-14`}>
          <Image quality={90}
            src="/landing/faq-sky.webp"
            alt=""
            fill
            sizes="(max-width: 1024px) 100vw, 300px"
            className="-z-20 object-cover object-center"
          />
          <div aria-hidden className="absolute inset-0 -z-10 bg-[image:var(--clouds-scrim)]" />
          <h2 data-reveal
            id="faq-title"
            className="text-[2rem] leading-[1.18] tracking-[-0.02em] text-[var(--landing-panel-ink)] sm:text-[2.5rem] lg:text-[3rem]"
          >
            {t("landing.faq.titleA")}
            <br />
            {t("landing.faq.titleB")}
          </h2>
        </div>

        <ul className="flex min-w-0 flex-1 flex-col gap-3">
          {QUESTIONS.map((key) => {
            const isOpen = open === key;
            return (
              <li data-reveal key={key} className="rounded-[16px] border border-[var(--line)] bg-[var(--surface)]">
                <h3>
                  <button
                    type="button"
                    aria-expanded={isOpen}
                    aria-controls={`faq-${key}`}
                    onClick={() => setOpen(isOpen ? null : key)}
                    className="flex w-full items-center justify-between gap-4 rounded-[16px] px-6 py-6 text-start text-[1.125rem] text-[var(--landing-ink)] focus-visible:outline-2 focus-visible:outline-[var(--color-brand-500)] sm:text-[1.5rem]"
                  >
                    {t(`landing.faq.${key}.q` as TKey)}
                    <Sign open={isOpen} />
                  </button>
                </h3>
                <div id={`faq-${key}`} aria-hidden={!isOpen} className={styles.faqAnswer} data-open={isOpen}>
                  <div className="overflow-hidden"><p className="px-6 pb-6 text-[1rem] leading-6 text-[var(--landing-quiet)]">{t(`landing.faq.${key}.a` as TKey)}</p></div>
                </div>
              </li>
            );
          })}
        </ul>
      </div>
    </section>
  );
}

/** The closing invitation, on the cloud banner with the glass mark. */
export function FinalCta() {
  const t = useT();
  return (
    <section aria-labelledby="closing-title" className={styles.closingSection}>
      <div className={`${styles.closingBanner} relative isolate mx-auto flex max-w-[1280px] items-start justify-center overflow-hidden rounded-[22px] min-[810px]:justify-start`}>
        <picture className="absolute inset-0 -z-20">
          <source media="(max-width: 809px)" srcSet="/landing/cta-sky-mobile.webp" />
          <img src="/landing/cta-sky.webp" alt="" width={1280} height={345} loading="lazy" className="h-full w-full object-cover object-center" />
        </picture>
        <div aria-hidden className="absolute inset-0 -z-10 bg-[image:var(--clouds-scrim)]" />
        <div className="flex w-full flex-col items-center gap-7 min-[810px]:w-[48%]">
          <h2 data-reveal
            id="closing-title"
            className="text-center text-[2rem] leading-[1.18] tracking-[-0.02em] text-[var(--landing-panel-ink)] sm:text-[2.5rem] lg:text-[3rem]"
          >
            {t("landing.finalCta.lineA")}
            <br />
            {t("landing.finalCta.lineB")}
          </h2>
          <CtaLink>{t("landing.finalCta.cta")}</CtaLink>
        </div>
      </div>
    </section>
  );
}
