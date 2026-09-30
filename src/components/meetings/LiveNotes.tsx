"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Sparkles, Sync } from "@/components/icons";
import { Spinner } from "@/components/ui/Spinner";
import { useT } from "@/lib/i18n/client";
import { ApiError, api } from "@/lib/store";
import type { LiveLine } from "@/lib/useLiveTranscript";

/**
 * The summary tab while a meeting is still going: its main points so far,
 * made from the live transcript (the assistant's summarise_now, FR-RTA-004)
 * and refreshed every few minutes while there is new talk. Provisional: the
 * summary, tasks and decisions of record are made from the recording after
 * the meeting, and replace this.
 */
const REFRESH_MS = 3 * 60_000;
/** Enough talk for a first recap to say something. */
const FIRST_AFTER_LINES = 4;

export function LiveNotes({ sessionId, lines, live }: { sessionId: string; lines: LiveLine[]; live: boolean }) {
  const t = useT();
  const [points, setPoints] = useState<string[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [blocked, setBlocked] = useState<null | "plan" | "ended" | "error">(null);
  const linesRef = useRef(lines);
  linesRef.current = lines;
  /** The end of the talk the shown points cover. */
  const coveredMs = useRef(-1);
  const inFlight = useRef(false);

  const refresh = useCallback(async () => {
    const current = linesRef.current;
    const last = current.at(-1);
    if (!last || inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    try {
      const res = await api<{ points: string[] }>(`/sessions/${encodeURIComponent(sessionId)}/assistant/events`, {
        method: "POST",
        json: {
          t: "summarise_now",
          segments: current.map((l) => ({ start_ms: l.startMs, end_ms: l.endMs ?? l.startMs, text: l.text, speaker: l.speaker ?? null })),
        },
      });
      coveredMs.current = last.endMs ?? last.startMs;
      if (res.points.length) setPoints(res.points);
      setBlocked(null);
    } catch (err) {
      if (err instanceof ApiError && err.code === "plan_required") setBlocked("plan");
      else if (err instanceof ApiError && err.meta.code === "session_not_live") setBlocked("ended");
      else setBlocked("error");
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }, [sessionId]);

  // A first recap once there is enough talk, then one every few minutes while
  // new lines keep coming. Nothing is asked for while the talk is unchanged.
  useEffect(() => {
    if (!live || blocked === "plan" || blocked === "ended") return;
    const due = () => {
      const current = linesRef.current;
      const last = current.at(-1);
      if (!last || (last.endMs ?? last.startMs) <= coveredMs.current) return false;
      return coveredMs.current >= 0 || current.length >= FIRST_AFTER_LINES;
    };
    const first = window.setInterval(() => {
      if (coveredMs.current < 0 && due()) void refresh();
    }, 5_000);
    const periodic = window.setInterval(() => {
      if (coveredMs.current >= 0 && due()) void refresh();
    }, REFRESH_MS);
    return () => {
      window.clearInterval(first);
      window.clearInterval(periodic);
    };
  }, [live, blocked, refresh]);

  return (
    <section aria-labelledby="live-notes-title" className="rounded-2xl border border-[var(--color-brand-300)] bg-[var(--tint-brand)] p-4">
      <div className="flex items-center gap-2">
        <span aria-hidden className="grid size-7 place-items-center rounded-lg bg-[var(--surface)] text-[var(--accent-brand)]">
          <Sparkles size={15} />
        </span>
        <div className="min-w-0 flex-1">
          <h2 id="live-notes-title" className="text-[0.9375rem] font-bold text-[var(--ink)]">
            {t("mtg.liveNotes.title")}
          </h2>
          <p className="text-[0.75rem] leading-5 text-[var(--muted)]">{t("mtg.liveNotes.provisional")}</p>
        </div>
        {live && blocked !== "plan" && blocked !== "ended" ? (
          <button
            type="button"
            onClick={() => void refresh()}
            disabled={busy || lines.length === 0}
            className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-[var(--line)] bg-[var(--surface)] px-2.5 py-1.5 text-[0.75rem] font-medium text-[var(--ink-2)] hover:border-[var(--color-brand-300)] disabled:opacity-50"
          >
            {busy ? <Spinner size={12} /> : <Sync size={13} />}
            {busy ? t("mtg.liveNotes.updating") : t("mtg.liveNotes.refresh")}
          </button>
        ) : null}
      </div>

      <div aria-live="polite" className="mt-3">
        {points ? (
          <ul className="list-disc space-y-1.5 ps-5 text-[0.875rem] leading-6 text-[var(--ink)] marker:text-[var(--accent-brand)]" dir="auto">
            {points.map((p, i) => (
              <li key={i}>{p}</li>
            ))}
          </ul>
        ) : blocked === "plan" ? (
          <p className="text-[0.8125rem] text-[var(--muted)]">{t("mtg.liveNotes.notInPlan")}</p>
        ) : busy ? (
          <p role="status" className="flex items-center gap-2 text-[0.8125rem] text-[var(--muted)]">
            <Spinner size={12} /> {t("mtg.liveNotes.updating")}
          </p>
        ) : (
          <p className="text-[0.8125rem] text-[var(--muted)]">{live ? t("mtg.liveNotes.waiting") : t("mtg.liveNotes.processing")}</p>
        )}
        {blocked === "error" ? <p className="mt-2 text-[0.75rem] text-[var(--muted)]">{t("mtg.liveNotes.failed")}</p> : null}
      </div>
    </section>
  );
}
