"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { ChevronDown, ChevronLeft, ChevronRight, Close, Expand, MessageSquare, Pause, Play, Shield, Sparkles, Sync } from "@/components/icons";
import { Button } from "@/components/ui/Button";
import { Spinner } from "@/components/ui/Spinner";
import { SPEAKER_COLOURS } from "@/components/meetings/detail";
import { BrandMark, brand } from "@/lib/brand";
import { formatClock } from "@/lib/format";
import { useT, type Translator } from "@/lib/i18n/client";
import type { TKey } from "@/lib/i18n/translate";
import { ApiError, api, useStore } from "@/lib/store";
import type { LiveLine, LiveState } from "@/lib/useLiveTranscript";
import styles from "./LiveAssistant.module.css";

/**
 * The live assistant panel. FR-RTA-001–010, FR-RTA-022, §12.
 *
 * Beside a meeting in progress — a browser recording or a bot meeting on
 * /live/[id]: the provisional live transcript, and suggestions offered
 * unprompted when the classifier fires, or on demand. Each shows why it
 * appeared (FR-RTA-005), is at most two sentences (FR-RTA-006), names a
 * knowledge-base source when it used one (FR-RTA-022), and can be rated
 * (FR-RTA-009). The panel can be muted or closed mid-meeting without touching
 * the recording (FR-RTA-008); suggestions are private (FR-RTA-010).
 *
 * The same panel runs as a small floating window over the meeting
 * (`floating`): rendered by /live/[id] into a Picture-in-Picture window, or as
 * the whole of the /live/[id]/float popup. There it fills the window and asks
 * the two questions a user has mid-meeting — what do I answer, what do I ask.
 *
 * What to answer, what to ask and the summary so far are one place, not
 * three: three tabs over a single result, each showing the latest of its kind
 * (earlier ones a step back). In the small window the transcript is a strip of
 * its last lines under the result, taller on request.
 *
 * Transport (§12.1): server → client over SSE (GET …/assistant/stream),
 * client → server as POSTs (…/assistant/events). Every rate limit is the
 * server's; this component only reports the transcript and the owner's
 * speaking time and renders what comes back.
 */

export interface LiveTranscriptLine extends LiveLine {
  endMs?: number;
  speaker?: string | null;
}

interface Suggestion {
  id: string;
  trigger: string;
  text: string;
  rationale: string;
  source_document: string | null;
  feedback?: 1 | -1;
  /** Which tab shows it: what was asked for, or "answer" for one offered unprompted. */
  intent?: Intent;
}

type Intent = "answer" | "ask";
type Tab = Intent | "recap";

/** GET /sessions/:id/assistant and the SSE `ready` event. */
export interface AssistantInfo {
  session_id: string;
  title: string;
  status: string;
  source: string;
  live: boolean;
  /** 'capturing', but the bot has left and the recording is being saved. */
  saving_recording?: boolean;
  assistant_enabled: boolean;
  can_write: boolean;
  entitled: { assistant: boolean; live_interim: boolean; kb: boolean };
  cadence: number;
  muted: boolean;
  profile_version: string;
  profile: {
    meeting_type: string;
    custom_meeting_type: string;
    style: string;
    has_objective: boolean;
    drafts_excluded: boolean;
  };
  private: boolean;
}

type Blocked = null | "plan" | "forbidden" | "not_found" | "ended";

/** Classifier triggers with words of their own (cap.liveAssistant.triggers.*). */
const TRIGGERS = new Set([
  "objection",
  "direct_question",
  "buying_signal",
  "pain_point",
  "stall",
  "competitor_named",
  "pricing_raised",
  "manual",
]);

/** How often new transcript is reported; the server's gates decide the rest. */
const WINDOW_POST_MS = 6_000;

function toSegments(lines: LiveTranscriptLine[], windowMs = 120_000) {
  const last = lines.at(-1);
  if (!last) return [];
  const end = last.endMs ?? last.startMs;
  return lines
    .filter((l) => (l.endMs ?? l.startMs) >= end - windowMs)
    .slice(-400)
    .map((l) => ({ start_ms: l.startMs, end_ms: l.endMs ?? l.startMs, text: l.text, speaker: l.speaker ?? null }));
}

function errorText(err: unknown, t: Translator): string {
  if (!(err instanceof ApiError)) return t("cap.liveAssistant.errors.offline");
  if (err.code === "plan_required") return t("cap.liveAssistant.errors.plan");
  if (err.meta.code === "assistant_disabled") return t("cap.liveAssistant.errors.disabled");
  if (err.meta.code === "session_not_live") return t("cap.liveAssistant.errors.ended");
  if (err.code === "rate_limited") return t("cap.common.tooManyRequests");
  if (err.code === "not_configured") return t("cap.common.llmNotConfigured");
  return t("cap.liveAssistant.errors.generic");
}

/**
 * §12.4 "user speaking": continuous voice activity on the owner's own
 * microphone, in ms. Measured locally from the mic stream; nothing but the
 * number leaves the browser.
 */
