"use client";

import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ChevronDown, Close, FileText, Pencil, Search } from "@/components/icons";
import { Button } from "@/components/ui/Button";
import { canStore } from "@/lib/consent";
import { formatClock } from "@/lib/format";
import { useT } from "@/lib/i18n/client";
import { useStore } from "@/lib/store";
import { SPEAKER_COLOURS, speakerLookup, type WsParticipant, type WsUtterance } from "./detail";
import { PanelEmpty } from "./PanelEmpty";
import { SpeakerAvatar } from "./SpeakerAvatar";
import { LOW_CONFIDENCE, findMatches, queryKey, removeFillers } from "./transcriptText";

/**
 * The transcript. FR-MTG-001, FR-MTG-003, FR-ASR-013/014/015/017.
 *
 * It follows playback — the line being spoken is marked and kept in view —
 * until the reader scrolls on their own; then it stops, and a control brings
 * it back to the live position. Search marks every match of the term, counts
 * them, and steps through them with Enter / Shift+Enter, folding Hebrew the way
 * the server's search key does (§9.4). Two reading toggles change nothing
 * stored: marking low-confidence lines, and hiding filler words.
 *
 * Laid out as the existing app's transcript panel: a full-width grey search
 * field, then the lines filling the column — or, with no transcript, a grey
 * document icon and "no transcript available" centred. The count, the
 * previous/next steps and the two toggles are small, under the field.
 */

const CONFIDENCE_KEY = "wiss.transcript.confidence";
const FILLERS_KEY = "wiss.transcript.fillers";

function readFlag(key: string): boolean {
  try {
    return window.localStorage.getItem(key) === "1";
  } catch {
    return false;
  }
}
function writeFlag(key: string, on: boolean) {
  // NFR-044: kept only with consent (lib/consent.ts); without it the toggle lasts for this page.
  if (!canStore("preferences")) return;
  try {
    window.localStorage.setItem(key, on ? "1" : "0");
  } catch {
    /* private mode */
  }
}

interface Match {
  uttId: string;
  start: number;
  end: number;
}

function withMarks(text: string, ranges: [number, number][], active: [number, number] | null): ReactNode {
  if (!ranges.length) return text;
  const out: ReactNode[] = [];
  let at = 0;
  ranges.forEach(([s, e], i) => {
    if (s > at) out.push(<Fragment key={`t${i}`}>{text.slice(at, s)}</Fragment>);
    const isActive = active !== null && active[0] === s && active[1] === e;
    out.push(
      <mark
        key={`m${i}`}
        data-active={isActive || undefined}
        className={`rounded px-0.5 ${
          isActive ? "bg-[var(--color-warn-solid)] text-white" : "bg-[var(--color-warn-soft)] text-[var(--ink)]"
        }`}
      >
        {text.slice(s, e)}
      </mark>,
    );
    at = e;
  });
  if (at < text.length) out.push(<Fragment key="tail">{text.slice(at)}</Fragment>);
  return out;
}

