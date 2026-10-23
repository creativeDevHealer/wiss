"use client";

import Link from "next/link";
import type { ReactNode } from "react";
import { useT } from "@/lib/i18n/client";
import { Check } from "@/components/icons";
import { useSourceSuffix } from "@/components/growth/SourceCapture";

/**
 * The pieces every landing section below the hero is built from.
 *
 * Unlike the hero, these sit on the page rather than on a photograph, so their
 * ink and surfaces follow the theme. Only the reference's brand blue is written
 * out: it reads on both grounds, and it is the one colour the token set has no
 * equivalent for. The panels that DO carry a cloud photograph — the plans, the
 * questions card, the closing banner — keep pinned light ink of their own, the
 * same decision `.bg-clouds-light` documents for /login.
 */

/**
 * A section heading in two parts, one of which carries the reference's
 * hand-drawn highlight — a torn blue streak sitting behind the words.
 *
 * `highlight` says which part gets it — or "both", for the chat block, whose
 * whole line is struck through with it. `tone` says whether the marked part
 * also turns blue, which it does everywhere. `inline` keeps both parts on one
 * line, as the testimonials do.
 */
export function SectionHeading({
  first,
  second,
  highlight = "second",
  tone = "brand",
  inline = false,
  align = "center",
  id,
  className = "",
}: {
  first: string;
  second: string;
  highlight?: "first" | "second" | "both";
  tone?: "brand" | "ink";
  inline?: boolean;
  align?: "center" | "start";
  id?: string;
  className?: string;
}) {
  const part = (text: string, lit: boolean) =>
    lit ? (
      <span className={`relative inline-block max-w-full`}>
        <span
          aria-hidden
          className="absolute -start-[0.12em] -end-[0.12em] top-[0.24em] bottom-[0.2em] bg-[url(/landing/highlight.svg)] bg-[length:100%_100%] bg-no-repeat"
        />
        <span className={`relative ${tone === "brand" ? "text-[#4d6df2]" : ""}`}>{text}</span>
      </span>
    ) : (
      <span>{text}</span>
    );

  return (
    <h2 data-reveal
      id={id}
      className={`text-[2rem] leading-[1.18] tracking-[-0.02em] text-[var(--landing-ink)] sm:text-[2.5rem] lg:text-[3rem] ${
        align === "center" ? "text-center" : "text-start"
      } ${className}`}
    >
      {highlight === "both" ? (
        part(`${first} ${second}`, true)
      ) : (
        <>
          {part(first, highlight === "first")}
          {inline ? " " : <br />}
          {part(second, highlight === "second")}
        </>
      )}
    </h2>
  );
}

/** The grey line under a heading. */
export function SectionLead({
  children,
  align = "center",
  className = "",
}: {
  children: ReactNode;
  align?: "center" | "start";
  className?: string;
}) {
  return (
    <p data-reveal
      className={`max-w-[480px] text-[0.9375rem] leading-6 text-[var(--landing-quiet)] sm:text-[1rem] ${
        align === "center" ? "mx-auto text-center" : "text-start"
      } ${className}`}
    >
      {children}
    </p>
  );
}

/** The one tick the whole landing uses — 24px, the reference's size. */
export function CheckMark({ className = "" }: { className?: string }) {
  return <Check size={22} className={`shrink-0 text-[#8aa0f5] ${className}`} />;
}

/** The reference's tick list: a filled blue circle, then the claim. */
export function CheckList({ items, className = "" }: { items: string[]; className?: string }) {
  return (
    <ul className={`flex flex-col gap-3 ${className}`}>
      {items.map((item) => (
        <li data-reveal key={item} className="flex items-start gap-2.5 text-[0.9375rem] leading-6 text-[var(--landing-quiet)] sm:text-[1rem]">
          <CheckMark className="mt-0.5" />
          {item}
        </li>
      ))}
    </ul>
  );
}

/**
 * The call to action the sections end on: 51px tall on a 16px radius, as every
 * button in the reference is, and with the reference's own hover — a fill that
 * grows out of the centre of the button rather than a flat colour swap. It is
 * a circle that outgrows the box, so it reads as a wipe from the middle.
 *
 * `variant` covers the two the plan cards use.
 */
export function CtaLink({
  href = "/register",
  variant = "solid",
  className = "",
  children,
}: {
  href?: string;
  variant?: "solid" | "outline";
  className?: string;
  children: ReactNode;
}) {
  const t = useT();
  // [growth] the app is another origin, so only the URL can carry the
  // landing's UTM source onto the signup it leads to.
  const sourceSuffix = useSourceSuffix();
  const destination = href.startsWith("/") ? `https://app.wiss.co.il${href}?lang=${t.locale}${sourceSuffix}` : href;
  const solid = variant === "solid";
  return (
    <Link data-reveal
      href={destination}
      className={`group relative isolate inline-flex min-h-[51px] max-w-full py-3 text-center items-center justify-center gap-2 overflow-hidden rounded-[16px] px-7 text-[0.9375rem] tracking-[-0.02em] transition-colors duration-300 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#4d6df2] ${
        solid
          ? "bg-[#4d6df2] text-white shadow-[0_10px_26px_-12px_rgba(77,109,242,0.9)] hover:text-white"
          : "border border-[#4d6df2] bg-[var(--surface)] text-[#4d6df2] hover:text-white"
      } ${className}`}
    >
      <span
        aria-hidden
        className={`absolute start-1/2 top-full -z-10 aspect-square w-0 -translate-x-1/2 -translate-y-1/2 rounded-full transition-[width] duration-400 ease-out group-hover:w-[250%] motion-reduce:transition-none rtl:translate-x-1/2 ${
          solid ? "bg-[#30325b]" : "bg-[#4d6df2]"
        }`}
      />
      {children}
    </Link>
  );
}