function useSpeakingMs(stream: MediaStream | null | undefined) {
  const ms = useRef(0);
  useEffect(() => {
    if (!stream || typeof window === "undefined" || typeof window.AudioContext === "undefined") return;
    const ctx = new window.AudioContext();
    const source = ctx.createMediaStreamSource(stream);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 1024;
    source.connect(analyser);
    const buf = new Float32Array(analyser.fftSize);
    let since = 0;
    let lastVoice = 0;
    const timer = window.setInterval(() => {
      analyser.getFloatTimeDomainData(buf);
      let sum = 0;
      for (const v of buf) sum += v * v;
      const rms = Math.sqrt(sum / buf.length);
      const now = Date.now();
      if (rms > 0.02) {
        if (!since) since = now;
        lastVoice = now;
      } else if (since && now - lastVoice > 700) {
        since = 0;
      }
      ms.current = since ? now - since : 0;
    }, 200);
    return () => {
      window.clearInterval(timer);
      source.disconnect();
      void ctx.close().catch(() => {});
    };
  }, [stream]);
  return ms;
}

function useAssistantChannel(
  sessionId: string,
  onSuggestion: (s: Suggestion) => void,
  onRecap: (points: string[]) => void,
) {
  const [info, setInfo] = useState<AssistantInfo | null>(null);
  const [phase, setPhase] = useState<"connecting" | "open" | "reconnecting">("connecting");
  const [blocked, setBlocked] = useState<Blocked>(null);
  const [attempt, setAttempt] = useState(0);
  const handlers = useRef({ onSuggestion, onRecap });
  handlers.current = { onSuggestion, onRecap };

  useEffect(() => {
    if (blocked) return;
    let cancelled = false;
    let retry: number | undefined;
    const path = `/sessions/${encodeURIComponent(sessionId)}/assistant`;
    const es = new EventSource(`/api/v1${path}/stream`);
    setPhase(attempt === 0 ? "connecting" : "reconnecting");

    const parse = (e: Event): Record<string, unknown> | null => {
      try {
        return JSON.parse((e as MessageEvent<string>).data) as Record<string, unknown>;
      } catch {
        return null;
      }
    };

    es.addEventListener("ready", (e) => {
      const d = parse(e);
      if (!d) return;
      setInfo(d as unknown as AssistantInfo);
      setPhase("open");
    });
    es.addEventListener("suggestion", (e) => {
      const d = parse(e);
      if (d && typeof d.id === "string") handlers.current.onSuggestion(d as unknown as Suggestion);
    });
    es.addEventListener("interim_summary", (e) => {
      const d = parse(e);
      if (d && Array.isArray(d.points)) handlers.current.onRecap(d.points as string[]);
    });
    es.addEventListener("state", (e) => {
      const d = parse(e);
      if (d) setInfo((i) => (i ? { ...i, ...(d as Partial<AssistantInfo>) } : i));
    });
    es.addEventListener("error", (e) => {
      // A server-sent `error` event carries data; a connection error does not.
      if (e instanceof MessageEvent && e.data) {
        const d = parse(e);
        if (d?.code === "session_ended") setBlocked("ended");
        else if (d?.code === "forbidden") setBlocked("forbidden");
        return;
      }
      if (es.readyState !== EventSource.CLOSED) {
        setPhase("reconnecting"); // EventSource retries on its own
        return;
      }
      // Refused at open — a problem response EventSource cannot read — or the
      // connection dropped for good. Ask the plain endpoint why.
      es.close();
      void api<AssistantInfo>(path)
        .then((d) => {
          if (cancelled) return;
          setInfo(d);
          if (!d.can_write) setBlocked("forbidden");
          else if (!d.entitled.assistant) setBlocked("plan");
          else if (!d.live) setBlocked("ended");
          else retry = window.setTimeout(() => setAttempt((n) => n + 1), 5_000);
        })
        .catch((err: unknown) => {
          if (cancelled) return;
          if (err instanceof ApiError && err.status === 404) setBlocked("not_found");
          else if (err instanceof ApiError && err.code === "plan_required") setBlocked("plan");
          else retry = window.setTimeout(() => setAttempt((n) => n + 1), 5_000);
        });
    });

    return () => {
      cancelled = true;
      window.clearTimeout(retry);
      es.close();
    };
  }, [sessionId, attempt, blocked]);

  return { info, setInfo, phase, blocked };
}