export function TranscriptPane({
  utterances,
  participants,
  currentMs,
  playing,
  canWrite,
  onSeek,
  onEdit,
  onRename,
  focus,
  heightClass = "",
}: {
  utterances: WsUtterance[];
  participants: WsParticipant[];
  currentMs: number;
  playing: boolean;
  canWrite: boolean;
  onSeek: (ms: number) => void;
  onEdit: (id: string, text: string) => Promise<void>;
  onRename: (p: WsParticipant) => void;
  /** Scroll to and flash a line — a citation, a task's source. */
  focus: { id: string; nonce: number } | null;
  heightClass?: string;
}) {
  const t = useT();
  const container = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState("");
  const [activeMatch, setActiveMatch] = useState(0);
  const [markConfidence, setMarkConfidence] = useState(false);
  const [hideFillers, setHideFillers] = useState(false);
  const [follow, setFollow] = useState(true);
  const [editing, setEditing] = useState<{ id: string; text: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const [flash, setFlash] = useState<string | null>(null);
  const programmatic = useRef(0);

  useEffect(() => {
    setMarkConfidence(readFlag(CONFIDENCE_KEY));
    setHideFillers(readFlag(FILLERS_KEY));
  }, []);

  const speakerOf = useMemo(() => speakerLookup(participants), [participants]);
  // A speaker not yet matched to a participant still keeps one colour of its
  // own, in order of first appearance, so voices tell apart at a glance.
  const labelColour = useMemo(() => {
    const order = new Map<string, string>();
    for (const u of utterances) {
      if (u.speakerLabel && !order.has(u.speakerLabel)) {
        order.set(u.speakerLabel, SPEAKER_COLOURS[(participants.length + order.size) % SPEAKER_COLOURS.length]);
      }
    }
    return (label: string | null) => (label ? order.get(label) ?? null : null);
  }, [utterances, participants.length]);
  // Whose voice is the reader's own: the speaker the meeting matched to their
  // account, by email or by the name they go by (server/participants.ts).
  const { user } = useStore();

  // What each line shows: fillers hidden or not. Search runs over what is shown.
  const shown = useMemo(
    () => utterances.map((u) => ({ u, text: hideFillers ? removeFillers(u.text) : u.text })),
    [utterances, hideFillers],
  );

  const key = useMemo(() => (query.trim().length >= 2 ? queryKey(query) : ""), [query]);
  const { matches, byUtt } = useMemo(() => {
    const matches: Match[] = [];
    const byUtt = new Map<string, [number, number][]>();
    if (!key) return { matches, byUtt };
    for (const { u, text } of shown) {
      const ranges = findMatches(text, key);
      if (ranges.length) {
        byUtt.set(u.id, ranges);
        for (const [start, end] of ranges) matches.push({ uttId: u.id, start, end });
      }
    }
    return { matches, byUtt };
  }, [shown, key]);

  useEffect(() => setActiveMatch(0), [key]);

  const scrollToLine = useCallback((id: string, smooth = true) => {
    const box = container.current;
    const el = box?.querySelector<HTMLElement>(`[data-utt="${id}"]`);
    if (!box || !el) return;
    programmatic.current = Date.now();
    const top = el.offsetTop - box.clientHeight / 2 + el.clientHeight / 2;
    box.scrollTo({ top: Math.max(0, top), behavior: smooth ? "smooth" : "auto" });
  }, []);

  // The active search match comes into view.
  useEffect(() => {
    const m = matches[activeMatch];
    if (m) scrollToLine(m.uttId);
  }, [activeMatch, matches, scrollToLine]);

  // A citation or a task's source: scroll to it and flash it.
  useEffect(() => {
    if (!focus) return;
    setFollow(false);
    scrollToLine(focus.id);
    setFlash(focus.id);
    const t = window.setTimeout(() => setFlash(null), 1600);
    return () => window.clearTimeout(t);
  }, [focus, scrollToLine]);

  // The line being spoken: the last one that has started.
  const currentId = useMemo(() => {
    if (currentMs <= 0 && !playing) return null;
    let lo = 0;
    let hi = utterances.length - 1;
    let found = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (utterances[mid].startMs <= currentMs) {
        found = mid;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    return found >= 0 ? utterances[found].id : null;
  }, [currentMs, playing, utterances]);

  useEffect(() => {
    if (playing && follow && currentId && !editing) scrollToLine(currentId);
  }, [currentId, playing, follow, editing, scrollToLine]);

  // The reader took over the scroll: stop following until they ask.
  const userScrolled = () => {
    if (playing && Date.now() - programmatic.current > 900) setFollow(false);
  };

  function step(delta: number) {
    if (!matches.length) return;
    setActiveMatch((i) => (i + delta + matches.length) % matches.length);
  }

  async function save() {
    if (!editing) return;
    setSaving(true);
    try {
      await onEdit(editing.id, editing.text);
      setEditing(null);
    } catch {
      /* the page reports it; the editor stays open with the text */
    } finally {
      setSaving(false);
    }
  }

  const active = matches[activeMatch] ?? null;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="px-4 pb-3">
        <div className="relative">
          <Search size={16} className="pointer-events-none absolute inset-y-0 start-3 my-auto text-[var(--faint)]" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                step(e.shiftKey ? -1 : 1);
              } else if (e.key === "Escape") setQuery("");
            }}
            placeholder={t("mtg.transcript.searchPlaceholder")}
            aria-label={t("mtg.transcript.searchLabel")}
            className="h-10 w-full rounded-lg border border-[var(--line)] bg-[var(--sunken)] ps-9 pe-9 text-[0.8125rem] text-[var(--ink)] outline-none transition placeholder:text-[var(--faint)] focus:ring-2 focus:ring-[var(--color-brand-300)]"
          />
          {query ? (
            <button
              type="button"
              onClick={() => setQuery("")}
              aria-label={t("mtg.transcript.clearSearch")}
              className="absolute inset-y-0 end-2.5 my-auto grid size-5 place-items-center rounded text-[var(--faint)] hover:text-[var(--ink)]"
            >
              <Close size={12} />
            </button>
          ) : null}
        </div>
        {key ? (
          <div className="mt-1.5 flex items-center justify-end gap-1 text-[0.75rem] text-[var(--muted)]">
            <span aria-live="polite" className="tabular-nums">
              {matches.length
                ? t.rich("mtg.transcript.matchOf", {
                    n: <bdi>{activeMatch + 1}</bdi>,
                    total: <bdi>{matches.length}</bdi>,
                  })
                : t("mtg.transcript.noMatches")}
            </span>
            <button
              type="button"
              onClick={() => step(-1)}
              disabled={!matches.length}
              aria-label={t("mtg.transcript.prevMatch")}
              className="grid size-6 place-items-center rounded-md hover:bg-[var(--sunken)] disabled:opacity-40"
            >
              <ChevronDown size={14} className="rotate-180" />
            </button>
            <button
              type="button"
              onClick={() => step(1)}
              disabled={!matches.length}
              aria-label={t("mtg.transcript.nextMatch")}
              className="grid size-6 place-items-center rounded-md hover:bg-[var(--sunken)] disabled:opacity-40"
            >
              <ChevronDown size={14} />
            </button>
          </div>
        ) : null}
      </div>

      {/* The reading toggles — secondary, and only where there is something to read. */}
      {utterances.length > 0 ? (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 pb-2 text-[0.6875rem] text-[var(--muted)]">
          <label className="inline-flex items-center gap-1">
            <input
              type="checkbox"
              checked={markConfidence}
              onChange={(e) => {
                setMarkConfidence(e.target.checked);
                writeFlag(CONFIDENCE_KEY, e.target.checked);
              }}
              className="size-3 accent-[var(--color-brand-600)]"
            />
            {t("mtg.transcript.markLowConfidence")}
          </label>
          <label className="inline-flex items-center gap-1">
            <input
              type="checkbox"
              checked={hideFillers}
              onChange={(e) => {
                setHideFillers(e.target.checked);
                writeFlag(FILLERS_KEY, e.target.checked);
              }}
              className="size-3 accent-[var(--color-brand-600)]"
            />
            {t("mtg.transcript.hideFillers")}
          </label>
          {!follow && playing && currentId ? (
            <button
              type="button"
              onClick={() => {
                setFollow(true);
                scrollToLine(currentId);
              }}
              className="ms-auto rounded-md bg-[var(--tint-brand)] px-2 py-0.5 font-medium text-[var(--accent-brand-strong)] transition hover:bg-[var(--tint-brand-strong)]"
            >
              {t("mtg.transcript.backToCurrent")}
            </button>
          ) : null}
        </div>
      ) : null}

      {utterances.length === 0 ? (
        <PanelEmpty icon={<FileText size={40} />} text={t("mtg.transcript.empty")} className="flex-1" />
      ) : (
        <div
          ref={container}
          onWheel={userScrolled}
          onTouchMove={userScrolled}
          onScroll={userScrolled}
          className={`relative min-h-0 flex-1 overflow-y-auto scroll-thin px-4 pb-4 ${heightClass}`}
        >
          <ol className="space-y-2">
            {shown.map(({ u, text }) => {
              if (!text && editing?.id !== u.id) return null;
              const p = speakerOf(u);
              const colour = p?.color ?? labelColour(u.speakerLabel);
              const isCurrent = u.id === currentId;
              const low = markConfidence && u.confidence !== null && u.confidence < LOW_CONFIDENCE;
              const ranges = byUtt.get(u.id) ?? [];
              const activeRange = active && active.uttId === u.id ? ([active.start, active.end] as [number, number]) : null;
              return (
                <li
                  key={u.id}
                  data-utt={u.id}
                  aria-current={isCurrent ? "true" : undefined}
                  style={{ contentVisibility: "auto", containIntrinsicSize: "auto 64px" }}
                  className={`rounded-lg border-s-2 px-2.5 py-3 transition ${
                    isCurrent
                      ? "border-[var(--color-brand-500)] bg-[var(--tint-brand)]"
                      : "border-transparent hover:bg-[var(--sunken)]"
                  } ${flash === u.id ? "ring-2 ring-[var(--color-brand-400)]" : ""}`}
                >
                  <div className="flex items-center gap-2">
                    <SpeakerAvatar name={p?.displayName ?? u.speakerLabel ?? t("mtg.common.speaker")} color={colour ?? "var(--muted)"} />
                    {/* FR-ASR-013: rename once, everywhere this speaker appears. */}
                    <button
                      type="button"
                      onClick={() => p && canWrite && onRename(p)}
                      disabled={!p || !canWrite}
                      title={p && canWrite ? t("mtg.transcript.renameSpeaker") : undefined}
                      className="min-w-0 break-words text-start text-[0.75rem] font-bold enabled:hover:underline"
                      style={{ color: colour ? `color-mix(in srgb, ${colour} 75%, var(--ink))` : "var(--muted)" }}
                    >
                      <bdi>{p?.displayName ?? u.speakerLabel ?? t("mtg.common.speaker")}</bdi>
                      {p?.userId && p.userId === user.id ? (
                        <span className="ms-1 font-normal text-[var(--muted)]">{t("mtg.transcript.you")}</span>
                      ) : null}
                    </button>
                    <button
                      type="button"
                      onClick={() => onSeek(u.startMs)}
                      aria-label={t("mtg.common.playFrom", { time: formatClock(u.startMs) })}
                      className="shrink-0 text-[0.6875rem] text-[var(--accent-brand)] underline decoration-[var(--line-strong)] underline-offset-4"
                    >
                      <time dateTime={`PT${Math.round(u.startMs / 1000)}S`} dir="ltr">
                        {formatClock(u.startMs)}
                      </time>
                    </button>
                    {u.edited ? <span className="text-[0.625rem] text-[var(--faint)]">{t("mtg.common.edited")}</span> : null}
                    {low ? (
                      <span className="rounded bg-[var(--color-warn-soft)] px-1 text-[0.625rem] text-[var(--color-warn)]">
                        {t("mtg.transcript.lowConfidence")}
                      </span>
                    ) : null}
                    {canWrite ? (
                      <button
                        type="button"
                        onClick={() => setEditing(editing?.id === u.id ? null : { id: u.id, text: u.text })}
                        aria-label={t("mtg.transcript.editLine")}
                        className="ms-auto grid size-6 place-items-center rounded-md text-[var(--faint)] transition hover:bg-[var(--surface)] hover:text-[var(--ink)]"
                      >
                        <Pencil size={12} />
                      </button>
                    ) : null}
                  </div>

                  {editing?.id === u.id ? (
                    <div className="mt-1.5">
                      <textarea
                        autoFocus
                        dir="auto"
                        value={editing.text}
                        onChange={(e) => setEditing({ id: u.id, text: e.target.value })}
                        onKeyDown={(e) => {
                          if (e.key === "Escape") setEditing(null);
                          if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) void save();
                        }}
                        aria-label={t("mtg.transcript.lineText")}
                        className="field min-h-[3.5rem] text-[0.875rem]"
                      />
                      <div className="mt-1.5 flex items-center gap-2">
                        <Button size="sm" onClick={() => void save()} disabled={saving || !editing.text.trim()}>
                          {saving ? t("mtg.common.saving") : t("common.save")}
                        </Button>
                        <Button size="sm" variant="ghost" onClick={() => setEditing(null)}>
                          {t("common.cancel")}
                        </Button>
                        <span className="text-[0.6875rem] text-[var(--muted)]">
                          {t("mtg.transcript.editNote")}
                        </span>
                      </div>
                    </div>
                  ) : (
                    <p
                      dir="auto"
                      className={`mt-1 break-words text-[0.875rem] leading-6 text-[var(--ink)] ${
                        low ? "underline decoration-[var(--color-warn)] decoration-dotted underline-offset-4" : ""
                      }`}
                    >
                      {withMarks(text, ranges, activeRange)}
                    </p>
                  )}
                </li>
              );
            })}
          </ol>
        </div>
      )}
    </div>
  );
}
