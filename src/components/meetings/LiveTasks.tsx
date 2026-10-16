"use client";

import { ListChecks, RotateCw } from "@/components/icons";
import { Spinner } from "@/components/ui/Spinner";
import { useT } from "@/lib/i18n/client";
import { formatClock } from "@/lib/format";
import type { LiveNotesState } from "@/lib/useLiveMeetingNotes";

export function LiveTasks({ draft, active }: { draft: LiveNotesState; active: boolean }) {
  const t = useT();
  const { notes, writing, error, planBlocked } = draft;
  return <section aria-labelledby="live-tasks-title" className="mb-6 border-b border-[var(--line)] pb-5" aria-busy={writing && active}>
    <header className="mb-4 flex flex-wrap items-center justify-between gap-2">
      <h2 id="live-tasks-title" className="flex items-center gap-2 text-[0.9375rem] font-bold">
        <ListChecks size={18} /> {t("mtg.actions.liveTitle")}
      </h2>
      <span role="status" className="flex items-center gap-1.5 text-[0.75rem] text-[var(--muted)]">
        {active && writing ? <Spinner size={12} /> : null}
        {t(!active ? "mtg.actions.finalizing" : writing ? "cap.live.notes.writing" : "cap.live.notes.draft")}
      </span>
    </header>
    {planBlocked ? <p className="text-[0.875rem] text-[var(--muted)]">{t("cap.live.notes.notInPlan")}</p> : <>
      {error ? <p role="alert" className="mb-3 flex items-center gap-2 text-[0.8125rem] text-[var(--color-danger)]">
        {t("cap.live.notes.error")}
        <button type="button" onClick={draft.retry} title={t("common.retry")} aria-label={t("common.retry")}><RotateCw size={15} /></button>
      </p> : null}
      {notes?.action_items.length ? <ul className="divide-y divide-[var(--line)]">
        {notes.action_items.map((action, i) => <li key={`${i}-${action.text}`} className="flex items-start gap-3 py-3">
          <ListChecks size={16} className="mt-1 shrink-0 text-[var(--accent-brand)]" />
          <div className="min-w-0">
            <p dir="auto" className="break-words text-[0.875rem] leading-6">{action.text}</p>
            <p dir="auto" className="mt-1 break-words text-[0.75rem] text-[var(--muted)]">
              {action.owner || t("cap.live.notes.unassigned")}{action.due ? ` / ${action.due}` : ""}
            </p>
          </div>
        </li>)}
      </ul> : <p className="py-4 text-[0.875rem] text-[var(--muted)]">{t("cap.live.notes.noActions")}</p>}
      {notes ? <p className="mt-3 text-[0.6875rem] text-[var(--muted)]">{t("cap.live.notes.asOf", { time: formatClock(notes.as_of_ms) })}</p> : null}
    </>}
  </section>;
}
