"use client";

import Link from "next/link";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ArrowLeft } from "@/components/icons";
import { brand } from "@/lib/brand";
import { useT } from "@/lib/i18n/client";
import type { TKey } from "@/lib/i18n/translate";

/**
 * The guided tour. FR-ONB-020–024.
 *
 * Six steps, in the order of the reference screens: the navigation, the
 * real-time assistant ("the Whisperer") with a way into its settings, the
 * capture controls, the cross-meeting question box, the integrations panel and
 * the calendar widget (FR-ONB-021). Position, skip, previous and next on every
 * step (FR-ONB-022); restartable from the header (FR-ONB-023, AppShell).
 *
 * FR-ONB-014: the tour never asks for a calendar connection — onboarding asked
 * once and the dashboard prompt is the second ask. The integrations step says
 * what a connected calendar does and, quietly, where connections are managed.
 *
 * Narrow screens hide the navigation and the rail. A step whose region is not
 * on screen highlights its fallback (the menu button, where AppShell marks it
 * data-tour="menu") or, with none, shows the card centred with a note saying
 * where the region is — never a spotlight on nothing.
 */

type StepKey = "nav" | "assistant" | "capture" | "ask" | "integrations" | "calendar";

interface Step {
  key: StepKey;
  /** The region itself, the most precise marker first. */
  targets: string[];
  /** Where the region is reached when it is not on screen; a note says so. */
  fallbacks?: string[];
  hidden: "inMenu" | "wideOnly";
  /** A way into the region's settings: a button, or a quiet link under the text. */
  action?: { href: string; quiet?: boolean };
}

const STEPS: Step[] = [
  // "nav-list" is the list of destinations without the logo and the plan card;
  // the whole column stands in wherever that marker is absent.
  { key: "nav", targets: ['[data-tour="nav-list"]', '[data-tour="nav"]'], fallbacks: ['[data-tour="menu"]'], hidden: "inMenu" },
  {
    key: "assistant",
    targets: ['[data-tour="assistant-nav"]'],
    fallbacks: ['[data-tour="menu"]'],
    hidden: "inMenu",
    action: { href: "/assistant" },
  },
  { key: "capture", targets: ['[data-tour="capture"]'], hidden: "inMenu" },
  { key: "ask", targets: ['[data-tour="ask"]'], hidden: "wideOnly" },
  {
    key: "integrations",
    targets: ['[data-tour="integrations"]'],
    hidden: "wideOnly",
    action: { href: "/settings?tab=integrations", quiet: true },
  },
  { key: "calendar", targets: ['[data-tour="calendar"]'], hidden: "wideOnly" },
];

/** The tour's copy names the product by its short name ("Wiss"), as the reference screens do. */
const SHORT_BRAND = brand.name.replace(/\s+AI$/i, "");

interface Rect {
  top: number;
  left: number;
  width: number;
  height: number;
}

const PAD = 8;
/** Between the highlight's outline and the card, on every side (reference 10–15). */
const GAP = 5;
/** The closest the card comes to a viewport edge — step 5 (14.jpg) rests on it. */
const MARGIN = 16;
/**
 * A card beside its region hangs from a fixed point: its top edge sits this far
 * above the region's centre line, however tall the step's text makes the card
 * (10.jpg, 11.jpg and 15.jpg all measure 80px).
 */
const SIDE_ANCHOR = 80;

function isShown(el: Element): boolean {
  const r = el.getBoundingClientRect();
  if (r.width === 0 || r.height === 0) return false;
  const style = window.getComputedStyle(el);
  return style.visibility !== "hidden" && style.display !== "none";
}

function firstShown(selectors: string[] | undefined): HTMLElement | null {
  for (const selector of selectors ?? []) {
    const found = document.querySelector<HTMLElement>(selector);
    if (found && isShown(found)) return found;
  }
  return null;
}