export function LiveAssistant({
  sessionId,
  lines,
  liveState,
  onClose,
  micStream,
  showTranscript = true,
  floating = false,
  onPopOut,
}: {
  sessionId: string;
  lines: LiveTranscriptLine[];
  liveState: LiveState;
  onClose: () => void;
  /** The owner's own microphone, for §12.4's speaking suppression (browser recordings). */
  micStream?: MediaStream | null;
  /** False when the page renders the transcript itself. */
  showTranscript?: boolean;
  /** Fills a small floating window instead of sitting on the page as a card. */
  floating?: boolean;
  /** Offered in the header when the panel can be moved into a floating window. */
  onPopOut?: () => void;
}) {
  const t = useT();
  const [suggestions, setSuggestions] = useState<Suggestion[]>([]);
  const [recap, setRecap] = useState<string[] | null>(null);
  const [tab, setTab] = useState<Tab>("answer");
  const tabRef = useRef<Tab>("answer");
  tabRef.current = tab;
  /** Which tab is waiting on the server; one request at a time. */
  const [busy, setBusy] = useState<Tab | null>(null);
  /** Per tab, how far back from the newest suggestion the user has stepped. */
  const [back, setBack] = useState<Record<Intent, number>>({ answer: 0, ask: 0 });
  /** Something arrived for a tab the user is not looking at. */
  const [unseen, setUnseen] = useState<Partial<Record<Tab, boolean>>>({});
  const [enabling, setEnabling] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ tab: Tab; text: string } | null>(null);
  const [transcriptOpen, setTranscriptOpen] = useState(false);
  const [transcriptTall, setTranscriptTall] = useState(false);
  const transcriptVisible = showTranscript && (!floating || transcriptOpen);

  // A suggestion can arrive twice: on the stream and as the answer to the
  // request that made it. Known ids are kept here, synchronously.
  const known = useRef(new Set<string>());
  const addSuggestion = useCallback((s: Suggestion, intent: Intent = "answer", asked = false) => {
    if (known.current.has(s.id)) {
      // The stream was first; the request says which tab it belongs to.
      if (asked) {
        setSuggestions((prev) => prev.map((p) => (p.id === s.id ? { ...p, intent } : p)));
        setBack((b) => ({ ...b, [intent]: 0 }));
      }
      return;
    }
    known.current.add(s.id);
    setSuggestions((prev) => [{ ...s, intent }, ...prev].slice(0, 24));
    // What was asked for is shown; one offered unprompted keeps a reader who
    // stepped back on the suggestion they are reading.
    setBack((b) => ({ ...b, [intent]: asked || b[intent] === 0 ? 0 : b[intent] + 1 }));
    if (!asked && tabRef.current !== intent) setUnseen((u) => ({ ...u, [intent]: true }));
  }, []);
  const onRecap = useCallback((points: string[]) => {
    setRecap(points);
    if (tabRef.current !== "recap") setUnseen((u) => ({ ...u, recap: true }));
  }, []);
  const { info, setInfo, phase, blocked } = useAssistantChannel(sessionId, addSuggestion, onRecap);

  const speakingMs = useSpeakingMs(micStream);
  const linesRef = useRef(lines);
  linesRef.current = lines;
  const mutedRef = useRef(false);
  mutedRef.current = info?.muted ?? false;
  const postedEnd = useRef(-1);
  const inFlight = useRef(false);

  const active = !!info && info.assistant_enabled && info.can_write && info.entitled.assistant && !blocked;

  const send = useCallback(
    <T,>(json: Record<string, unknown>) =>
      api<T>(`/sessions/${encodeURIComponent(sessionId)}/assistant/events`, { method: "POST", json }),
    [sessionId],
  );

  // Report new transcript. Unprompted suggestions are the server's decision:
  // classifier, cadence, 45 s cooldown, dedupe, speaking. FR-RTA-002, §12.4
  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(() => {
      const current = linesRef.current;
      const last = current.at(-1);
      if (!last || inFlight.current || mutedRef.current) return;
      const endMs = last.endMs ?? last.startMs;
      if (endMs <= postedEnd.current) return;
      inFlight.current = true;
      postedEnd.current = endMs;
      send<{ fired: boolean; suggestion?: Suggestion }>({
        t: "window",
        segments: toSegments(current),
        speaking_ms: speakingMs.current,
      })
        .then((res) => {
          if (res.fired && res.suggestion) addSuggestion(res.suggestion);
        })
        .catch((err: unknown) => {
          if (err instanceof ApiError && err.meta.code === "assistant_disabled") {
            setInfo((i) => (i ? { ...i, assistant_enabled: false } : i));
          }
        })
        .finally(() => {
          inFlight.current = false;
        });
    }, WINDOW_POST_MS);
    return () => window.clearInterval(timer);
  }, [active, send, addSuggestion, setInfo, speakingMs]);

  /** On demand: something to say back ("answer"), or a question to put ("ask"). */
  async function helpNow(intent: Intent) {
    if (!lines.length) return;
    setBusy(intent);
    setNotice(null);
    try {
      const res = await send<{ fired: boolean; suggestion?: Suggestion; reason?: string }>({
        t: "help_now",
        intent,
        segments: toSegments(lines),
      });
      if (res.fired && res.suggestion) addSuggestion(res.suggestion, intent, true);
      else
        setNotice({
          tab: intent,
          text: res.reason === "over_budget" ? t("cap.liveAssistant.errors.overBudget") : t("cap.liveAssistant.errors.noSuggestion"),
        });
    } catch (err) {
      setNotice({ tab: intent, text: errorText(err, t) });
    } finally {
      setBusy(null);
    }
  }

  async function summariseSoFar() {
    if (!lines.length) return;
    setBusy("recap");
    setNotice(null);
    try {
      const res = await send<{ points: string[] }>({
        t: "summarise_now",
        segments: toSegments(lines, Number.POSITIVE_INFINITY),
      });
      if (res.points.length) setRecap(res.points);
      else setNotice({ tab: "recap", text: t("cap.liveAssistant.errors.notEnough") });
    } catch (err) {
      setNotice({ tab: "recap", text: errorText(err, t) });
    } finally {
      setBusy(null);
    }
  }

  /**
   * A tab both shows and asks. Something new already waiting there is shown
   * as it is; otherwise the tab asks for a fresh one, into the same place.
   */
  function choose(next: Tab) {
    setTab(next);
    if (unseen[next]) {
      setUnseen((u) => ({ ...u, [next]: false }));
      return;
    }
    if (next === "recap") void summariseSoFar();
    else void helpNow(next);
  }

  async function toggleMute() {
    const on = !(info?.muted ?? false);
    setInfo((i) => (i ? { ...i, muted: on } : i));
    await send({ t: "mute_suggestions", on }).catch(() => {
      setInfo((i) => (i ? { ...i, muted: !on } : i));
    });
  }

  async function enable() {
    setEnabling(true);
    setNotice(null);
    try {
      const res = await api<{ assistant_enabled: boolean }>(`/sessions/${encodeURIComponent(sessionId)}/assistant`, {
        method: "PATCH",
        json: { enabled: true },
      });
      setInfo((i) => (i ? { ...i, assistant_enabled: res.assistant_enabled } : i));
    } catch (err) {
      setNotice({ tab, text: errorText(err, t) });
    } finally {
      setEnabling(false);
    }
  }

  function rate(id: string, feedback: 1 | -1) {
    setSuggestions((s) => s.map((x) => (x.id === id ? { ...x, feedback } : x)));
    void send({ t: "feedback", id, v: feedback }).catch(() => {});
  }

  const muted = info?.muted ?? false;
  const connectionLabel =
    blocked || !info
      ? null
      : phase === "open"
        ? t("cap.liveAssistant.connection.open")
        : phase === "reconnecting"
          ? t("cap.liveAssistant.connection.reconnecting")
          : t("cap.liveAssistant.connection.connecting");

  return (
    <aside
      aria-label={t("cap.common.assistantTitle")}
      className={
        floating
          ? `${styles.floating} flex h-dvh flex-col overflow-hidden bg-[var(--surface)] text-start`
          : "surface flex max-h-[38rem] flex-col overflow-hidden text-start"
      }
    >
      {/* Small window, so the header carries the name, whether the stream is
          live, and the three things you can do to the panel — nothing else. */}
      <header className="flex flex-wrap items-center gap-2 border-b border-[var(--line)] px-3 py-2.5">
        <div className={`flex min-w-0 flex-1 items-center gap-2 ${floating ? "basis-32" : ""}`}>
          {floating ? (
            <BrandMark size={28} />
          ) : (
            <span
              aria-hidden
              className="grid size-7 shrink-0 place-items-center rounded-lg bg-[var(--tint-brand)] text-[var(--accent-brand)]"
            >
              <Sparkles size={14} />
            </span>
          )}
          <div className="min-w-0 flex-1">
            <h2 className="truncate text-[0.8125rem] font-bold leading-4 text-[var(--ink)]">
              {floating ? brand.name : t("cap.common.assistantTitle")}
            </h2>
            {connectionLabel ? (
              <p role="status" className="mt-0.5 flex items-center gap-1 text-[0.6875rem] leading-4 text-[var(--muted)]">
                <span
                  aria-hidden
                  className={`size-1.5 shrink-0 rounded-full ${
                    phase === "open" ? "bg-[var(--color-ok)]" : "animate-pulse bg-[var(--color-warn)]"
                  }`}
                />
                <span className="truncate">{connectionLabel}</span>
              </p>
            ) : null}
          </div>
        </div>
        <div className="ms-auto flex shrink-0 items-center gap-2">
          {floating && showTranscript ? (
            <button
              type="button"
              role="switch"
              aria-checked={transcriptOpen}
              onClick={() => setTranscriptOpen((value) => !value)}
              className="flex shrink-0 items-center gap-1.5 rounded-md px-1 py-2 text-[0.6875rem] text-[var(--ink-2)]"
            >
              {t("cap.common.liveTranscript")}
              <span aria-hidden className={`relative h-4 w-7 rounded-full ${transcriptOpen ? "bg-[var(--accent-brand)]" : "bg-[var(--line-strong)]"}`}>
                <span className={`absolute top-0.5 size-3 rounded-full bg-white transition-[inset-inline-start] ${transcriptOpen ? "start-3.5" : "start-0.5"}`} />
              </span>
            </button>
          ) : null}
          {active ? (
            <button
              type="button"
              onClick={() => void toggleMute()}
              aria-pressed={muted}
              aria-label={t(muted ? "cap.liveAssistant.unmute" : "cap.liveAssistant.mute")}
              className={`${floating ? "grid size-8 place-items-center rounded-md" : "rounded-full px-2.5 py-0.5"} shrink-0 border text-[0.6875rem] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--color-brand-500)] ${
                muted
                  ? "border-[var(--color-warn)] bg-[var(--color-warn-soft)] text-[var(--ink)]"
                  : "border-[var(--line-strong)] text-[var(--ink-2)] hover:border-[var(--color-brand-300)]"
              }`}
              title={t(muted ? "cap.liveAssistant.unmute" : "cap.liveAssistant.muteTitle")}
            >
              {floating ? muted ? <Play size={14} /> : <Pause size={14} /> : muted ? t("cap.liveAssistant.unmute") : t("cap.liveAssistant.mute")}
            </button>
          ) : null}
          {onPopOut ? (
            <button
              type="button"
              onClick={onPopOut}
              aria-label={t("cap.liveAssistant.popOutTitle")}
              title={t("cap.liveAssistant.popOutTitle")}
              className="grid size-7 place-items-center rounded-lg text-[var(--muted)] hover:bg-[var(--sunken)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--color-brand-500)]"
            >
              <Expand size={13} />
            </button>
          ) : null}
          <button
            type="button"
            onClick={onClose}
            aria-label={t("cap.liveAssistant.closeAria")}
            title={t("cap.liveAssistant.closeAria")}
            className="grid size-7 shrink-0 place-items-center rounded-lg text-[var(--muted)] hover:bg-[var(--sunken)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--color-brand-500)]"
          >
            <Close size={13} />
          </button>
        </div>
      </header>

      {/* FR-RTA-010: said where the suggestions are, not only in settings. It
          is reassurance, not news: quiet, and never the loudest thing here. */}
      <p className="flex items-start gap-1.5 border-b border-[var(--line)] bg-[var(--sunken)] px-3 py-1.5 text-[0.625rem] leading-4 text-[var(--muted)]">
        <Shield size={11} className="mt-0.5 shrink-0" />
        {t("cap.liveAssistant.privacy")}
      </p>

      {floating ? (
        <div className="flex min-h-0 flex-1 flex-col">
          {renderOutput()}
          {transcriptVisible ? (
            <LiveTranscriptPanel
              lines={lines}
              liveState={liveState}
              compact
              tall={transcriptTall}
              onToggleTall={() => setTranscriptTall((v) => !v)}
              className={`shrink-0 border-t border-[var(--line)] ${transcriptTall ? "h-[13rem] max-h-[55%]" : "h-[6.5rem]"}`}
            />
          ) : null}
        </div>
      ) : (
        <div className={`grid min-h-0 flex-1 ${transcriptVisible ? "sm:grid-cols-2" : ""}`}>
          {transcriptVisible ? (
            <LiveTranscriptPanel lines={lines} liveState={liveState} className="border-b border-[var(--line)] sm:border-b-0 sm:border-e" />
          ) : null}
          {renderOutput()}
        </div>
      )}
    </aside>
  );

  function renderOutput() {
    return (
      <section aria-label={t("cap.liveAssistant.suggestionsAria")} className="min-h-0 min-w-0 flex-1 overflow-y-auto break-words scroll-thin p-3">
        {blocked ? (
          <BlockedView blocked={blocked} sessionId={sessionId} />
        ) : !info ? (
          <p role="status" className="flex items-center gap-2 text-[0.75rem] text-[var(--muted)]">
            <Spinner size={12} /> {t("cap.liveAssistant.connectingAssistant")}
          </p>
        ) : !info.assistant_enabled ? (
          <div className="space-y-2">
            <p className="text-[0.8125rem] leading-5 text-[var(--ink-2)]">{t("cap.liveAssistant.offForMeeting")}</p>
            {notice ? <p role="alert" className="text-[0.75rem] text-[var(--muted)]">{notice.text}</p> : null}
            <Button size="sm" onClick={() => void enable()} disabled={enabling}>
              {enabling ? t("cap.liveAssistant.enabling") : t("cap.liveAssistant.enable")}
            </Button>
          </div>
        ) : (
          <>
            {/* Three tabs over one result: what to answer, what to ask, the
                summary so far. Choosing one shows its result in the same place. */}
            <div role="group" aria-label={t("cap.liveAssistant.outputAria")} className="grid grid-cols-3 gap-1 rounded-xl bg-[var(--sunken)] p-1">
              {([
                ["answer", <Sparkles key="i" size={13} />, floating ? "cap.liveAssistant.compactAnswer" : "cap.liveAssistant.whatToAnswer"],
                ["ask", <MessageSquare key="i" size={13} />, floating ? "cap.liveAssistant.compactAsk" : "cap.liveAssistant.whatToAsk"],
                ["recap", <Sync key="i" size={13} />, floating ? "cap.liveAssistant.compactRecap" : "cap.liveAssistant.recapCta"],
              ] as const).map(([key, icon, label]) => {
                const selected = tab === key;
                const recapLocked = key === "recap" && !info.entitled.live_interim;
                return (
                  <button
                    key={key}
                    type="button"
                    aria-pressed={selected}
                    onClick={() => choose(key)}
                    disabled={busy !== null || recapLocked || (lines.length === 0 && !unseen[key])}
                    title={recapLocked ? t("cap.liveAssistant.recapNotInPlan") : undefined}
                    className={`relative flex min-h-9 items-center justify-center gap-1.5 rounded-lg px-2 py-1.5 text-[0.75rem] font-bold leading-4 transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--color-brand-500)] disabled:cursor-not-allowed ${
                      selected
                        ? "bg-[var(--surface)] text-[var(--accent-brand-strong)] shadow-[var(--shadow-lift)] ring-1 ring-[var(--line)] disabled:opacity-100"
                        : "text-[var(--muted)] hover:text-[var(--ink)] disabled:opacity-50"
                    }`}
                  >
                    {busy === key ? <Spinner size={12} /> : <span aria-hidden className="shrink-0">{icon}</span>}
                    <span className="min-w-0 truncate">{t(label)}</span>
                    {unseen[key] && !selected ? (
                      <span className="absolute end-1 top-1 size-2 rounded-full bg-[var(--color-warn)]">
                        <span className="sr-only">{t("cap.liveAssistant.newResult")}</span>
                      </span>
                    ) : null}
                  </button>
                );
              })}
            </div>

            <div
              aria-live="polite"
              aria-busy={busy === tab}
              className="mt-2 flex min-h-[8.5rem] flex-col rounded-xl border border-[var(--color-brand-300)] bg-[var(--tint-brand)] p-3"
            >
              {renderResult()}
            </div>

            {/* Something the user can act on, kept to one line under the result. */}
            {info.profile.drafts_excluded ? (
              <p className="mt-2 rounded-lg bg-[var(--color-warn-soft)] px-2.5 py-1 text-[0.6875rem] leading-4 text-[var(--ink-2)]">
                {t("cap.liveAssistant.draftExcluded")}{" "}
                <Link href="/assistant" className="underline">
                  {t("cap.liveAssistant.toConfirm")}
                </Link>
              </p>
            ) : null}

            {/* How often it may speak up, at the foot: true all meeting, and
                not what anyone is looking for while one is running. */}
            <p className="mt-2 text-[0.625rem] leading-4 text-[var(--muted)]">
              {info.cadence === 0
                ? t("cap.liveAssistant.cadenceManual")
                : t("cap.liveAssistant.cadence", { n: info.cadence })}
              {!info.entitled.live_interim ? t("cap.liveAssistant.recapNotIncluded") : ""}
            </p>
          </>
        )}
      </section>
    );
  }

  function renderResult() {
    if (busy === tab) {
      return (
        <p role="status" className="m-auto flex items-center gap-2 text-[0.8125rem] text-[var(--muted)]">
          <Spinner size={14} /> {tab === "recap" ? t("cap.liveAssistant.summarising") : t("cap.liveAssistant.thinking")}
        </p>
      );
    }
    const said = notice && notice.tab === tab ? (
      <button type="button" onClick={() => setNotice(null)} className="mb-2 block text-start text-[0.75rem] text-[var(--muted)]">
        {notice.text}
      </button>
    ) : null;

    if (tab === "recap") {
      return (
        <>
          {said}
          {recap ? (
            <ul className="list-disc space-y-1 ps-4 text-[0.8125rem] leading-6 text-[var(--ink)]" dir="auto">
              {recap.map((p, i) => (
                <li key={i}>{p}</li>
              ))}
            </ul>
          ) : !said ? (
            <Empty text={t("cap.liveAssistant.emptyRecap")} />
          ) : null}
        </>
      );
    }

    const list = suggestions.filter((s) => (s.intent ?? "answer") === tab);
    const index = Math.min(back[tab], Math.max(0, list.length - 1));
    const s = list[index];
    if (!s) {
      return said ?? (
        <Empty
          text={tab === "ask" ? t("cap.liveAssistant.emptyAsk") : muted ? t("cap.liveAssistant.emptyMuted") : t("cap.liveAssistant.empty")}
        />
      );
    }
    return (
      <>
        {said}
        <p className="animate-fade-up text-[0.9375rem] font-medium leading-6 text-[var(--ink)]" dir="auto" key={s.id}>
          {s.text}
        </p>
        {s.source_document ? (
          <p className="mt-1.5 text-[0.6875rem] text-[var(--muted)]">
            {t.rich("cap.common.source", { name: <bdi>{s.source_document}</bdi> })}
          </p>
        ) : null}
        {open === s.id && s.rationale ? (
          <p className="mt-2 rounded-lg bg-[var(--surface)]/70 p-2 text-[0.75rem] leading-5 text-[var(--ink-2)]" dir="auto">
            {s.rationale}
          </p>
        ) : null}

        <div className="mt-auto flex flex-wrap items-center gap-1.5 pt-2.5 text-[0.6875rem]">
          <span className="rounded-full border border-[var(--line)] bg-[var(--surface)] px-2 py-0.5 font-bold text-[var(--accent-brand-strong)]">
            {t(`cap.liveAssistant.triggers.${TRIGGERS.has(s.trigger) ? s.trigger : "manual"}` as TKey)}
          </span>
          {s.rationale ? (
            <button
              type="button"
              onClick={() => setOpen(open === s.id ? null : s.id)}
              aria-expanded={open === s.id}
              className="rounded-md px-1.5 py-0.5 text-[var(--muted)] hover:text-[var(--ink)]"
            >
              {t("cap.liveAssistant.whyNow")}
            </button>
          ) : null}
          <span className="ms-auto flex items-center gap-1">
            <button
              type="button"
              onClick={() => rate(s.id, 1)}
              aria-pressed={s.feedback === 1}
              className={`rounded-md border px-1.5 py-0.5 ${
                s.feedback === 1
                  ? "border-[var(--color-ok)] bg-[var(--color-ok-soft)] font-bold text-[var(--ink)]"
                  : "border-transparent text-[var(--muted)] hover:border-[var(--line-strong)] hover:text-[var(--ink)]"
              }`}
            >
              {t("cap.liveAssistant.helpful")}
            </button>
            <button
              type="button"
              onClick={() => rate(s.id, -1)}
              aria-pressed={s.feedback === -1}
              className={`rounded-md border px-1.5 py-0.5 ${
                s.feedback === -1
                  ? "border-[var(--line-strong)] bg-[var(--sunken)] font-bold text-[var(--ink)]"
                  : "border-transparent text-[var(--muted)] hover:border-[var(--line-strong)] hover:text-[var(--ink)]"
              }`}
            >
              {t("cap.liveAssistant.notHelpful")}
            </button>
          </span>
        </div>

        {/* Earlier ones of this kind, a step back: the newest is what is shown. */}
        {list.length > 1 ? (
          <div className="mt-1.5 flex items-center justify-center gap-1 text-[0.6875rem] text-[var(--muted)]">
            <button
              type="button"
              onClick={() => setBack((b) => ({ ...b, [tab]: Math.min(list.length - 1, index + 1) }))}
              disabled={index >= list.length - 1}
              aria-label={t("cap.liveAssistant.previousResult")}
              className="grid size-6 place-items-center rounded-md hover:bg-[var(--surface)] disabled:opacity-40"
            >
              <ChevronLeft size={13} className="rtl:rotate-180" />
            </button>
            <span dir="ltr">{t("cap.liveAssistant.resultPosition", { n: list.length - index, total: list.length })}</span>
            <button
              type="button"
              onClick={() => setBack((b) => ({ ...b, [tab]: Math.max(0, index - 1) }))}
              disabled={index === 0}
              aria-label={t("cap.liveAssistant.nextResult")}
              className="grid size-6 place-items-center rounded-md hover:bg-[var(--surface)] disabled:opacity-40"
            >
              <ChevronRight size={13} className="rtl:rotate-180" />
            </button>
          </div>
        ) : null}
      </>
    );
  }
}

