"use client";

import { useMemo, type ReactNode } from "react";
import { CircleHelp, Clock, Mic, Users } from "@/components/icons";
import { formatClock, formatNumber } from "@/lib/format";
import { useT } from "@/lib/i18n/client";
import type { WsParticipant, WsUtterance } from "./detail";
import { meetingInsights, type MeetingInsights } from "./insights";
import { ShareRing, SpeakerAvatar } from "./SpeakerAvatar";
import { HUES, type Hue } from "./hues";
import { UNATTRIBUTED, useSpeakers, type Speaker } from "./useSpeakers";
import { liveUtterances } from "./transcriptBlocks";
import type { LiveInsights } from "@/lib/live-insights";

/**
 * The insights: talk time per speaker — a ring with their share, how long
 * they spoke and their pace in words a minute — then the meeting's length,
 * how many spoke, how many questions were asked and the longest monologue.
 * Live totals cover the full feed, even when captions have left the preview.
 * Final figures are computed from the transcript of record (insights.ts).
 * A speaker, and the longest monologue, jump to their first line.
 *
 * `compact` is the meeting page's side rail, as Fireflies lays it out: the
 * talk time first, the figures as quiet rows under it.
 */
export interface InsightsSource {
  participants: WsParticipant[];
  utterances: WsUtterance[];
  /** The recording's length; 0 when unknown, and the transcript's span is used. */
  durationSeconds: number;
  liveInsights?: LiveInsights | null;
  elapsedMs?: number;
}

function useInsights(ws: InsightsSource) {
  // Historic speakers can have fallen out of the caption preview. Keep their
  // identity and colour in first-appearance order, not current talk-time rank.
  const speakerLines = useMemo(() => ws.liveInsights ? liveUtterances(
    [...ws.liveInsights.speakers].sort((a, b) => a.firstStartMs - b.firstStartMs).map(s => ({
      id: s.firstId, startMs: s.firstStartMs, endMs: s.firstStartMs, text: "", speaker: s.label,
    })), ws.participants,
  ) : ws.utterances, [ws.liveInsights, ws.participants, ws.utterances]);
  const speakerOf = useSpeakers(ws.participants, speakerLines);
  return useMemo(() => {
    const people = new Map<string, Speaker>();
    const firstLine = new Map<string, string>();
    if (ws.liveInsights) {
      for (const s of ws.liveInsights.speakers) {
        const line = speakerLines.find(u => u.id === s.firstId)!;
        people.set(s.speaker, speakerOf(line));
        const visible = ws.utterances.find(u => u.speakerLabel === s.label);
        if (visible) firstLine.set(s.speaker, visible.id);
      }
      return { insights: ws.liveInsights, people, firstLine };
    }
    const lines = ws.utterances.map((u) => {
      const s = speakerOf(u);
      if (!people.has(s.key)) people.set(s.key, s);
      if (!firstLine.has(s.key)) firstLine.set(s.key, u.id);
      return { id: u.id, speaker: s.key, startMs: u.startMs, endMs: u.endMs, text: u.text };
    });
    return { insights: meetingInsights(lines), people, firstLine };
  }, [ws.utterances, ws.liveInsights, speakerLines, speakerOf]);
}

/** One row per speaker, most talk first; speech nobody is matched to last, in grey. */
function TalkTime({
  insights,
  people,
  firstLine,
  onCite,
  dense,
}: {
  insights: MeetingInsights;
  people: Map<string, Speaker>;
  firstLine: Map<string, string>;
  onCite: (uid: string) => void;
  dense: boolean;
}) {
  const t = useT();
  const rows = [...insights.speakers].sort(
    (a, b) => Number(a.speaker === UNATTRIBUTED) - Number(b.speaker === UNATTRIBUTED),
  );
  return (
    <ul className={dense ? "space-y-1" : "grid gap-2 sm:grid-cols-[repeat(auto-fill,minmax(15rem,1fr))]"}>
      {rows.map((s) => {
        const person = people.get(s.speaker);
        const unattributed = s.speaker === UNATTRIBUTED;
        const name = unattributed ? t("mtg.insights.unattributed") : (person?.name ?? "?");
        const color = unattributed ? "var(--line-strong)" : (person?.color ?? "var(--muted)");
        const percent = Math.round(s.share * 100);
        const first = firstLine.get(s.speaker);
        return (
          <li key={s.speaker}>
            <button
              type="button"
              onClick={() => first && onCite(first)}
              disabled={!first}
              title={t("mtg.summary.jumpToMoment")}
              className={`flex w-full items-center gap-2.5 rounded-lg text-start transition hover:bg-[var(--sunken)] ${
                dense ? "px-1.5 py-1.5" : "border border-[var(--line)] px-3 py-2.5"
              }`}
            >
              <SpeakerAvatar name={name} color={color} />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[0.8125rem] font-medium leading-5 text-[var(--ink)]">
                  <bdi>{name}</bdi>
                  {person?.self ? (
                    <span className="ms-1 text-[0.6875rem] font-normal text-[var(--muted)]">{t("mtg.transcript.you")}</span>
                  ) : null}
                </span>
                <span className="flex flex-wrap gap-x-1.5 text-[0.6875rem] leading-4 text-[var(--muted)]">
                  <bdi dir="ltr" className="tabular-nums">{formatClock(s.talkMs)}</bdi>
                  {s.wpm !== null ? (
                    <span className="whitespace-nowrap">
                      <span aria-hidden>· </span>
                      {t("mtg.insights.wpm", { n: formatNumber(s.wpm, t.locale, 0) })}
                    </span>
                  ) : null}
                </span>
              </span>
              <ShareRing share={s.share} color={color} label={`${formatNumber(percent, t.locale, 0)}%`} />
            </button>
          </li>
        );
      })}
    </ul>
  );
}

