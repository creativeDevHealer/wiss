"use client";

import { useEffect, useRef, useState } from "react";
import { Sparkles, Sync } from "@/components/icons";
import { ButtonLink } from "@/components/ui/Button";
import { Spinner } from "@/components/ui/Spinner";
import type { LiveTranscriptLine } from "@/components/record/LiveAssistant";
import { BrandMark } from "@/lib/brand";
import { formatClock } from "@/lib/format";
import { useT } from "@/lib/i18n/client";
import type { LiveNotesResponse, LiveNotesSnapshot } from "@/lib/live-notes";
import { api, ApiError } from "@/lib/store";
import type { LiveState } from "@/lib/useLiveTranscript";
import styles from "./LiveMeetingNotes.module.css";

export function LiveMeetingNotes({ sessionId, lines, active, entitled = true, liveState }: {
  sessionId: string;
  lines: LiveTranscriptLine[];
  active: boolean;
  entitled?: boolean;
  liveState: LiveState;
}) {
  const t = useT();
  const [notes, setNotes] = useState<LiveNotesSnapshot | null>(null);
  const [writing, setWriting] = useState(false);
  const [error, setError] = useState(false);
  const [retry, setRetry] = useState(0);
  const [planBlocked, setPlanBlocked] = useState(false);
  const latest = useRef({ lines, active });
  latest.current = { lines, active };

  useEffect(() => {
    setNotes(null);
    setError(false);
    setPlanBlocked(false);
  }, [sessionId]);

  useEffect(() => {
    if (!entitled || planBlocked) return;
    let stopped = false;
    let busy = false;
    let lastAttempt = 0;
    let lastRead = 0;
    let lastInput = "";
    let caughtUp = false;
    let serverWriting = false;
    const base = `/sessions/${encodeURIComponent(sessionId)}/assistant`;
    const accept = (result: LiveNotesResponse, generated = false) => {
      if (stopped) return;
      if (result.notes) setNotes(old => !old || result.notes!.revision >= old.revision ? result.notes : old);
      serverWriting = result.updating;
      setWriting(result.updating);
      if (generated) setError(false);
    };
    async function tick() {
      if (stopped || busy || document.visibilityState === "hidden") return;
      busy = true;
      try {
        if (!lastRead || Date.now() - lastRead >= 10_000) {
          accept(await api<LiveNotesResponse>(`${base}/notes`));
          lastRead = Date.now();
        }
        const current = latest.current;
        if (stopped || !current.active || serverWriting || Date.now() - lastAttempt < 30_000) return;
        const segments = current.lines.map(l => ({ start_ms: l.startMs, end_ms: l.endMs ?? l.startMs, text: l.text, speaker: l.speaker ?? null }));
        if (!segments.length) return;
        const signature = JSON.stringify(segments);
        if (signature === lastInput && caughtUp) return;
        lastAttempt = Date.now();
        setWriting(true);
        const result = await api<LiveNotesResponse>(`${base}/events`, { method: "POST", json: { t: "live_notes", segments } });
        accept(result, true);
        lastInput = signature;
        caughtUp = !result.updating && !result.pending && !!result.notes && result.notes.as_of_ms >= Math.max(...segments.map(s => s.end_ms));
      } catch (err) {
        if (stopped) return;
        setWriting(false);
        if (err instanceof ApiError && err.code === "plan_required") { setPlanBlocked(true); return; }
        if (err instanceof ApiError && [401, 403, 404].includes(err.status)) { stopped = true; setNotes(null); }
        // The meeting may finish between the status poll and this request.
        if (!(err instanceof ApiError && err.meta?.code === "session_not_live")) setError(true);
      } finally {
        busy = false;
      }
    }
    void tick();
    const timer = window.setInterval(() => void tick(), 3_000);
    return () => { stopped = true; window.clearInterval(timer); };
  }, [sessionId, entitled, planBlocked, retry]);

  const state = !active ? "saved" : writing ? "writing" : liveState === "unavailable" || liveState === "not_in_plan"
    ? "unavailable" : notes ? "listening" : "waiting";
  return (
    <section className={styles.notes} aria-labelledby="live-notes-heading" aria-busy={writing && active}>
      <header className={styles.header}>
        <div className={styles.heading}>
          <BrandMark size={28} priority />
          <h2 id="live-notes-heading">{t("cap.live.notes.title")}</h2>
          <span className={styles.draft}>{t("cap.live.notes.draft")}</span>
        </div>
        {entitled && !planBlocked ? <span role="status" className={styles.status}>
          {writing && active ? <Spinner size={13} /> : active ? <span className={styles.dot} aria-hidden /> : null}
          {t(`cap.live.notes.${state}`)}
        </span> : null}
      </header>

      {!entitled || planBlocked ? <div className={styles.empty}>
        <p>{t("cap.live.notes.notInPlan")}</p>
        <ButtonLink href="/pricing" size="sm" variant="secondary">{t("cap.common.comparePlans")}</ButtonLink>
      </div> : <>
        {error ? <div role="alert" className={styles.error}>
          <span>{t("cap.live.notes.error")}</span>
          <button type="button" title={t("common.retry")} aria-label={t("common.retry")} onClick={() => setRetry(n => n + 1)}><Sync size={16} /></button>
        </div> : null}
        {notes ? <>
          <div className={styles.overview}>
            <h3>{t("cap.live.notes.summary")}</h3>
            <p key={notes.summary} className={styles.arrival} dir="auto">{notes.summary || t("cap.live.notes.noSummary")}</p>
            <span className={styles.timestamp}>{t("cap.live.notes.asOf", { time: formatClock(notes.as_of_ms) })}</span>
          </div>
          <NotesList title={t("cap.live.notes.keyPoints")} items={notes.key_points} empty={t("cap.live.notes.noPoints")} />
          <div className={styles.columns}>
            <NotesList title={t("cap.live.notes.decisions")} items={notes.decisions} empty={t("cap.live.notes.noDecisions")} />
            <NotesList title={t("cap.live.notes.questions")} items={notes.open_questions} empty={t("cap.live.notes.noQuestions")} />
          </div>
          <section className={styles.section}>
            <h3>{t("cap.live.notes.actions")} <span>{notes.action_items.length}</span></h3>
            {notes.action_items.length ? <ul className={styles.actions}>
              {notes.action_items.map((action, i) => <li key={`${i}-${action.text}`} className={styles.arrival}>
                <span className={styles.actionMarker} aria-hidden />
                <div><p dir="auto">{action.text}</p><span className={styles.meta} dir="auto">{action.owner || t("cap.live.notes.unassigned")}{action.due ? ` / ${action.due}` : ""}</span></div>
              </li>)}
            </ul> : <p className={styles.placeholder}>{t("cap.live.notes.noActions")}</p>}
          </section>
        </> : <div className={styles.empty}>
          <Sparkles size={24} />
          <h3>{t(`cap.live.notes.${!active ? "noDraft" : state === "unavailable" ? "unavailable" : writing ? "firstDraft" : "waiting"}`)}</h3>
        </div>}
      </>}
    </section>
  );
}

function NotesList({ title, items, empty }: { title: string; items: string[]; empty: string }) {
  return <section className={styles.section}>
    <h3>{title} <span>{items.length}</span></h3>
    {items.length ? <ul role="list" className={styles.list}>{items.map((item, i) => <li key={`${i}-${item}`} className={styles.arrival} dir="auto">{item}</li>)}</ul>
      : <p className={styles.placeholder}>{empty}</p>}
  </section>;
}
