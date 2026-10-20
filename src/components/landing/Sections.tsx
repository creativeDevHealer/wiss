"use client";

import Image from "next/image";
import { Fragment } from "react";
import { Clip, Download, Expand, FileText, Sparkles } from "@/components/icons";
import { GmailMark, WhatsAppMark } from "@/components/icons/brands";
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

/**
 * Four figures on a card — what changes once the notes write themselves.
 *
 * Measured off the reference rather than eyeballed: 220px cells, a 36px/72px
 * figure over a 16px/24px line, everything flush to the reading edge, and the
 * dot grid behind them (a 63px pitch at its natural size, which lands at 21px
 * once the artwork is covered into this strip — cheaper drawn than shipped).
 *
 * From `sm` up the row is reversed in Hebrew so the strongest figure sits on
 * the left, which is how the reference lays it out. Below that it wraps two by
 * two and keeps the reading order instead.
 */
export function Metrics() {
  const t = useT();
  return (
    <section aria-label={t("landing.metrics.label")} className="bg-[var(--page)] px-4 pb-16 sm:px-10 lg:pb-24">
      <div className="mx-auto max-w-[1280px] rounded-[22px] bg-[var(--surface)]/50 p-2 shadow-[0_2px_24px_-12px_rgba(15,23,42,0.18)]">
        <div className="relative isolate overflow-hidden rounded-[20px] border border-[var(--line)] bg-[var(--surface)] px-6 py-8 sm:px-[34px] sm:py-10">
          <div
            aria-hidden
            className="absolute inset-0 -z-10 bg-[radial-gradient(circle,var(--line)_0.9px,transparent_0.9px)] bg-[length:21px_21px]"
          />
          <ul className="flex flex-wrap justify-between gap-y-8 sm:flex-nowrap sm:rtl:flex-row-reverse">
            {METRICS.map((key, i) => (
              <Fragment key={key}>
                {i > 0 ? (
                  <li aria-hidden className="hidden w-px self-center bg-[var(--line)] sm:block sm:h-[103px]" />
                ) : null}
                <li data-reveal className="flex w-[calc(50%-1rem)] flex-col items-start gap-3 sm:w-[220px]">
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
    <section aria-labelledby="steps-title" className="bg-[var(--page)] px-4 py-16 sm:px-10 lg:py-24">
      <div className="mx-auto max-w-[1280px]">
        <SectionHeading
          id="steps-title"
          first={t("landing.steps.titleA")}
          second={t("landing.steps.titleB")}
          highlight="first"
        />
        <SectionLead className="mt-5">{t("landing.steps.sub")}</SectionLead>

        <ol className="mt-12 grid gap-8 sm:grid-cols-3 sm:gap-6 lg:gap-8">
          {STEPS.map((key, i) => (
            <li data-reveal key={key}>
              <div className="relative aspect-[1.25/1] overflow-hidden rounded-[20px] bg-[#cfe6fb]">
                <Image
                  src={`/landing/step-${["calendar", "assistant", "inbox"][i]}.webp`}
                  alt={t(`landing.steps.${key}.alt` as TKey)}
                  fill
                  sizes="(max-width: 640px) 90vw, 400px"
                  className="object-cover object-top"
                />
              </div>
              <div className="mt-5 flex items-center gap-2.5">
                <span className="grid size-7 shrink-0 place-items-center rounded-full bg-[#4d6df2] text-[0.8125rem] text-white">
                  <bdi>{i + 1}</bdi>
                </span>
                <h3 className="text-[1.25rem] text-[var(--landing-ink)] sm:text-[1.5rem]">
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
    <section aria-labelledby={id} className="bg-[var(--page)] px-4 py-14 sm:px-10 lg:py-20">
      <div
        className={`mx-auto flex max-w-[1280px] flex-col items-center gap-10 lg:justify-between lg:gap-16 ${
          flip ? "lg:flex-row-reverse" : "lg:flex-row"
        }`}
      >
        <div className="w-full max-w-[520px] shrink-0 lg:w-[45%]">
          <SectionHeading id={id} first={first} second={second} highlight={highlight} inline={inline} align="start" />
          <SectionLead align="start" className="mt-5">
            {body}
          </SectionLead>
          <CheckList items={points} className="mt-7" />
          <div className="mt-8">
            <CtaLink>{cta}</CtaLink>
          </div>
        </div>
        <div data-reveal className="w-full min-w-0 max-w-[540px] shrink-0 lg:w-[540px]">{children}</div>
      </div>
    </section>
  );
}

/** The badge's blue tick-spinner, drawn rather than animated with a GIF. */
function Spinner() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden className="size-4 shrink-0 text-[#4d6df2] sm:size-5">
      {Array.from({ length: 8 }, (_, i) => (
        <rect
          key={i}
          x="11"
          y="1.5"
          width="2"
          height="6"
          rx="1"
          fill="currentColor"
          opacity={0.25 + (i / 8) * 0.75}
          transform={`rotate(${i * 45} 12 12)`}
        />
      ))}
    </svg>
  );
}

/** A run of the skeleton bars the sheet's body is drawn with. */
function Bars({ widths }: { widths: number[] }) {
  return (
    <div className="flex flex-col gap-[3px]" aria-hidden>
      {widths.map((w, i) => (
        <span
          key={i}
          className="h-[6px] rounded-full bg-[linear-gradient(to_left,var(--tint-brand-strong),transparent)]"
          style={{ width: `${w}%` }}
        />
      ))}
    </div>
  );
}

/**
 * The still for the summary block, laid out to the reference's own geometry:
 * the two callers offset at the top right, the sheet under them on the left,
 * the three places the summary is sent stacked between the two, and the badge
 * over the join. It is a picture, so it runs left-to-right in both languages —
 * only the sheet's own words follow their script.
 *
 * The sheet is rebuilt in the DOM rather than shipped as artwork so its text
 * stays real text, translated with the rest of the page.
 */
function SummaryStill() {
  const t = useT();
  const chips = [GmailMark, Sparkles, WhatsAppMark] as const;

  return (
    <div
      dir="ltr"
      role="img"
      aria-label={t("landing.summaryCard.alt")}
      className="relative aspect-[500/430] w-full"
    >
      <Image
        src="/landing/feature-speaker-a.webp"
        alt=""
        width={512}
        height={423}
        sizes="270px"
        // lint-logical-ignore: placed inside the dir="ltr" still, where left is the picture's left in either language.
        className="absolute left-[40%] top-0 h-auto w-[54%] rounded-[7px] shadow-[0_20px_45px_-28px_rgba(15,23,42,0.65)]"
      />
      <Image
        src="/landing/feature-speaker-b.webp"
        alt=""
        width={480}
        height={409}
        sizes="185px"
        // lint-logical-ignore: placed inside the dir="ltr" still, where left is the picture's left in either language.
        className="absolute left-[62%] top-[40%] h-auto w-[37%] rounded-[7px] shadow-[0_20px_45px_-28px_rgba(15,23,42,0.65)]"
      />

      {/* lint-logical-ignore: placed inside the dir="ltr" still, where left is the picture's left in either language. */}
      <div className="absolute left-0 top-[29%] w-[66%] rounded-[12px] border border-dashed border-[#4d6df2] p-[4px]">
        <div className="overflow-hidden rounded-[9px] bg-[var(--surface)] shadow-[0_18px_40px_-28px_rgba(15,23,42,0.5)]">
          {/* What you can do with the sheet, before you have even opened it. */}
          <div className="flex items-center justify-end gap-2 px-3 py-2" aria-hidden>
            <FileText size={12} className="text-[#4d6df2]" />
            <GmailMark size={12} />
            <WhatsAppMark size={12} />
            <span className="mx-1 h-3 w-px bg-[var(--line)]" />
            <Download size={12} className="text-[var(--faint)]" />
            <Clip size={12} className="text-[var(--faint)]" />
            <Expand size={12} className="text-[var(--faint)]" />
          </div>
          <p
            dir="auto"
            className="bg-[var(--tint-brand)] px-3 py-2 text-end text-[0.625rem] text-[var(--ink)] sm:text-[0.75rem]"
          >
            {t("landing.summaryCard.title")}
          </p>
          <div dir="auto" className="px-3 pb-4 pt-3 text-end">
            <p className="text-[0.5625rem] text-[var(--landing-quiet)] sm:text-[0.6875rem]">
              {t("landing.summaryCard.date")}
            </p>
            <p className="text-[0.5625rem] text-[var(--landing-quiet)] sm:text-[0.6875rem]">
              {t("landing.summaryCard.people")}
            </p>
            <div className="mt-3 border-t border-[var(--line)] pt-3">
              <Bars widths={[100, 92, 84]} />
            </div>
            <p className="mt-3 border-t border-[var(--line)] pt-3 text-[0.5625rem] text-[var(--landing-quiet)] sm:text-[0.6875rem]">
              {t("landing.summaryCard.topics")}
            </p>
            <div className="mt-2">
              <Bars widths={[100, 90, 78]} />
            </div>
          </div>
        </div>
      </div>

      {/* Where the summary goes the moment it is written. */}
      {/* lint-logical-ignore: placed inside the dir="ltr" still, where left is the picture's left in either language. */}
      <div className="absolute left-[62%] top-[22%] z-10 flex flex-col gap-[7px]">
        {chips.map((Mark, i) => (
          <span
            key={i}
            className="grid size-[38px] place-items-center rounded-full bg-white shadow-[0_10px_24px_-10px_rgba(15,23,42,0.45)] sm:size-[52px]"
          >
            <Mark size={i === 1 ? 24 : 26} {...(i === 1 ? { className: "text-[#4d6df2]" } : {})} />
          </span>
        ))}
      </div>

      {/* lint-logical-ignore: placed inside the dir="ltr" still, where left is the picture's left in either language. */}
      <span className="absolute left-[22%] top-[11%] flex items-center gap-2 rounded-[14px] border-[3px] border-[var(--ink)] bg-[var(--surface)] px-3 py-2 text-[0.75rem] text-[var(--ink)] shadow-[0_10px_24px_-14px_rgba(15,23,42,0.6)] sm:px-4 sm:text-[1rem]">
        {t("landing.summaryCard.badge")}
        <Spinner />
      </span>

      {/* Back to the call the summary came from. */}
      {/* lint-logical-ignore: placed inside the dir="ltr" still, where left is the picture's left in either language. */}
      <svg viewBox="0 0 90 46" aria-hidden className="absolute left-[60%] top-[87%] w-[20%] text-[#4d6df2]">
        <path
          d="M86 4c-6 26-30 38-58 38"
          fill="none"
          stroke="currentColor"
          strokeWidth="4"
          strokeLinecap="round"
          strokeDasharray="7 8"
        />
        <path d="M28 42 42 32M28 42l12 11" fill="none" stroke="currentColor" strokeWidth="4" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </div>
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
        <Image
          src="/landing/feature-assistant.webp"
          alt={t("landing.blocks.assistant.alt")}
          width={622}
          height={532}
          sizes="(max-width: 1024px) 90vw, 560px"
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
        ]}
        cta={t("landing.blocks.summary.cta")}
        flip
      >
        <SummaryStill />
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
        <Image
          src="/landing/feature-chat.webp"
          alt={t("landing.blocks.chat.alt")}
          width={1169}
          height={856}
          sizes="(max-width: 1024px) 90vw, 620px"
          className="h-auto w-full"
        />
      </Block>
    </>
  );
}
