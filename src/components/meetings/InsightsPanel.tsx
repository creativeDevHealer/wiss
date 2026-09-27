"use client";

import { useMemo, type ReactNode } from "react";
import { CircleHelp, Clock, Mic, Users } from "@/components/icons";
import { formatClock, formatNumber } from "@/lib/format";
import { useT } from "@/lib/i18n/client";
import { speakerLookup, type Workspace } from "./detail";
import { meetingInsights } from "./insights";
import { SpeakerAvatar } from "./SpeakerAvatar";
import { HUES, type Hue } from "./hues";
import { useStore } from "@/lib/store";

/**
 * The insights tab: talk time per speaker, the meeting's length, how many
 * spoke, how many questions were asked and the longest monologue — computed
 * from the transcript in the browser (insights.ts), nothing stored. The
 * longest monologue jumps to its first line.
 */
/** The talk-time bucket for lines with no speaker: shown, never counted. */
const UNATTRIBUTED = "unattributed";

export function InsightsPanel({ ws, onCite, compact = false }: { ws: Workspace; onCite: (uid: string) => void; compact?: boolean }) {
  const t = useT();
  const { user, signedIn } = useStore();
  const speakerOf = useMemo(() => speakerLookup(ws.participants), [ws.participants]);

  const { insights, people } = useMemo(() => {
    const people = new Map<string, { name: string; color: string }>();
    const lines = ws.utterances.map((u) => {
      const p = speakerOf(u);
      // Speech nobody has been matched to shares one bucket; it is not a person.
      const key = p?.id ?? (u.speakerLabel ? `label:${u.speakerLabel}` : UNATTRIBUTED);
      if (!people.has(key)) {
        people.set(key, {
          name: p?.displayName ?? u.speakerLabel ?? t("mtg.insights.unattributed"),
          color: p?.color ?? "var(--line-strong)",
        });
      }
      return { id: u.id, speaker: key, startMs: u.startMs, endMs: u.endMs, text: u.text };
    });
    return { insights: meetingInsights(lines), people };
  }, [ws.utterances, speakerOf, t]);

  if (!ws.utterances.length) {
    return <p className="px-6 py-16 text-center text-[0.875rem] text-[var(--muted)]">{t("mtg.insights.empty")}</p>;
  }

  const lengthSeconds = ws.durationSeconds > 0 ? ws.durationSeconds : Math.round(insights.spanMs / 1000);
  // The count is of people. Unattributed speech is listed with its share below,
  // last and grey, so the bars still add up — but it never makes a two-person
  // call read as three.
  const speakerCount = insights.speakers.filter((s) => s.speaker !== UNATTRIBUTED).length;
  const talkTime = [...insights.speakers].sort((a, b) => Number(a.speaker === UNATTRIBUTED) - Number(b.speaker === UNATTRIBUTED));
  const mono = insights.longestMonologue;
  const monoName = mono && mono.speaker !== UNATTRIBUTED ? people.get(mono.speaker)?.name : undefined;
  // Each figure keeps one accent hue: its icon badge, a tinted tile and its value.
  const tile = (hue: Hue) =>
    compact ? "border-b border-[var(--line)] py-3" : `rounded-xl border px-3.5 py-3 ${HUES[hue].border} ${HUES[hue].soft}`;
  const tileLabel = "flex items-center gap-1.5 text-[0.75rem] text-[var(--muted)]";
  const tileValue = (hue: Hue) => `mt-1 text-[1.125rem] font-bold ${HUES[hue].ink}`;
  const badge = (hue: Hue, icon: ReactNode) => (
    <span aria-hidden className={`grid size-5 shrink-0 place-items-center rounded-md ${HUES[hue].ink} ${compact ? HUES[hue].soft : "bg-[var(--surface)]"}`}>{icon}</span>
  );

  return (
    <div className="space-y-6">
      <dl className={compact ? "grid grid-cols-2 gap-x-3" : "grid grid-cols-2 gap-3 xl:grid-cols-4"}>
        <div className={tile("violet")}>
          <dt className={tileLabel}>{badge("violet", <Clock size={12} />)}{t("mtg.insights.length")}</dt>
          <dd className={tileValue("violet")}><bdi dir="ltr">{formatClock(lengthSeconds * 1000)}</bdi></dd>
        </div>
        <div className={tile("blue")}>
          <dt className={tileLabel}>{badge("blue", <Users size={12} />)}{t("mtg.insights.speakers")}</dt>
          <dd className={tileValue("blue")}>
            <bdi>{speakerCount}</bdi>
          </dd>
        </div>
        <div className={tile("pink")}>
          <dt className={tileLabel}>{badge("pink", <CircleHelp size={12} />)}{t("mtg.insights.questions")}</dt>
          <dd className={tileValue("pink")}>
            <bdi>{insights.questions}</bdi>
          </dd>
        </div>
        <div className={tile("amber")}>
          <dt className={tileLabel}>{badge("amber", <Mic size={12} />)}{t("mtg.insights.monologue")}</dt>
          <dd className="mt-1">
            {mono ? (
              <button
                type="button"
                onClick={() => onCite(mono.startId)}
                title={t("mtg.summary.jumpToMoment")}
                className="block max-w-full rounded text-start transition hover:text-[var(--accent-brand-strong)]"
              >
                <span dir="ltr" className={`block text-[1.125rem] font-bold tabular-nums ${HUES.amber.ink}`}>
                  {formatClock(mono.durationMs)}
                </span>
                <span className="block truncate text-[0.75rem] text-[var(--muted)]">
                  <bdi>{monoName}</bdi>
                </span>
              </button>
            ) : (
              <span className={`text-[1.125rem] font-bold ${HUES.amber.ink}`}>—</span>
            )}
          </dd>
        </div>
      </dl>

      <section>
        <h3 className="mb-2.5 text-[0.8125rem] font-bold text-[var(--muted)]">{t("mtg.insights.talkTime")}</h3>
        <ul className="space-y-3">
          {talkTime.map((s) => {
            const person = people.get(s.speaker);
            const percent = Math.round(s.share * 100);
            const self = signedIn && ws.participants.some(p => p.id === s.speaker && p.userId === user.id);
            const first = ws.utterances.find(u => (speakerOf(u)?.id ?? (u.speakerLabel ? `label:${u.speakerLabel}` : UNATTRIBUTED)) === s.speaker);
            return (
              <li key={s.speaker}>
                <button type="button" onClick={() => first && onCite(first.id)} disabled={!first}
                  title={t("mtg.summary.jumpToMoment")}
                  className="flex w-full items-center gap-2 rounded-md py-1 text-start text-[0.8125rem] hover:bg-[var(--sunken)]">
                  <SpeakerAvatar name={person?.name ?? "?"} color={person?.color ?? "var(--muted)"} />
                  <span className="min-w-0 flex-1 break-words font-medium text-[var(--ink)]"><bdi>{person?.name}</bdi>
                    {self ? <span className="ms-1 text-[0.6875rem] font-normal text-[var(--muted)]">{t("mtg.transcript.you")}</span> : null}
                  </span>
                  <span className="shrink-0 tabular-nums text-[var(--muted)]">
                    <bdi dir="ltr">{`${formatNumber(percent, t.locale, 0)}%`}</bdi>
                  </span>
                </button>
                <div aria-hidden className="mt-1 h-1.5 overflow-hidden rounded-full bg-[var(--sunken)]">
                  <div className="h-full rounded-full" style={{ width: `${percent}%`, background: person?.color }} />
                </div>
                <p className="mt-1 text-end text-[0.6875rem] tabular-nums text-[var(--muted)]" dir="ltr">{formatClock(s.talkMs)}</p>
              </li>
            );
          })}
        </ul>
      </section>
    </div>
  );
}
