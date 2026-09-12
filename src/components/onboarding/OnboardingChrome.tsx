"use client";

import Image from "next/image";
import type { ReactNode } from "react";
import { ArrowLeft } from "@/components/icons";
import { useT } from "@/lib/i18n/client";

/**
 * Seven steps, not the benchmark's nine (FR-ONB-002: every step after the
 * first has a back control; position is shown as n of total). The last step
 * is the first capture, not a trial offer — FR-ONB-012.
 */
export const TOTAL_STEPS = 7;

export function ProgressRail({ step, total = TOTAL_STEPS }: { step: number; total?: number }) {
  const t = useT();
  return (
    <div
      className="flex items-center gap-1.5"
      role="progressbar"
      aria-valuemin={1}
      aria-valuemax={total}
      aria-valuenow={step}
      aria-label={t("onboarding.progress", { n: step, total })}
    >
      {Array.from({ length: total }, (_, i) => (
        <span
          key={i}
          className={`h-[3px] flex-1 rounded-full transition-colors ${
            i < step ? "bg-[var(--color-brand-600)]" : "bg-[var(--line)]"
          }`}
        />
      ))}
    </div>
  );
}

/** The split screen: form at the inline-start, artwork at the inline-end. */
export function OnboardingLayout({
  step,
  total = TOTAL_STEPS,
  onBack,
  art,
  children,
}: {
  step: number;
  total?: number;
  onBack?: () => void;
  art: ReactNode;
  children: ReactNode;
}) {
  const t = useT();
  return (
    <main id="main" className="flex min-h-dvh">
      <div className="flex flex-1 items-center justify-center bg-[var(--surface)] px-6 py-12">
        <div className="w-full max-w-[24.5rem]">
          <ProgressRail step={step} total={total} />

          <div className="mt-4 flex items-center justify-between">
            {onBack ? (
              <button
                type="button"
                onClick={onBack}
                className="inline-flex items-center gap-1.5 rounded text-[0.8125rem] font-medium text-[var(--ink-2)] transition hover:text-[var(--ink)] focus-visible:outline-2 focus-visible:outline-[var(--color-brand-500)]"
              >
                {/* A directional glyph: it mirrors with the text direction. */}
                <ArrowLeft size={15} className="rtl:rotate-180" />
                {t("common.back")}
              </button>
            ) : (
              <span />
            )}
            <span className="text-[0.8125rem] font-medium text-[var(--muted)]">
              {t("onboarding.progress", { n: step, total })}
            </span>
          </div>

          <div key={step} className="mt-7 animate-fade-up">
            {children}
          </div>
        </div>
      </div>

      <aside
        aria-hidden="true"
        className="bg-clouds relative hidden flex-1 items-center justify-center overflow-hidden lg:flex"
      >
        {art}
      </aside>
    </main>
  );
}

export function ArtImage({ src, priority }: { src: string; priority?: boolean }) {
  return (
    <Image
      src={src}
      alt=""
      width={900}
      height={700}
      priority={priority}
      className="w-[86%] max-w-[46rem] object-contain drop-shadow-[0_24px_48px_rgba(15,23,42,0.16)]"
    />
  );
}
