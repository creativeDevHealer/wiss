"use client";

import Link from "next/link";
import { Spinner } from "@/components/ui/Spinner";
import { IconBadge } from "@/components/ui/primitives";
import { formatLongDateTime, statusLabel } from "@/lib/format";
import { useT } from "@/lib/i18n/client";
import { captureStageLabel, stageLabel, stageOf, statusDetail } from "./detail";
import { StopBotButton } from "./StopBotButton";

/**
 * Processing progress by stage: capture or upload → transcribing →
 * summarising (the workspace states of §7 of the requirements). Every one of
 * the thirteen statuses lands on a stage or on a state of its own; nothing
 * falls through to "ready".
 *
 * `compact` is the meeting page's form: one slim tinted strip above the tabs,
 * the same words and stages at a size that leaves the panels in view.
 *
 * `canStop` offers stopping the bot while it is on its way or recording — for
 * whoever can write the meeting; the caller knows that, this component does not.
 */
export function StageProgress({
  sessionId,
  status,
  source,
  scheduledAt,
  compact = false,
  canStop = false,
  onStopped,
}: {
  sessionId: string;
  status: string;
  source: string;
  scheduledAt: string | null;
  compact?: boolean;
  canStop?: boolean;
  onStopped?: () => void;
}) {
  const t = useT();
  const stage = stageOf(status);
  const stop = canStop && source === "bot" ? <StopBotButton sessionId={sessionId} status={status} onStopped={onStopped} /> : null;
  const stages = [
    captureStageLabel(source, t.locale),
    stageLabel("transcribe", t.locale),
    stageLabel("summarise", t.locale),
  ];

  const steps = (className: string, labelSize: string) => (
    <ol className={`flex items-start gap-2 ${className}`} aria-label={t("mtg.progress.stagesLabel")}>
      {stages.map((label, i) => {
        const done = stage ? i < stage.index : false;
        const current = stage ? i === stage.index : false;
        return (
          <li key={label} className="flex-1" aria-current={current ? "step" : undefined}>
            <div
              className={`h-1.5 rounded-full ${
                done ? "bg-[var(--color-brand-500)]" : current ? "animate-pulse bg-[var(--color-brand-400)]" : "bg-[var(--line-strong)]"
              }`}
            />
            <span
              className={`mt-1.5 block ${labelSize} ${
                done || current ? "text-[var(--accent-brand-strong)]" : "text-[var(--faint)]"
              }`}
            >
              {label}
              <span className="sr-only">
                {done ? t("mtg.progress.stepDone") : current ? t("mtg.progress.stepCurrent") : t("mtg.progress.stepWaiting")}
              </span>
            </span>
          </li>
        );
      })}
    </ol>
  );

  if (compact) {
    return (
      <div
        title={status === "capturing" ? undefined : t("mtg.progress.canClose")}
        className="flex flex-wrap items-center gap-x-4 gap-y-2.5 rounded-xl border border-[var(--color-brand-200)] bg-[var(--tint-brand)] px-4 py-3"
      >
        <Spinner size={16} />
        {/* NFR-013: progress is announced, not only drawn. */}
        <div aria-live="polite" className="min-w-0 flex-1">
          <p className="text-[0.875rem] font-bold text-[var(--ink)]">{statusLabel(status, t.locale)}</p>
          <p className="text-[0.75rem] text-[var(--muted)]">
            {statusDetail(status, t.locale) ?? t("mtg.progress.processing")}
            {status === "scheduled" && scheduledAt ? <> {formatLongDateTime(scheduledAt, t.locale)}</> : null}
          </p>
        </div>
        {status === "capturing" ? (
          <Link
            href={`/live/${sessionId}`}
            className="inline-flex h-8 shrink-0 items-center rounded-lg bg-[var(--color-brand-600)] px-3 text-[0.75rem] font-medium text-white transition hover:bg-[var(--color-brand-700)]"
          >
            {t("mtg.progress.goLive")}
          </Link>
        ) : null}
        {stop}
        {steps("w-full sm:w-56", "text-[0.6875rem]")}
      </div>
    );
  }

  return (
    <div className="surface px-6 py-12 text-center">
      <IconBadge size="lg">
        <Spinner size={22} />
      </IconBadge>
      {/* NFR-013: progress is announced, not only drawn. */}
      <div aria-live="polite">
        <p className="mt-4 text-[1.0625rem] font-bold text-[var(--ink)]">{statusLabel(status, t.locale)}</p>
        <p className="mt-1 text-[0.875rem] text-[var(--muted)]">
          {statusDetail(status, t.locale) ?? t("mtg.progress.processing")}
          {status === "scheduled" && scheduledAt ? (
            <>
              {" "}
              <span>{formatLongDateTime(scheduledAt, t.locale)}</span>
            </>
          ) : null}
        </p>
      </div>

      {status === "capturing" ? (
        <Link
          href={`/live/${sessionId}`}
          className="mt-4 inline-flex h-9 items-center rounded-xl bg-[var(--color-brand-600)] px-4 text-[0.8125rem] font-medium text-white transition hover:bg-[var(--color-brand-700)]"
        >
          {t("mtg.progress.goLive")}
        </Link>
      ) : (
        <p className="mt-2 text-[0.8125rem] text-[var(--muted)]">{t("mtg.progress.canClose")}</p>
      )}
      {stop ? <div className="mt-3 flex justify-center">{stop}</div> : null}

      {steps("mx-auto mt-7 max-w-md", "text-[0.75rem]")}
    </div>
  );
}