function Empty({ text }: { text: string }) {
  return (
    <div className="m-auto flex flex-col items-center gap-2 px-2 text-center">
      <span aria-hidden className="grid size-8 place-items-center rounded-full bg-[var(--surface)] text-[var(--faint)]">
        <Sparkles size={15} />
      </span>
      <p className="text-[0.75rem] leading-5 text-[var(--muted)]">{text}</p>
    </div>
  );
}

function BlockedView({ blocked, sessionId }: { blocked: Exclude<Blocked, null>; sessionId: string }) {
  const t = useT();
  const text = {
    plan: t("cap.liveAssistant.blocked.plan"),
    forbidden: t("cap.common.ownersOnly"),
    not_found: t("cap.common.notFound"),
    ended: t("cap.liveAssistant.blocked.ended"),
  }[blocked];
  return (
    <div className="space-y-2 text-[0.8125rem] leading-5 text-[var(--ink-2)]">
      <p>{text}</p>
      {blocked === "plan" ? (
        <Link href="/pricing" className="text-[var(--accent-brand)] underline">
          {t("cap.common.comparePlans")}
        </Link>
      ) : blocked === "ended" ? (
        <Link href={`/meetings/${sessionId}`} className="text-[var(--accent-brand)] underline">
          {t("cap.common.toMeeting")}
        </Link>
      ) : null}
    </div>
  );
}

