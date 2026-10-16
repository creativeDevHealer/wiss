"use client";

import { Sparkles, Sync } from "@/components/icons";
import { ButtonLink } from "@/components/ui/Button";
import { Spinner } from "@/components/ui/Spinner";
import type { LiveTranscriptLine } from "@/components/record/LiveAssistant";
import { BrandMark } from "@/lib/brand";
import { formatClock } from "@/lib/format";
import { useT } from "@/lib/i18n/client";
import type { LiveNotesSnapshot } from "@/lib/live-notes";
import { useLiveMeetingNotes, type LiveNotesState } from "@/lib/useLiveMeetingNotes";
import type { LiveState } from "@/lib/useLiveTranscript";
import styles from "./LiveMeetingNotes.module.css";

export function LiveMeetingNotes({ sessionId, lines, active, entitled = true, liveState, sharedNotes }: {
  sessionId: string;
  lines: LiveTranscriptLine[];
  active: boolean;
  entitled?: boolean;
  liveState: LiveState;
  /** A read-only shared projection. Null means no draft yet; undefined is the owner's mode. */
  sharedNotes?: LiveNotesSnapshot | null;
}) {
  const notesState = useLiveMeetingNotes({ sessionId, lines, active, entitled, sharedNotes });
  return <LiveMeetingNotesView notesState={notesState} active={active} entitled={entitled} liveState={liveState} />;
}

export function LiveMeetingNotesView({ notesState, active, entitled = true, liveState }: {
  notesState: LiveNotesState;
  active: boolean;
  entitled?: boolean;
  liveState: LiveState;
}) {
  const t = useT();
  const { notes, writing, error, planBlocked, retry } = notesState;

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
          <button type="button" title={t("common.retry")} aria-label={t("common.retry")} onClick={retry}><Sync size={16} /></button>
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
