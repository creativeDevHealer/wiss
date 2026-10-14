"use client";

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
  saving = false,
  onStopped,
}: {
  sessionId: string;
  status: string;
  source: string;
  scheduledAt: string | null;
  compact?: boolean;
  canStop?: boolean;
  /** The bot has left and the recording is being stored; the status is still 'capturing'. */
  saving?: boolean;
  onStopped?: () => void;
}) {
  const t = useT();
  const stage = stageOf(status);
  const savingNow = saving && status === "capturing";
  // Nothing to stop once the bot has gone.
  const stop = canStop && source === "bot" && !savingNow
    ? <StopBotButton sessionId={sessionId} status={status} onStopped={onStopped} />
    : null;
  const label = savingNow ? t("mtg.progress.saving") : statusLabel(status, t.locale);
  const detail = savingNow ? t("mtg.progress.savingDetail") : statusDetail(status, t.locale) ?? t("mtg.progress.processing");
  const recording = status === "capturing" && !savingNow;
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
        title={recording ? undefined : t("mtg.progress.canClose")}
        className="flex flex-wrap items-center gap-x-4 gap-y-2.5 rounded-xl border border-[var(--color-brand-200)] bg-[var(--tint-brand)] px-4 py-3"
      >
        {/* Recording is a state, not a wait: a pulsing dot, the spinner for the rest. */}
        {recording ? (
          <span aria-hidden className="relative grid size-4 shrink-0 place-items-center">
            <span className="absolute inset-0 animate-ping rounded-full motion-reduce:animate-none bg-[var(--color-danger)] opacity-30" />
            <span className="size-2.5 rounded-full bg-[var(--color-danger)]" />
          </span>
        ) : (
          <Spinner size={16} />
        )}
        {/* NFR-013: progress is announced, not only drawn. */}
        <div aria-live="polite" className="min-w-0 flex-1">
          <p className="text-[0.875rem] font-bold text-[var(--ink)]">{label}</p>
          <p className="text-[0.75rem] text-[var(--muted)]">
            {detail}
            {status === "scheduled" && scheduledAt ? <> {formatLongDateTime(scheduledAt, t.locale)}</> : null}
          </p>
        </div>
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
        <p className="mt-4 text-[1.0625rem] font-bold text-[var(--ink)]">{label}</p>
        <p className="mt-1 text-[0.875rem] text-[var(--muted)]">
          {detail}
          {status === "scheduled" && scheduledAt ? (
            <>
              {" "}
              <span>{formatLongDateTime(scheduledAt, t.locale)}</span>
            </>
          ) : null}
        </p>
      </div>

      {!recording ? (
        <p className="mt-2 text-[0.8125rem] text-[var(--muted)]">{t("mtg.progress.canClose")}</p>
      ) : null}
      {stop ? <div className="mt-3 flex justify-center">{stop}</div> : null}

      {steps("mx-auto mt-7 max-w-md", "text-[0.75rem]")}
    </div>
  );
}