/**
 * The live transcript, labelled provisional (ADR-03): it is a preview, and the
 * transcript the meeting keeps is made from the full recording afterwards.
 * `compact` is the strip under the small window's result: a one-line heading
 * and the last lines, like captions, made taller on request.
 */
/** A display name for comparison: case, spacing and a platform's "(Guest)" suffix aside. */
function nameKey(name: string | null | undefined): string {
  return (name ?? "").normalize("NFKC").replace(/\s*\([^)]*\)\s*$/, "").replace(/\s+/g, " ").trim().toLocaleLowerCase();
}

export function LiveTranscriptPanel({
  lines,
  liveState,
  className = "",
  compact = false,
  tall = false,
  onToggleTall,
}: {
  lines: LiveTranscriptLine[];
  liveState: LiveState;
  className?: string;
  compact?: boolean;
  tall?: boolean;
  onToggleTall?: () => void;
}) {
  const t = useT();
  const { user } = useStore();
  const end = useRef<HTMLLIElement>(null);
  useEffect(() => {
    end.current?.scrollIntoView({ block: "nearest" });
  }, [lines.length, lines.at(-1)?.id, lines.at(-1)?.text, tall]);

  const text = compact ? "text-[0.75rem] leading-5" : "text-[0.8125rem] leading-6";
  // The owner's own lines read "You". A voice nobody could be matched to keeps
  // an anonymous label ("S2"): said as "Speaker 2", never shown as a name.
  const self = nameKey(user.displayName);
  const speakerShown = (speaker: string) => {
    const anonymous = /^S(\d+)$/.exec(speaker);
    if (anonymous) return t("cap.liveAssistant.transcript.speaker", { n: anonymous[1] });
    return self && nameKey(speaker) === self ? t("cap.liveAssistant.transcript.you") : speaker;
  };
  // Each voice keeps one colour, in order of first appearance, as in the
  // transcript of record.
  const colours = new Map<string, string>();
  for (const l of lines) {
    if (l.speaker && !colours.has(l.speaker)) colours.set(l.speaker, SPEAKER_COLOURS[colours.size % SPEAKER_COLOURS.length]);
  }
  return (
    <section aria-label={t("cap.common.liveTranscript")} className={`min-h-0 min-w-0 overflow-y-auto scroll-thin break-words ${className}`}>
      {compact ? (
        <div className="sticky top-0 z-10 flex items-center gap-2 bg-[var(--surface)] px-3 pb-1 pt-1.5">
          <h3 className="text-[0.6875rem] font-bold uppercase text-[var(--muted)]" title={t("cap.liveAssistant.transcript.provisional")}>
            {t("cap.common.liveTranscript")}
          </h3>
          {onToggleTall ? (
            <button
              type="button"
              onClick={onToggleTall}
              aria-expanded={tall}
              aria-label={t(tall ? "cap.liveAssistant.transcript.shrink" : "cap.liveAssistant.transcript.expand")}
              title={t(tall ? "cap.liveAssistant.transcript.shrink" : "cap.liveAssistant.transcript.expand")}
              className="ms-auto grid size-6 place-items-center rounded-md text-[var(--muted)] hover:bg-[var(--sunken)]"
            >
              <ChevronDown size={13} className={tall ? "" : "rotate-180"} />
            </button>
          ) : null}
        </div>
      ) : (
        <div className="sticky top-0 z-10 bg-[var(--surface)] px-3 pb-2 pt-3">
          <h3 className="text-[0.6875rem] font-bold uppercase text-[var(--muted)]">
            {t("cap.common.liveTranscript")}
          </h3>
          <p className="text-[0.6875rem] leading-4 text-[var(--faint)]">{t("cap.liveAssistant.transcript.provisional")}</p>
        </div>
      )}
      {liveState === "not_in_plan" ? (
        <p className="px-3 pb-3 text-[0.75rem] text-[var(--muted)]">{t("cap.liveAssistant.transcript.notInPlan")}</p>
      ) : liveState === "unavailable" ? (
        <p className="px-3 pb-3 text-[0.75rem] text-[var(--muted)]">{t("cap.liveAssistant.transcript.unavailable")}</p>
      ) : lines.length === 0 ? (
        <p role="status" className="flex items-center gap-2 px-3 pb-3 text-[0.75rem] text-[var(--muted)]">
          <Spinner size={12} /> {t("cap.liveAssistant.transcript.listening")}
        </p>
      ) : (
        <ol role="log" aria-label={t("cap.liveAssistant.transcript.linesAria")} className={`${compact ? "space-y-0.5 pb-2" : "space-y-1.5 pb-3"} px-3`}>
          {lines.slice(-60).map((l) => (
            <li key={l.id} className={`${text} text-[var(--ink)]`} dir="auto">
              {compact ? null : (
                <span className="me-1.5 text-[0.6875rem] text-[var(--faint)]" dir="ltr">
                  {formatClock(l.startMs)}
                </span>
              )}
              {l.speaker ? (
                <span className="me-1 font-bold" style={{ color: `color-mix(in srgb, ${colours.get(l.speaker)} 75%, var(--ink))` }}>
                  {speakerShown(l.speaker)}:
                </span>
              ) : null}
              {l.text}
            </li>
          ))}
          <li ref={end} aria-hidden className="h-0" />
        </ol>
      )}
    </section>
  );
}
