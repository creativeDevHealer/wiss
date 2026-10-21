"use client";

import Image from "next/image";
import { useT } from "@/lib/i18n/client";
import { CtaLink } from "./Shared";

/**
 * The signed-out hero (§14), built to the wiss.co.il reference: a badge on its
 * laurels, the two-tone headline, one call to action, and under it a still of
 * the product inside a live call.
 *
 * Its colours are written out rather than taken from the token set, and that
 * is deliberate — it is the same decision already documented for
 * `.bg-clouds-light` on /login. This is a cloud photograph with white glass
 * panels over it; theming one layer of that would strand the rest, so the
 * whole surface stays light in both themes and carries its own ink. Only the
 * fade at the bottom uses --page, so the photograph blends into whichever
 * theme the rest of the page is drawn in.
 *
 * Reference greys that fell under 4.5:1 were darkened rather than copied
 * (NFR-012): the note under the button, the assistant's answer and the mock
 * input's placeholder are all real text a screen reader reads out.
 */

/** The meeting controls, in the order the reference lays them out. */
const CONTROLS = ["mic", "video", "share", "settings", "end"] as const;

export function LandingHero() {
  const t = useT();

  return (
    <section className="relative isolate overflow-hidden">
      <Image
        src="/landing/hero-sky.webp"
        alt=""
        fill
        priority
        sizes="100vw"
        className="-z-20 object-cover object-top"
      />
      {/* The sky ends by becoming the page, whichever colour that is today. It
          is kept shorter than the frames' bottom margin so that in dark theme
          the hand-over happens under the still, not across it. */}
      <div
        aria-hidden
        className="absolute inset-x-0 bottom-0 -z-10 h-32 bg-gradient-to-b from-transparent to-[var(--page)]"
      />

      <div className="mx-auto flex max-w-[1280px] flex-col items-center px-4 pt-[104px] sm:px-10 lg:pt-[140px]">
        {/* The accuracy badge, held between two laurel branches. The white blur
            behind it is what lifts it off the clouds; the pill itself is
            barely tinted glass. */}
        <div data-reveal className="relative">
          <div aria-hidden className="absolute -inset-x-10 -inset-y-2 bg-white blur-[46px]" />
          <div
            aria-hidden
            // lint-logical-ignore: the laurels are symmetric about a centred badge, so the two insets are equal in either script.
            className="absolute -inset-y-[8px] -left-[42px] -right-[42px] bg-[url(/landing/hero-wreath.svg)] bg-[length:100%_100%] bg-no-repeat sm:-inset-y-[10px] sm:-left-[54px] sm:-right-[54px]"
          />
          <p className="relative flex items-center gap-1 whitespace-nowrap rounded-full bg-white/30 px-3 py-2 text-[0.875rem] tracking-[-0.01em] text-[#30325b] shadow-[0_2.7px_10px_rgba(0,0,0,0.12)] sm:py-3 sm:text-[1.125rem]">
            <img src="/landing/flag-il.svg" alt="" aria-hidden className="size-5 sm:size-8" />
            {t("landing.heroBadge")}
            <img src="/landing/flag-il.svg" alt="" aria-hidden className="size-5 sm:size-8" />
          </p>
        </div>

        <h1 data-reveal className="mt-7 max-w-[795px] text-balance text-center text-[2.25rem] leading-[1.15] tracking-[-0.03em] text-[#4d6df2] sm:mt-9 sm:text-[3rem] lg:text-[4rem]">
          {t("landing.heroLine1").split(" ").map((word, i) => <span key={i} data-hero-word style={{ animationDelay: `${i * 70}ms` }}>{word}{" "}</span>)}
          <br />
          <span className="text-[#30325b]">{t("landing.heroLine2").split(" ").map((word, i) => <span key={i} data-hero-word style={{ animationDelay: `${(i + 3) * 70}ms` }}>{word}{" "}</span>)}</span>
        </h1>

        <p data-reveal className="mt-5 max-w-[480px] text-center text-[1rem] leading-[25px] text-[#292a4b]/75 sm:mt-8 sm:text-[1.125rem]">
          {t.rich("landing.heroSub", {})}
        </p>

        {/* The same button the sections below use, so the whole page hovers alike. */}
        <CtaLink className="mt-7 sm:mt-8">{t("landing.ctaPrimary")}</CtaLink>
        <p className="mt-1 text-[0.875rem] text-black/60">{t("landing.noCard")}</p>
      </div>

      {/* The product still. It is a picture, so it is laid out left-to-right in
          both languages — the mic stays on the left of the control bar and the
          caller on the left of the frame stays there. Only the assistant's own
          text runs in the reading direction of its words. */}
      <div
        dir="ltr"
        data-reveal
        role="img"
        aria-label={t("landing.mock.label")}
        className="relative mx-auto mt-10 w-full max-w-[1280px] px-4 pb-8 sm:px-10 lg:mt-16 lg:pb-0"
      >
        {/* On a phone the assistant sits above the frames and the controls under
            them — the reference's own small-screen order. From lg up all three
            share one stack and the assistant floats over the frames. */}
        <div className="relative flex flex-col items-center lg:block">
          {/* Hangs outside the frames, as in the reference — it is offset from
              the content edge, so the container's own gutter must not count. */}
          <img
            src="/landing/hero-whatsapp.svg"
            alt=""
            aria-hidden
            // lint-logical-ignore: inside the dir="ltr" still — the mark hangs off the picture's left, not the reader's start.
            className="absolute -top-[34px] left-[-8px] z-20 w-[112px] sm:-top-[37px] sm:left-[-51px] sm:w-[194px] lg:-top-[47px] lg:left-[-121px] lg:z-10 lg:w-[274px]"
          />

          {/* The assistant — above the frames on a phone, over them from lg up. */}
          <div className="relative z-10 w-full max-w-[582px] lg:absolute lg:inset-x-0 lg:top-0 lg:mx-auto lg:px-4">
            <div className="relative overflow-hidden rounded-[17px] bg-white/40 p-[6.6px] backdrop-blur-[10.6px]">
              {/* lint-logical-ignore: two decorative blurs inside the dir="ltr" still; they have no reading order. */}
              <div aria-hidden className="absolute -top-[34px] right-6 size-[67px] bg-[#a7d9fa] blur-[20px]" />
              {/* lint-logical-ignore: decorative blur in the dir="ltr" still; it has no reading order. */}
              <div aria-hidden className="absolute bottom-0 left-px size-[67px] bg-[#a8a1f2] blur-[33px]" />

              <div className="relative flex flex-col items-end gap-2 rounded-[13px] border border-[#efefef] bg-white/90 p-3 lg:p-5">
                <div className="flex items-center gap-2">
                  <span className="text-[0.75rem] text-[#476cff] lg:text-[0.9375rem]">
                    {t("landing.mock.assistant")}
                  </span>
                  <img src="/landing/hero-assistant.webp" alt="" aria-hidden className="h-[19px] w-auto" />
                </div>

                {/* lint-logical-ignore: the bubble's tail is drawn in the dir="ltr" still, so its corner is physical. */}
                <p className="rounded-[36px] rounded-br-none bg-[#476cff] px-4 py-2 text-[0.75rem] text-[#f0f3f7] lg:text-[0.9375rem]">
                  {t("landing.mock.question")}
                </p>

                <p
                  dir="auto"
                  className="w-full rounded-[10px_24px_22px_28px] bg-[#f6f6f6] px-4 py-3 text-[0.75rem] leading-[1.6] text-[#6b6b6b] shadow-[0_11px_17px_rgba(0,0,0,0.05)] lg:text-[1rem]"
                >
                  {t("landing.mock.answer")}
                </p>

                <div className="flex w-full items-center gap-2 rounded-[10px] border border-[#d3d3d3] bg-black/[0.03] p-2.5 backdrop-blur-[16px]">
                  <span
                    aria-hidden
                    className="size-[5px] shrink-0 rounded-full bg-[#486eff] shadow-[0_0_0_2px_rgba(81,117,255,0.14)]"
                  />
                  <p dir="auto" className="flex-1 text-end text-[0.75rem] text-[#767676] lg:text-[0.9375rem]">
                    {t("landing.mock.placeholder")}
                  </p>
                </div>
              </div>
            </div>
          </div>

          <div className="mt-4 flex w-full items-start justify-center gap-2.5 sm:gap-4 lg:mt-0 lg:gap-7 lg:pt-[80px] lg:pb-[108px]">
            <div className="relative aspect-[1.17358/1] w-1/2 overflow-hidden rounded-[18px] lg:rounded-[39px]">
              <Image
                src="/landing/hero-speaker-a.webp"
                alt=""
                fill
                priority
                sizes="(max-width: 1024px) 45vw, 600px"
                className="object-fill"
              />
            </div>
            <div className="relative aspect-[1.17358/1] w-1/2 overflow-hidden rounded-[8px] border-[3.64px] border-[#a8c7fa] lg:rounded-[24px]">
              <Image
                src="/landing/hero-speaker-b.webp"
                alt=""
                fill
                priority
                sizes="(max-width: 1024px) 45vw, 600px"
                className="object-fill"
              />
            </div>
          </div>

          {/* The reference's "Rectangle 10": the frames dissolve into the page
              instead of ending on a hard edge. It comes after them in the DOM
              and so paints over them, while the control bar and the assistant
              carry z-10 and stay clear of it. */}
          <div
            aria-hidden
            className="pointer-events-none absolute inset-x-0 bottom-0 h-[26%] bg-[linear-gradient(to_bottom,transparent_0%,var(--page)_72%)] lg:h-[58%]"
          />

          {/* The bar is glass, not a white pill: 30% white over the frames, as
              the reference's own fill measures. That is what lets the fade
              above show through it, so the bar dissolves along with the frames
              instead of floating in front of them. `relative` so it still
              paints over the frames it overlaps — they are positioned, and a
              static sibling would fall behind them. */}
          {/* lint-logical-ignore: centring — left-1/2 with -translate-x-1/2 is the same in either script. */}
          <div className="relative z-10 -mt-6 flex items-center gap-3 rounded-full border-2 border-b-0 border-black/5 bg-white/30 px-4 py-2 lg:absolute lg:bottom-[70px] lg:left-1/2 lg:mt-0 lg:-translate-x-1/2 lg:gap-6 lg:px-8 lg:py-3.5">
            {CONTROLS.map((name) => (
              <img
                key={name}
                src={`/landing/mock-${name}.svg`}
                alt=""
                aria-hidden
                className="size-[26px] lg:size-[50px]"
              />
            ))}
          </div>
        </div>
      </div>
    </section>
  );
}
