"use client";

import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ChevronDown, Close, FileText, Pencil, Search } from "@/components/icons";
import { Button } from "@/components/ui/Button";
import { LiveText } from "@/components/ui/LiveText";
import { canStore } from "@/lib/consent";
import { formatClock } from "@/lib/format";
import { useT } from "@/lib/i18n/client";
import type { WsParticipant, WsUtterance } from "./detail";
import { PanelEmpty } from "./PanelEmpty";
import { SpeakerAvatar } from "./SpeakerAvatar";
import { groupBlocks, textDirection } from "./transcriptBlocks";
import { LOW_CONFIDENCE, findMatches, queryKey, removeFillers } from "./transcriptText";
import { useSpeakers } from "./useSpeakers";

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
 * Read as paragraphs: consecutive lines by one speaker are one block under
 * their avatar, name and time (transcriptBlocks.ts), every block aligned the
 * same way — the meeting language's — whoever speaks. Each line stays its own
 * span, so search, citations, the line being played and editing still reach
 * it; a click on a line plays from it.
 *
 * `live` is the preview while the meeting is heard: the same blocks, read-only,
 * kept at the newest line until the reader scrolls up.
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
  language,
  live = false,
  empty,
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
  /** The meeting's language: every paragraph reads in its direction. */
  language?: "he" | "en";
  /** The live preview: read-only, following the newest line. */
  live?: boolean;
  /** What shows while there are no lines, in place of "no transcript". */
  empty?: ReactNode;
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
  // Live: whether the reader is at the newest line, where new lines keep them.
  const atEnd = useRef(true);
  const [awayFromEnd, setAwayFromEnd] = useState(false);

  useEffect(() => {
    setMarkConfidence(readFlag(CONFIDENCE_KEY));
    setHideFillers(readFlag(FILLERS_KEY));
  }, []);

  const speakerOf = useSpeakers(participants, utterances);

  // What each line shows: fillers hidden or not. Search runs over what is shown.
  const shown = useMemo(
    () => utterances.map((u) => ({ u, text: hideFillers ? removeFillers(u.text) : u.text })),
    [utterances, hideFillers],
  );
  const blocks = useMemo(
    () => groupBlocks(shown.map((x) => ({ ...x, startMs: x.u.startMs, endMs: x.u.endMs })), (x) => speakerOf(x.u).key),
    [shown, speakerOf],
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
    // A line is an inline span inside its paragraph: measured, not offset.
    const line = el.getBoundingClientRect();
    const top = line.top - box.getBoundingClientRect().top + box.scrollTop - box.clientHeight / 2 + line.height / 2;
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
    atEnd.current = false;
    scrollToLine(focus.id);
    setFlash(focus.id);
    const t = window.setTimeout(() => setFlash(null), 1600);
    return () => window.clearTimeout(t);
  }, [focus, scrollToLine]);

  // The line being spoken: the last one that has started.
  const currentId = useMemo(() => {
    if (live || (currentMs <= 0 && !playing)) return null;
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
  }, [live, currentMs, playing, utterances]);

  useEffect(() => {
    if (playing && follow && currentId && !editing) scrollToLine(currentId);
  }, [currentId, playing, follow, editing, scrollToLine]);

  // Live: a new or longer last line keeps the reader at the end, if they were there.
  const last = utterances.at(-1);
  useEffect(() => {
    const box = container.current;
    if (live && box && atEnd.current && !key) box.scrollTop = box.scrollHeight;
  }, [live, utterances.length, last?.id, last?.text, key]);

  // The reader took over the scroll: stop following until they ask.
  const userScrolled = () => {
    if (playing && Date.now() - programmatic.current > 900) setFollow(false);
  };
  const onScroll = () => {
    userScrolled();
    const box = container.current;
    if (!live || !box) return;
    const near = box.scrollHeight - box.scrollTop - box.clientHeight < 48;
    atEnd.current = near;
    setAwayFromEnd(!near);
  };
  const toEnd = () => {
    const box = container.current;
    if (!box) return;
    atEnd.current = true;
    setAwayFromEnd(false);
    box.scrollTo({ top: box.scrollHeight, behavior: "smooth" });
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

  /** A click on a line plays from it — not when the reader is selecting text. */
  function playLine(u: WsUtterance) {
    if (live) return;
    const selection = window.getSelection();
    if (selection && !selection.isCollapsed) return;
    onSeek(u.startMs);
  }

  const active = matches[activeMatch] ?? null;
  const textDir = language === "en" ? "ltr" : language === "he" ? "rtl" : undefined;
  const editable = canWrite && !live;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="px-4 pb-2">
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
            className="h-9 w-full rounded-lg border border-[var(--line)] bg-[var(--sunken)] ps-9 pe-9 text-[0.8125rem] text-[var(--ink)] outline-none transition placeholder:text-[var(--faint)] focus:ring-2 focus:ring-[var(--color-brand-300)]"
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
          {/* The live preview has no confidence to mark. */}
          {live ? null : (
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
          )}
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
        empty ?? <PanelEmpty icon={<FileText size={40} />} text={t("mtg.transcript.empty")} className="flex-1" />
      ) : (
        <div className="relative flex min-h-0 flex-1 flex-col">
          <div
            ref={container}
            onWheel={userScrolled}
            onTouchMove={userScrolled}
            onScroll={onScroll}
            role={live ? "log" : undefined}
            className={`min-h-0 flex-1 overflow-y-auto scroll-thin px-2 pb-4 ${heightClass}`}
          >
            <ol>
              {blocks.map((block) => {
                const first = block.lines[0].u;
                const speaker = speakerOf(first);
                const p = speaker.participant;
                const editingHere = editing && block.lines.some((x) => x.u.id === editing.id) ? editing : null;
                const renamable = !!p && editable;
                return (
                  <li
                    key={first.id}
                    style={{ contentVisibility: "auto", containIntrinsicSize: "auto 88px" }}
                    className="flex gap-3 rounded-lg px-2 py-2.5"
                  >
                    <SpeakerAvatar name={speaker.name} color={speaker.color} />
                    <div className="min-w-0 flex-1">
                      <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
                        {/* FR-ASR-013: rename once, everywhere this speaker appears. */}
                        <button
                          type="button"
                          onClick={() => p && renamable && onRename(p)}
                          disabled={!renamable}
                          title={renamable ? t("mtg.transcript.renameSpeaker") : undefined}
                          className="min-w-0 break-words text-start text-[0.8125rem] font-bold leading-5 enabled:hover:underline"
                          style={{ color: `color-mix(in srgb, ${speaker.color} 70%, var(--ink))` }}
                        >
                          <bdi>{speaker.name}</bdi>
                          {speaker.self ? (
                            <span className="ms-1 font-normal text-[var(--muted)]">{t("mtg.transcript.you")}</span>
                          ) : null}
                        </button>
                        {live ? (
                          <time dateTime={`PT${Math.round(first.startMs / 1000)}S`} dir="ltr" className="text-[0.6875rem] tabular-nums text-[var(--faint)]">
                            {formatClock(first.startMs)}
                          </time>
                        ) : (
                          <button
                            type="button"
                            onClick={() => onSeek(first.startMs)}
                            aria-label={t("mtg.common.playFrom", { time: formatClock(first.startMs) })}
                            className="text-[0.6875rem] tabular-nums text-[var(--muted)] transition hover:text-[var(--accent-brand)] hover:underline"
                          >
                            <time dateTime={`PT${Math.round(first.startMs / 1000)}S`} dir="ltr">
                              {formatClock(first.startMs)}
                            </time>
                          </button>
                        )}
                      </div>

                      <p dir={textDir} className="mt-0.5 break-words text-start text-[0.875rem] leading-6 text-[var(--ink)]">
                        {block.lines.map(({ u, text }) => {
                          if (!text && editing?.id !== u.id) return null;
                          const isCurrent = u.id === currentId;
                          const low = markConfidence && u.confidence !== null && u.confidence < LOW_CONFIDENCE;
                          const ranges = byUtt.get(u.id) ?? [];
                          const activeRange =
                            active && active.uttId === u.id ? ([active.start, active.end] as [number, number]) : null;
                          return (
                            <span key={u.id} className="group/line">
                              {/* Each line its own isolate, in the direction of the
                                  letters it is mostly written in: a sentence in the
                                  other language keeps its punctuation in place. */}
                              <span
                                data-utt={u.id}
                                dir={textDirection(u.text) ?? "auto"}
                                aria-current={isCurrent ? "true" : undefined}
                                title={live ? undefined : formatClock(u.startMs)}
                                onClick={() => playLine(u)}
                                className={`rounded-sm transition-colors ${live ? "" : "cursor-pointer hover:bg-[var(--sunken)]"} ${
                                  isCurrent || editing?.id === u.id ? "bg-[var(--tint-brand-strong)]" : ""
                                } ${flash === u.id ? "bg-[var(--color-warn-soft)] ring-2 ring-[var(--color-brand-400)]" : ""} ${
                                  low ? "underline decoration-[var(--color-warn)] decoration-dotted underline-offset-4" : ""
                                }`}
                              >
                                {live && !ranges.length ? <LiveText text={text} /> : withMarks(text, ranges, activeRange)}
                              </span>
                              {u.edited ? (
                                <span className="ms-1 text-[0.625rem] text-[var(--faint)]">{t("mtg.common.edited")}</span>
                              ) : null}
                              {low ? (
                                <span className="sr-only">{t("mtg.transcript.lowConfidence")}</span>
                              ) : null}
                              {editable ? (
                                <button
                                  type="button"
                                  onClick={() => setEditing(editing?.id === u.id ? null : { id: u.id, text: u.text })}
                                  aria-label={`${t("mtg.transcript.editLine")} ${formatClock(u.startMs)}`}
                                  className="ms-0.5 inline-grid size-5 place-items-center rounded align-middle text-[var(--faint)] opacity-0 transition hover:bg-[var(--sunken)] hover:text-[var(--ink)] focus-visible:opacity-100 group-hover/line:opacity-100"
                                >
                                  <Pencil size={11} />
                                </button>
                              ) : null}{" "}
                            </span>
                          );
                        })}
                      </p>

                      {editingHere ? (
                        <div className="mt-2">
                          <textarea
                            autoFocus
                            dir="auto"
                            value={editingHere.text}
                            onChange={(e) => setEditing({ id: editingHere.id, text: e.target.value })}
                            onKeyDown={(e) => {
                              if (e.key === "Escape") setEditing(null);
                              if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) void save();
                            }}
                            aria-label={t("mtg.transcript.lineText")}
                            className="field min-h-[3.5rem] text-[0.875rem]"
                          />
                          <div className="mt-1.5 flex flex-wrap items-center gap-2">
                            <Button size="sm" onClick={() => void save()} disabled={saving || !editingHere.text.trim()}>
                              {saving ? t("mtg.common.saving") : t("common.save")}
                            </Button>
                            <Button size="sm" variant="ghost" onClick={() => setEditing(null)}>
                              {t("common.cancel")}
                            </Button>
                            <span className="text-[0.6875rem] text-[var(--muted)]">{t("mtg.transcript.editNote")}</span>
                          </div>
                        </div>
                      ) : null}
                    </div>
                  </li>
                );
              })}
            </ol>
          </div>
          {live && awayFromEnd ? (
            <button
              type="button"
              onClick={toEnd}
              className="absolute inset-x-0 bottom-3 mx-auto inline-flex w-fit items-center gap-1 rounded-full border border-[var(--line)] bg-[var(--surface)] px-3 py-1 text-[0.75rem] font-medium text-[var(--accent-brand-strong)] shadow-[var(--shadow-pop)]"
            >
              <ChevronDown size={13} />
              {t("mtg.transcript.toLatest")}
            </button>
          ) : null}
        </div>
      )}
    </div>
  );
}
