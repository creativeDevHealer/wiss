"use client";

import { useMemo, useRef } from "react";
import { CalendarDays, ChevronLeft, ChevronRight, Close } from "@/components/icons";
import { useDialogBehaviour } from "@/components/ui/Modal";
import { monthName, weekdayHeaders } from "@/components/capture/intlFormat";
import { dayKey, dayKeyOf } from "@/lib/calendar";
import { useT } from "@/lib/i18n/client";
import { useViewerZone } from "@/lib/useViewerZone";

/**
 * The full-month view behind the calendar header's expand control: one bordered
 * cell per day, sized to hold the day's meetings rather than just its number.
 * Month and weekday names come from Intl in the interface language, and the
 * days are the viewer's own, as the rail's own grid draws them.
 */
export function MonthDialog({
  open,
  onClose,
  cursor,
  onShift,
  today,
  eventDates = [],
}: {
  open: boolean;
  onClose: () => void;
  cursor: Date;
  onShift: (delta: number) => void;
  today: Date;
  eventDates?: string[];
}) {
  const t = useT();
  const zone = useViewerZone();
  const panelRef = useRef<HTMLDivElement>(null);
  useDialogBehaviour(open, onClose, panelRef);

  const year = cursor.getFullYear();
  const month = cursor.getMonth();
  const weekdays = useMemo(() => weekdayHeaders(t.locale), [t.locale]);
  const monthLabel = monthName(month, t.locale);

  const { cells, marked, monthCount } = useMemo(() => {
    const daysInMonth = new Date(year, month + 1, 0).getDate();
    const lead = new Date(year, month, 1).getDay(); // 0 = Sunday
    const list: (number | null)[] = [
      ...Array<null>(lead).fill(null),
      ...Array.from({ length: daysInMonth }, (_, i) => i + 1),
    ];
    while (list.length % 7 !== 0) list.push(null);

    // The viewer's days, as the rail draws them (lib/calendar.ts).
    const prefix = dayKeyOf(year, month, 1).slice(0, 8);
    const inMonth = eventDates.map((iso) => dayKey(iso, zone)).filter((key) => key.startsWith(prefix));

    return {
      cells: list,
      marked: new Set(inMonth.map((key) => Number(key.slice(8)))),
      monthCount: inMonth.length,
    };
  }, [year, month, eventDates, zone]);

  if (!open) return null;

  const todayKey = dayKey(today, zone);
  const isToday = (d: number) => dayKeyOf(year, month, d) === todayKey;

  return (
    <div
      className="fixed inset-0 z-50 grid place-items-center overflow-y-auto p-4 animate-fade-in"
      style={{ background: "var(--overlay)" }}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label={`${monthLabel} ${year}`}
        tabIndex={-1}
        className="w-full max-w-3xl overflow-hidden rounded-2xl bg-[var(--surface)] shadow-[var(--shadow-pop)] outline-none animate-pop-in"
      >
        <header className="flex items-center justify-between gap-4 border-b border-[var(--line)] px-6 py-4">
          <div className="flex items-center gap-3">
            <span className="grid size-11 shrink-0 place-items-center rounded-xl bg-[var(--tint-brand)] text-[var(--accent-brand)]">
              <CalendarDays size={20} variant="Bold" />
            </span>
            <div>
              <h2 className="text-[1.25rem] font-bold leading-6 text-[var(--ink)]">
                {monthLabel} <bdi>{year}</bdi>
              </h2>
              <p className="mt-0.5 text-[0.8125rem] text-[var(--muted)]">
                {t.rich("cap.rail.monthCount", { n: <bdi>{monthCount}</bdi> })}
              </p>
            </div>
          </div>

          {/* The first child sits at the inline-start, so in RTL this renders
              left-to-right as close, next, previous — as in the design. */}
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => onShift(-1)}
              aria-label={t("cap.rail.prevMonth")}
              className="grid size-8 place-items-center rounded-lg text-[var(--muted)] transition hover:bg-[var(--sunken)] hover:text-[var(--ink)]"
            >
              {t.dir === "rtl" ? <ChevronRight size={17} /> : <ChevronLeft size={17} />}
            </button>
            <button
              type="button"
              onClick={() => onShift(1)}
              aria-label={t("cap.rail.nextMonth")}
              className="grid size-8 place-items-center rounded-lg text-[var(--muted)] transition hover:bg-[var(--sunken)] hover:text-[var(--ink)]"
            >
              {t.dir === "rtl" ? <ChevronLeft size={17} /> : <ChevronRight size={17} />}
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label={t("common.close")}
              className="grid size-8 place-items-center rounded-full bg-[var(--sunken)] text-[var(--muted)] transition hover:text-[var(--ink)]"
            >
              <Close size={16} />
            </button>
          </div>
        </header>

        <div className="p-5">
          <div className="grid grid-cols-7 gap-2">
            {weekdays.map((d) => (
              <div key={d} className="pb-1 text-center text-[0.75rem] font-medium text-[var(--faint)]">
                {d}
              </div>
            ))}

            {cells.map((d, i) =>
              d === null ? (
                <div key={`pad-${i}`} aria-hidden />
              ) : (
                <div
                  key={d}
                  className={`min-h-[5.25rem] rounded-xl border p-2 transition ${
                    isToday(d)
                      ? "border-[var(--color-brand-400)] bg-[var(--tint-brand)]"
                      : "border-[var(--line)] hover:border-[var(--line-strong)]"
                  }`}
                >
                  {/* The design sets the date at the cell's inline-end. */}
                  <div className="flex justify-end">
                    {isToday(d) ? (
                      <span className="grid size-6 place-items-center rounded-full bg-[var(--color-brand-600)] text-[0.75rem] font-bold text-white">
                        <bdi>{d}</bdi>
                      </span>
                    ) : (
                      <span className="px-1 text-[0.8125rem] font-bold text-[var(--ink)]">
                        <bdi>{d}</bdi>
                      </span>
                    )}
                  </div>

                  {marked.has(d) ? (
                    <span
                      className="mt-1.5 block h-1.5 w-1.5 rounded-full bg-[var(--color-brand-500)]"
                      aria-label={t("cap.rail.hasMeeting")}
                    />
                  ) : null}
                </div>
              ),
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
