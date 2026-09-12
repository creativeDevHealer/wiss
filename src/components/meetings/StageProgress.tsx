"use client";

import Link from "next/link";
import { Spinner } from "@/components/ui/Spinner";
import { IconBadge } from "@/components/ui/primitives";
import { formatDateTime, statusLabel } from "@/lib/format";
import { useT } from "@/lib/i18n/client";
import { captureStageLabel, stageLabel, stageOf, statusDetail } from "./detail";

/**
 * Processing progress by stage: capture or upload → transcribing →
 * summarising (the workspace states of §7 of the requirements). Every one of
 * the thirteen statuses lands on a stage or on a state of its own; nothing
 * falls through to "ready".
 */
export function StageProgress({
  sessionId,
  status,
  source,
  scheduledAt,
}: {
  sessionId: string;
  status: string;
  source: string;
  scheduledAt: string | null;
}) {
  const t = useT();
  const stage = stageOf(status);
  const stages = [
    captureStageLabel(source, t.locale),
    stageLabel("transcribe", t.locale),
    stageLabel("summarise", t.locale),
  ];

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
              <span>{formatDateTime(scheduledAt, t.locale)}</span>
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

      <ol className="mx-auto mt-7 flex max-w-md items-start gap-2" aria-label={t("mtg.progress.stagesLabel")}>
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
                className={`mt-1.5 block text-[0.75rem] ${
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
    </div>
  );
}