export function GuidedTour({ open, onClose }: { open: boolean; onClose: () => void }) {
  const t = useT();
  const [index, setIndex] = useState(0);
  const [rect, setRect] = useState<Rect | null>(null);
  const [pop, setPop] = useState<{ top: number; left: number; width: number } | null>(null);
  const [fallback, setFallback] = useState(false);
  // The card's own height, to flip it above a region near the bottom and to
  // keep it inside the viewport.
  const [cardH, setCardH] = useState(240);
  const cardRef = useRef<HTMLDivElement>(null);

  const step = STEPS[index];
  const last = index === STEPS.length - 1;

  const measure = useCallback(() => {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const width = Math.min(320, vw - MARGIN * 2);

    const own = firstShown(step.targets);
    const el = own ?? firstShown(step.fallbacks);
    setFallback(!own);

    if (!el) {
      setRect(null);
      setPop({ top: Math.max(MARGIN, vh / 2 - cardH / 2), left: Math.max(MARGIN, vw / 2 - width / 2), width });
      return;
    }

    const r = el.getBoundingClientRect();
    if (r.top < 0 || r.bottom > vh) {
      el.scrollIntoView({ block: "nearest" });
    }
    const after = el.getBoundingClientRect();
    const box: Rect = {
      top: after.top - PAD,
      left: after.left - PAD,
      width: after.width + PAD * 2,
      height: after.height + PAD * 2,
    };
    setRect(box);

    // Placement uses the measured, physical rectangle, so it is computed in
    // physical coordinates on purpose. A region in the middle of the page (the
    // capture bar, the question box) gets the card underneath it, centred on
    // it; a region at either edge (the navigation, the rail) gets it
    // alongside, hanging from SIDE_ANCHOR above the region's centre line.
    const central = box.left > vw * 0.2 && box.left + box.width < vw * 0.8;
    const below = central || box.width > vw * 0.55 || vw < 640;
    let left: number;
    let top: number;
    if (below) {
      left = box.left + box.width / 2 - width / 2;
      top = box.top + box.height + GAP;
      if (top + cardH > vh - MARGIN) top = box.top - cardH - GAP;
    } else {
      top = box.top + box.height / 2 - SIDE_ANCHOR;
      left = box.left + box.width / 2 > vw / 2 ? box.left - width - GAP : box.left + box.width + GAP;
    }
    setPop({
      top: Math.max(MARGIN, Math.min(top, vh - cardH - MARGIN)),
      left: Math.max(MARGIN, Math.min(left, vw - width - MARGIN)),
      width,
    });
  }, [step, cardH]);

  useLayoutEffect(() => {
    if (!open) return;
    measure();
  }, [open, measure]);

  // The card's height changes with each step's text; follow it.
  useLayoutEffect(() => {
    if (!open) return;
    const h = cardRef.current?.offsetHeight;
    if (h && Math.abs(h - cardH) > 1) setCardH(h);
  });

  useEffect(() => {
    if (open) setIndex(0);
  }, [open]);

  // The card takes focus on every step, so a screen reader reads it and
  // keyboard users start from it.
  useEffect(() => {
    if (open) cardRef.current?.focus();
  }, [open, index]);

  useEffect(() => {
    if (!open) return;
    const onResize = () => measure();
    window.addEventListener("resize", onResize);
    window.addEventListener("scroll", onResize, true);
    const nextKey = t.dir === "rtl" ? "ArrowLeft" : "ArrowRight";
    const prevKey = t.dir === "rtl" ? "ArrowRight" : "ArrowLeft";
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
      if (e.key === nextKey) setIndex((i) => Math.min(STEPS.length - 1, i + 1));
      if (e.key === prevKey) setIndex((i) => Math.max(0, i - 1));
    };
    document.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("resize", onResize);
      window.removeEventListener("scroll", onResize, true);
      document.removeEventListener("keydown", onKey);
    };
  }, [open, measure, onClose, t.dir]);

  if (!open || !pop) return null;

  const titleId = `tour-title-${step.key}`;
  const vars = { brand: SHORT_BRAND };

  return (
    <div className="fixed inset-0 z-[60] animate-fade-in" role="dialog" aria-modal="true" aria-labelledby={titleId}>
      {rect ? (
        <div
          aria-hidden
          className="pointer-events-none fixed rounded-2xl border-2 border-[var(--color-brand-500)] transition-all duration-200"
          style={{
            top: rect.top,
            // lint-logical-ignore: getBoundingClientRect() coordinates are physical viewport x, not text direction
            left: rect.left,
            width: rect.width,
            height: rect.height,
            boxShadow: "0 0 0 9999px var(--overlay)",
          }}
        />
      ) : (
        <div aria-hidden className="fixed inset-0" style={{ background: "var(--overlay)" }} />
      )}

      {/* Click-through blocker so the tour is modal. */}
      <div className="fixed inset-0" onClick={onClose} />

      <div
        ref={cardRef}
        tabIndex={-1}
        className="fixed rounded-2xl bg-[var(--surface)] p-5 shadow-[var(--shadow-pop)] outline-none animate-pop-in"
        style={{
          top: pop.top,
          // lint-logical-ignore: placed from the target's viewport rect, which is physical x
          left: pop.left,
          width: pop.width,
        }}
      >
        <div className="mb-3 flex items-center justify-between text-[0.75rem]">
          <span className="text-[var(--muted)]" aria-live="polite">
            {t("tour.position", { n: index + 1, total: STEPS.length })}
          </span>
          <button
            type="button"
            onClick={onClose}
            className="rounded text-[var(--muted)] transition hover:text-[var(--ink)] focus-visible:outline-2 focus-visible:outline-[var(--color-brand-500)]"
          >
            {t("tour.skip")}
          </button>
        </div>

        <h2 id={titleId} className="text-[1.0625rem] font-extrabold text-[var(--ink)]">
          {t(`tour.steps.${step.key}.title` as TKey)}
        </h2>
        <p className="mt-2 text-[0.875rem] leading-6 text-[var(--ink-2)]">{t(`tour.steps.${step.key}.body` as TKey, vars)}</p>
        {fallback ? (
          <p className="mt-2 rounded-lg bg-[var(--sunken)] px-2.5 py-1.5 text-[0.75rem] leading-5 text-[var(--muted)]">
            {t(`tour.${step.hidden}` as TKey)}
          </p>
        ) : null}

        {step.action?.quiet ? (
          <Link
            href={step.action.href}
            onClick={onClose}
            className="mt-1.5 inline-block rounded text-[0.75rem] text-[var(--muted)] underline underline-offset-2 transition hover:text-[var(--ink)] focus-visible:outline-2 focus-visible:outline-[var(--color-brand-500)]"
          >
            {t(`tour.steps.${step.key}.action` as TKey)}
          </Link>
        ) : step.action ? (
          <Link
            href={step.action.href}
            onClick={onClose}
            className="mt-4 flex h-10 items-center justify-center gap-2 rounded-xl border border-[var(--color-brand-300)] bg-[var(--surface)] text-[0.875rem] font-bold text-[var(--accent-brand-strong)] transition hover:bg-[var(--tint-brand)] focus-visible:outline-2 focus-visible:outline-[var(--color-brand-500)]"
          >
            {t(`tour.steps.${step.key}.action` as TKey)}
            <ArrowLeft size={15} className="ltr:rotate-180" />
          </Link>
        ) : null}

        <div className="my-4 flex items-center justify-center gap-1.5" aria-hidden>
          {STEPS.map((s, i) => (
            <span
              key={s.key}
              className={`h-1.5 rounded-full transition-all ${
                i === index ? "w-6 bg-[var(--color-brand-500)]" : "w-1.5 bg-[var(--line-strong)]"
              }`}
            />
          ))}
        </div>

        <div className="flex items-center justify-between">
          {index > 0 ? (
            <button
              type="button"
              onClick={() => setIndex((i) => i - 1)}
              className="inline-flex items-center gap-1.5 rounded text-[0.8125rem] text-[var(--muted)] transition hover:text-[var(--ink)] focus-visible:outline-2 focus-visible:outline-[var(--color-brand-500)]"
            >
              <ArrowLeft size={14} className="rtl:rotate-180" />
              {t("tour.prev")}
            </button>
          ) : (
            <span />
          )}

          <button
            type="button"
            onClick={() => (last ? onClose() : setIndex((i) => i + 1))}
            className="inline-flex h-9 items-center gap-1.5 rounded-xl bg-[var(--color-brand-600)] px-4 text-[0.875rem] font-bold text-white transition hover:bg-[var(--color-brand-700)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-brand-500)]"
          >
            {last ? t("tour.done") : t("tour.next")}
            {last ? null : <ArrowLeft size={14} className="ltr:rotate-180" />}
          </button>
        </div>
      </div>
    </div>
  );
}
