"use client";

import { useEffect, useRef, useState } from "react";
import { ApiError, api } from "@/lib/store";
import { liveElapsedMs, type LiveInsights } from "./live-insights";
import type { MeetingPreview } from "./meeting-preview";
import type { LiveNotesSnapshot } from "./live-notes";

/**
 * Live partial transcript during a browser recording. FR-CAP-024, FR-RTA-001.
 *
 * A second recorder on the same stream, restarted every SLICE_MS, so each slice
 * is a file the recogniser can read on its own — a MediaRecorder's later
 * timeslices are not decodable without the first. Each slice goes to
 * POST /sessions/:id/live and comes back as text a few seconds later.
 *
 * The live text is a preview, for the person recording and for the assistant.
 * The transcript the meeting keeps is made from the full recording afterwards,
 * by the same pipeline as an upload, so nothing here needs to be perfect — a
 * dropped slice costs a line of preview, not a line of the record.
 *
 * Meeting audio goes only to the server's recogniser, a disclosed
 * sub-processor, and never to a browser vendor's speech service.
 */

const SLICE_MS = 10_000;
/** Below this a slice is silence or a stub container; not worth a request. */
const MIN_BYTES = 4_000;

export interface LiveLine {
  id: string;
  startMs: number;
  endMs?: number;
  text: string;
  /** The speaker the bot provider heard, where it knows; browser slices carry none. */
  speaker?: string | null;
}

export type LiveState = "off" | "listening" | "unavailable" | "not_in_plan";

export function useLiveTranscript({
  stream,
  sessionId,
  enabled,
  paused,
}: {
  stream: MediaStream | null;
  sessionId: string | null;
  enabled: boolean;
  paused: boolean;
}) {
  const [lines, setLines] = useState<LiveLine[]>([]);
  const [state, setState] = useState<LiveState>("off");
  const pausedRef = useRef(paused);
  pausedRef.current = paused;

  useEffect(() => {
    if (!stream || !sessionId || !enabled) return;
    let stopped = false;
    let recorder: MediaRecorder | null = null;
    let timer: number | undefined;
    const startedAt = Date.now();
    const mime = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4"].find((t) => MediaRecorder.isTypeSupported(t));
    setState("listening");

    async function send(blob: Blob, offsetMs: number) {
      try {
        const res = await api<{ segments: { start_ms: number; text: string }[] }>(
          `/sessions/${sessionId}/live?offset_ms=${offsetMs}`,
          { method: "POST", body: blob, headers: { "content-type": blob.type || "audio/webm" } },
        );
        if (stopped) return;
        const fresh = res.segments
          .filter((s) => s.text.trim())
          .map((s, i) => ({ id: `${offsetMs}-${i}`, startMs: s.start_ms, text: s.text.trim() }));
        if (fresh.length) {
          setLines((prev) => [...prev, ...fresh].sort((a, b) => a.startMs - b.startMs).slice(-200));
        }
      } catch (err) {
        if (stopped) return;
        if (err instanceof ApiError && err.code === "plan_required") {
          stopped = true;
          setState("not_in_plan");
          recorder?.state === "recording" && recorder.stop();
        } else if (err instanceof ApiError && err.code === "not_configured") {
          stopped = true;
          setState("unavailable");
          recorder?.state === "recording" && recorder.stop();
        }
        // Anything else — a rate limit, a slow network — costs this slice only.
      }
    }

    function cycle() {
      if (stopped) return;
      const offsetMs = Date.now() - startedAt;
      const parts: Blob[] = [];
      const r = new MediaRecorder(stream!, mime ? { mimeType: mime } : undefined);
      recorder = r;
      r.ondataavailable = (e) => {
        if (e.data.size > 0) parts.push(e.data);
      };
      r.onstop = () => {
        const blob = new Blob(parts, { type: r.mimeType || mime || "audio/webm" });
        // The next slice starts before this one is sent, so there is no gap
        // while the request is in flight.
        if (!stopped) cycle();
        if (blob.size >= MIN_BYTES && !pausedRef.current) void send(blob, offsetMs);
      };
      r.start();
      timer = window.setTimeout(() => r.state === "recording" && r.stop(), SLICE_MS);
    }

    cycle();
    return () => {
      stopped = true;
      window.clearTimeout(timer);
      if (recorder && recorder.state === "recording") recorder.stop();
      setState("off");
    };
  }, [stream, sessionId, enabled]);

  return { lines, state, reset: () => setLines([]) };
}