export function InsightsPanel({
  ws,
  onCite,
  compact = false,
  live = false,
  reconnecting = false,
}: {
  ws: InsightsSource;
  onCite: (uid: string) => void;
  compact?: boolean;
  /** Read off the live preview: the figures say they are still moving. */
  live?: boolean;
  reconnecting?: boolean;
}) {
  const t = useT();
  const { insights, people, firstLine } = useInsights(ws);

  if (!ws.utterances.length && !ws.liveInsights && !live) {
    return compact ? null : (
      <p className="px-6 py-16 text-center text-[0.875rem] text-[var(--muted)]">{t("mtg.insights.empty")}</p>
    );
  }

  const lengthMs = ws.liveInsights
    ? (live ? ws.elapsedMs : undefined) ?? ws.liveInsights.elapsedMs
    : !live && ws.durationSeconds > 0 ? ws.durationSeconds * 1000 : insights.spanMs;
  // The count is of people. Unattributed speech is listed with its share,
  // last and grey, so the shares still add up — but it never makes a
  // two-person call read as three.
  const speakerCount = insights.speakers.filter((s) => s.speaker !== UNATTRIBUTED).length;
  const mono = insights.longestMonologue;
  const monoName = mono && mono.speaker !== UNATTRIBUTED ? people.get(mono.speaker)?.name : undefined;

  const monoVisible = mono && ws.utterances.some(u => u.id === mono.startId);
  const monoValue = mono && monoVisible ? (
    <button
      type="button"
      onClick={() => onCite(mono.startId)}
      title={t("mtg.summary.jumpToMoment")}
      className="max-w-full rounded text-start transition hover:text-[var(--accent-brand-strong)]"
    >
      <bdi dir="ltr" className="tabular-nums">{formatClock(mono.durationMs)}</bdi>
      {monoName && !compact ? (
        <span className="ms-1.5 text-[0.75rem] font-normal text-[var(--muted)]">
          <bdi>{monoName}</bdi>
        </span>
      ) : null}
    </button>
  ) : mono ? <bdi dir="ltr" className="tabular-nums">{formatClock(mono.durationMs)}</bdi> : (
    "—"
  );
  const figures: { key: string; hue: Hue; icon: ReactNode; label: string; value: ReactNode }[] = [
    { key: "length", hue: "violet", icon: <Clock size={12} />, label: t("mtg.insights.length"), value: <bdi dir="ltr">{formatClock(lengthMs)}</bdi> },
    { key: "speakers", hue: "blue", icon: <Users size={12} />, label: t("mtg.insights.speakers"), value: <bdi>{speakerCount}</bdi> },
    { key: "questions", hue: "pink", icon: <CircleHelp size={12} />, label: t("mtg.insights.questions"), value: <bdi>{insights.questions}</bdi> },
    { key: "monologue", hue: "amber", icon: <Mic size={12} />, label: t("mtg.insights.monologue"), value: monoValue },
  ];
  const heading = (
    <h3 className="mb-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-[0.6875rem] font-bold uppercase text-[var(--muted)]">
      {t("mtg.insights.talkTime")}
      {live ? (
        <span role="status" className={`inline-flex items-center gap-1 font-medium normal-case ${reconnecting ? "text-[var(--muted)]" : "text-[var(--color-danger)]"}`}>
          <span aria-hidden className={`size-1.5 rounded-full bg-current ${reconnecting ? "" : "animate-pulse"}`} />
          {t(reconnecting ? "mtg.insights.reconnecting" : "mtg.insights.live")}
        </span>
      ) : null}
    </h3>
  );

  if (compact) {
    return (
      <div className="space-y-5">
        <section>
          {heading}
          <TalkTime insights={insights} people={people} firstLine={firstLine} onCite={onCite} dense />
        </section>
        <dl className="space-y-2.5 border-t border-[var(--line)] pt-4">
          {figures.map((f) => (
            <div key={f.key} className="flex items-center gap-2 text-[0.75rem]">
              <dt className="flex min-w-0 flex-1 items-center gap-1.5 text-[var(--muted)]">
                <span aria-hidden className={`grid size-5 shrink-0 place-items-center rounded-md ${HUES[f.hue].ink} ${HUES[f.hue].soft}`}>{f.icon}</span>
                <span className="truncate">{f.label}</span>
              </dt>
              <dd className="max-w-[55%] truncate font-bold text-[var(--ink)]">{f.value}</dd>
            </div>
          ))}
        </dl>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <section className="rounded-xl border border-[var(--line)] p-3 sm:p-4">
        {heading}
        <TalkTime insights={insights} people={people} firstLine={firstLine} onCite={onCite} dense={false} />
      </section>
      {/* Each figure keeps one accent hue: its icon badge, a tinted tile and its value. */}
      <dl className="grid grid-cols-2 gap-3 xl:grid-cols-4">
        {figures.map((f) => (
          <div key={f.key} className={`min-w-0 rounded-xl border px-3.5 py-3 ${HUES[f.hue].border} ${HUES[f.hue].soft}`}>
            <dt className="flex items-center gap-1.5 text-[0.75rem] text-[var(--muted)]">
              <span aria-hidden className={`grid size-5 shrink-0 place-items-center rounded-md bg-[var(--surface)] ${HUES[f.hue].ink}`}>{f.icon}</span>
              {f.label}
            </dt>
            <dd className={`mt-1 truncate text-[1.125rem] font-bold ${HUES[f.hue].ink}`}>{f.value}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}
