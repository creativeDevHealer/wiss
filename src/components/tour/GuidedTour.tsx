"use client";

import Link from "next/link";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ArrowLeft } from "@/components/icons";
import { useT } from "@/lib/i18n/client";
import type { TKey } from "@/lib/i18n/translate";

/**
 * The guided tour. FR-ONB-020–024.
 *
 * Six steps: navigation, capture controls, the cross-meeting question box, the
 * calendar widget, the integrations panel, and the real-time assistant with
 * where it is configured (FR-ONB-021). Skip, previous, next and position on
 * every step (FR-ONB-022); restartable from the header (FR-ONB-023, AppShell).
 *
 * FR-ONB-014: the tour no longer asks for a calendar connection — onboarding
 * asked once and the dashboard prompt is the second ask. The integrations step
 * says where connections live and links there, and that is all.
 *
 * Narrow screens hide the navigation and the rail. A step whose region is not
 * on screen highlights its fallback (the menu button, where AppShell marks it
 * data-tour="menu") or, with none, shows the card centred with a note saying
 * where the region is — never a spotlight on nothing.
 */

type StepKey = "nav" | "capture" | "ask" | "calendar" | "integrations" | "assistant";

interface Step {
  key: StepKey;
  targets: string[];
  hidden: "inMenu" | "wideOnly";
  action?: string;
}

const STEPS: Step[] = [
  { key: "nav", targets: ['[data-tour="nav"]', '[data-tour="menu"]'], hidden: "inMenu" },
  { key: "capture", targets: ['[data-tour="capture"]'], hidden: "inMenu" },
  { key: "ask", targets: ['[data-tour="ask"]'], hidden: "wideOnly" },
  { key: "calendar", targets: ['[data-tour="calendar"]'], hidden: "wideOnly" },
  { key: "integrations", targets: ['[data-tour="integrations"]'], hidden: "wideOnly", action: "/settings?tab=integrations" },
  { key: "assistant", targets: ['[data-tour="assistant-nav"]', '[data-tour="menu"]'], hidden: "inMenu", action: "/assistant" },
];

interface Rect {
  top: number;
  left: number;
  width: number;
  height: number;
}

const PAD = 8;
const GAP = 14;

function isShown(el: Element): boolean {
  const r = el.getBoundingClientRect();
  if (r.width === 0 || r.height === 0) return false;
  const style = window.getComputedStyle(el);
  return style.visibility !== "hidden" && style.display !== "none";
}

export function GuidedTour({ open, onClose }: { open: boolean; onClose: () => void }) {
  const t = useT();
  const [index, setIndex] = useState(0);
  const [rect, setRect] = useState<Rect | null>(null);
  const [pop, setPop] = useState<{ top: number; left: number; width: number } | null>(null);
  const [fallback, setFallback] = useState<"none" | "alt" | "hidden">("none");
  const cardRef = useRef<HTMLDivElement>(null);

  const step = STEPS[index];
  const last = index === STEPS.length - 1;

  const measure = useCallback(() => {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const width = Math.min(320, vw - 24);

    let el: HTMLElement | null = null;
    let which: "none" | "alt" | "hidden" = "hidden";
    for (const [i, selector] of step.targets.entries()) {
      const found = document.querySelector<HTMLElement>(selector);
      if (found && isShown(found)) {
        el = found;
        which = i === 0 ? "none" : "alt";
        break;
      }
    }
    setFallback(which);

    if (!el) {
      setRect(null);
      setPop({ top: Math.max(12, vh / 2 - 140), left: Math.max(12, vw / 2 - width / 2), width });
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
    // physical coordinates on purpose; which side is "beside" follows from
    // where the target actually sits, in either text direction.
    const wide = box.width > vw * 0.55 || vw < 640;
    const tall = box.height > vh * 0.6;
    const sideTop = tall ? box.top + box.height / 2 - 130 : box.top;
    let left: number;
    let top: number;
    if (wide) {
      left = box.left + box.width / 2 - width / 2;
      top = box.top + box.height + GAP;
      if (top > vh - 240) top = Math.max(12, box.top - 240 - GAP);
    } else if (box.left + box.width / 2 > vw / 2) {
      left = box.left - width - GAP;
      top = sideTop;
    } else {
      left = box.left + box.width + GAP;
      top = sideTop;
    }
    setPop({
      top: Math.max(12, Math.min(top, vh - 260)),
      left: Math.max(12, Math.min(left, vw - width - 12)),
      width,
    });
  }, [step]);

  useLayoutEffect(() => {
    if (!open) return;
    measure();
  }, [open, measure]);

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
        <div className="mb-2 flex items-center justify-between text-[0.75rem]">
          <span className="font-medium text-[var(--muted)]" aria-live="polite">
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
        <p className="mt-1.5 text-[0.875rem] leading-6 text-[var(--ink-2)]">{t(`tour.steps.${step.key}.body` as TKey)}</p>
        {fallback !== "none" ? (
          <p className="mt-2 rounded-lg bg-[var(--sunken)] px-2.5 py-1.5 text-[0.75rem] leading-5 text-[var(--muted)]">
            {t(`tour.${step.hidden}` as TKey)}
          </p>
        ) : null}

        {step.action ? (
          <Link
            href={step.action}
            onClick={onClose}
            className="mt-3.5 flex h-10 items-center justify-center gap-2 rounded-xl border border-[var(--color-brand-200)] bg-[var(--tint-brand)] text-[0.875rem] font-bold text-[var(--accent-brand-strong)] transition hover:bg-[var(--tint-brand-strong)] focus-visible:outline-2 focus-visible:outline-[var(--color-brand-500)]"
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
                i === index ? "w-5 bg-[var(--color-brand-600)]" : "w-1.5 bg-[var(--line-strong)]"
              }`}
            />
          ))}
        </div>

        <div className="flex items-center justify-between">
          {index > 0 ? (
            <button
              type="button"
              onClick={() => setIndex((i) => i - 1)}
              className="inline-flex items-center gap-1.5 rounded text-[0.8125rem] font-medium text-[var(--muted)] transition hover:text-[var(--ink)] focus-visible:outline-2 focus-visible:outline-[var(--color-brand-500)]"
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
            className="inline-flex h-9 items-center gap-1.5 rounded-xl bg-[var(--color-brand-600)] px-4 text-[0.8125rem] font-bold text-white transition hover:bg-[var(--color-brand-700)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-brand-500)]"
          >
            {last ? t("tour.done") : t("tour.next")}
            {last ? null : <ArrowLeft size={14} className="ltr:rotate-180" />}
          </button>
        </div>
      </div>
    </div>
  );
}