export type SessionLiveState = "idle" | "loading" | "live" | "error";

/**
 * The live transcript of any session being captured — contract C1.
 *
 * Polls GET /sessions/:id/live?after_ms=N: the bot provider's running
 * transcript for a bot meeting, the recent slices for a browser recording. A
 * provider segment is revised as it completes (same start, longer text), so
 * lines are keyed by start and replaced, not appended twice. The text is a
 * preview; the transcript of record replaces it once the meeting is processed.
 */
export function useSessionLiveTranscript(sessionId: string | null, enabled: boolean, intervalMs = 3000, shared = false) {
  const [lines, setLines] = useState<LiveLine[]>([]);
  const [status, setStatus] = useState<string | null>(null);
  const [state, setState] = useState<SessionLiveState>("idle");
  const [insights, setInsights] = useState<LiveInsights | null>(null);
  const [receivedAt, setReceivedAt] = useState(0);
  const [now, setNow] = useState(() => Date.now());
  const [notes, setNotes] = useState<LiveNotesSnapshot | null>(null);
  const [active, setActive] = useState<boolean | null>(null);
  const [view, setView] = useState<MeetingPreview["view"] | null>(null);
  const [accessDenied, setAccessDenied] = useState(false);
  const afterRef = useRef(0);
  const ticking = enabled && !!insights?.running;

  useEffect(() => {
    if (!ticking) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [ticking]);

  useEffect(() => {
    if (!sessionId || !enabled) {
      setState("idle");
      return;
    }
    let cancelled = false;
    let timer: number | undefined;
    afterRef.current = 0;
    setLines([]);
    setStatus(null);
    setInsights(null);
    setReceivedAt(0);
    setNotes(null);
    setActive(null);
    setView(null);
    setAccessDenied(false);
    setState("loading");

    async function poll() {
      try {
        const res = await api<{
          status: string;
          replace?: boolean;
          insights?: LiveInsights | null;
          notes?: LiveNotesSnapshot | null;
          active?: boolean;
          view?: MeetingPreview["view"];
          segments: { id?: string; start_ms: number; end_ms: number; text: string; speaker: string | null }[];
        }>(shared ? `/sessions/${sessionId}/preview` : `/sessions/${sessionId}/live?after_ms=${Math.max(0, afterRef.current - 30_000)}&insights=1`);
        if (cancelled) return;
        setStatus(res.status);
        setState("live");
        if (shared) {
          setNotes(res.notes ?? null);
          setActive(res.active ?? false);
          setView(res.view ?? null);
        }
        if (res.insights !== undefined) {
          setInsights(res.insights);
          setReceivedAt(Date.now());
        }
        if (res.replace) {
          // A bot meeting's feed is the whole recent transcript each time, with
          // late and corrected lines in place: shown as sent.
          setLines(res.segments
            .filter((s) => typeof s.text === "string" && s.text.trim())
            .map((s) => ({ id: s.id ?? `live-${s.start_ms}`, startMs: s.start_ms, endMs: s.end_ms, text: s.text.trim(), speaker: s.speaker }))
            .slice(-300));
        } else if (res.segments.length) {
          afterRef.current = Math.max(afterRef.current, ...res.segments.map((s) => s.end_ms));
          setLines((prev) => {
            const byId = new Map(prev.map((l) => [l.id, l]));
            for (const s of res.segments) {
              const id = s.id ?? `live-${s.start_ms}`;
              byId.set(id, { id, startMs: s.start_ms, endMs: s.end_ms, text: s.text, speaker: s.speaker });
            }
            return [...byId.values()].sort((a, b) => a.startMs - b.startMs).slice(-300);
          });
        }
        // Past capture there is nothing more to hear.
        if (shared ? ["ready", "failed", "cancelled", "deleted"].includes(res.status)
          : !["joining", "waiting_room", "capturing"].includes(res.status)) return;
      } catch (err) {
        if (!cancelled && shared && err instanceof ApiError && [401, 403, 404, 410].includes(err.status)) {
          setLines([]); setNotes(null); setInsights(null); setActive(false); setAccessDenied(true);
          setState("error");
          return;
        }
        if (!cancelled) setState("error");
      }
      if (!cancelled) timer = window.setTimeout(poll, intervalMs);
    }

    void poll();
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [sessionId, enabled, intervalMs, shared]);

  return { lines, status, state, insights, notes, active, view, accessDenied,
    elapsedMs: insights ? liveElapsedMs(insights, receivedAt, now, ticking) : 0 };
}
