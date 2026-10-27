"use client";

import Image from "next/image";
import type { ReactNode } from "react";
import { ArrowLeft } from "@/components/icons";
import { useT } from "@/lib/i18n/client";
import styles from "./OnboardingChrome.module.css";

/**
 * Eight steps, matching the current flow: name, defaults, role, connect,
 * delivery, source, about, and the Pro trial. The last step is the Pro trial,
 * with Basic offered beside it at equal weight (FR-ONB-013).
 */
export const TOTAL_STEPS = 8;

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
            i < step ? "bg-[var(--color-brand-600)]" : "bg-[var(--sunken)]"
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
  artDecorative = true,
  children,
}: {
  step: number;
  total?: number;
  onBack?: () => void;
  art: ReactNode;
  /** False when the panel carries information (the trial timeline), so it is not hidden from assistive tech. */
  artDecorative?: boolean;
  children: ReactNode;
}) {
  const t = useT();
  return (
    <main id="main" className={`${styles.shell} flex min-h-dvh flex-col lg:flex-row`}>
      <div className="flex flex-1 items-start justify-center bg-[var(--page)] px-6 py-5 lg:items-center lg:py-12">
        <div className={`w-full ${artDecorative ? "max-w-[24.5rem]" : "max-w-[29rem]"}`}>
          <ProgressRail step={step} total={total} />

          <div className="mt-7 flex items-center justify-between">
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
            {/* The rail above already announces "step n of total". */}
            <span aria-hidden="true" dir="ltr" className="text-[0.8125rem] font-medium text-[var(--muted)]">
              {t("onboarding.counter", { n: step, total })}
            </span>
          </div>

          <div key={step} className="mt-6 animate-fade-up">
            {children}
          </div>
        </div>
      </div>

      <aside
        aria-hidden={artDecorative ? true : undefined}
        className={
          artDecorative
            ? `${styles.compactArt} bg-clouds relative flex items-center justify-center overflow-hidden`
            : "bg-clouds relative flex w-full flex-none items-center justify-center py-8 lg:w-auto lg:flex-1 lg:overflow-hidden lg:py-0"
        }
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
      sizes="(max-width: 1023px) 240px, 43vw"
      className={`${styles.scene} w-[86%] max-w-[46rem] object-contain`}
    />
  );
}

/** The trial step's panel: what happens today, during the week, and on day 7. */
export function HowItWorksCard({ price, renewalTerms }: { price: string | null; renewalTerms?: string }) {
  const t = useT();
  const rows = [
    { title: t("onboarding.trial.how.todayTitle"), body: t("onboarding.trial.how.todayBody") },
    { title: t("onboarding.trial.how.tryTitle"), body: t("onboarding.trial.how.tryBody") },
    {
      title: t("onboarding.trial.how.endTitle"),
      body: renewalTerms ?? (price ? t("onboarding.trial.how.endBody", { price }) : t("onboarding.trial.how.endBodyNoPrice")),
    },
  ];

  return (
    <section
      aria-labelledby="ob-how-title"
      className="w-[24rem] max-w-[86%] rounded-2xl bg-[var(--on-clouds-chip)] p-7 shadow-[0_18px_50px_-16px_rgba(15,23,42,0.28)] backdrop-blur"
    >
      <h2 id="ob-how-title" className="text-center text-[1.125rem] font-extrabold text-[var(--ink)]">
        {t("onboarding.trial.how.title")}
      </h2>
      <div className="relative mt-6">
        <span aria-hidden="true" className="absolute bottom-3 start-[0.6875rem] top-3 w-px bg-[var(--color-brand-200)]" />
        <ol className="relative space-y-6">
          {rows.map((r, i) => (
            <li key={r.title} className="flex gap-3">
              <span
                aria-hidden="true"
                className="grid size-6 shrink-0 place-items-center rounded-full bg-[var(--color-brand-600)] text-[0.75rem] font-bold text-white"
              >
                {i + 1}
              </span>
              <div className="min-w-0">
                <div className="text-[0.875rem] font-bold text-[var(--ink)]">{r.title}</div>
                <p className="mt-1 text-[0.8125rem] leading-5 text-[var(--muted)]">{r.body}</p>
              </div>
            </li>
          ))}
        </ol>
      </div>
    </section>
  );
}
