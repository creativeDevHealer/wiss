"use client";

import { useEffect, useRef, useState } from "react";
import type { LiveTranscriptLine } from "@/components/record/LiveAssistant";
import type { LiveNotesResponse, LiveNotesSnapshot } from "./live-notes";
import { api, ApiError } from "@/lib/store";

export interface LiveNotesOptions {
  sessionId: string;
  lines: LiveTranscriptLine[];
  active: boolean;
  enabled?: boolean;
  entitled?: boolean;
  /** Null is a read-only preview without a draft; undefined enables owner generation. */
  sharedNotes?: LiveNotesSnapshot | null;
}

/** One workspace-level draft keeps Summary and Tasks current on every tab. */
export function useLiveMeetingNotes({ sessionId, lines, active, enabled = true, entitled = true, sharedNotes }: LiveNotesOptions) {
  const [privateNotes, setNotes] = useState<LiveNotesSnapshot | null>(null);
  const [writing, setWriting] = useState(false);
  const [error, setError] = useState(false);
  const [retry, setRetry] = useState(0);
  const [planBlocked, setPlanBlocked] = useState(false);
  const latest = useRef({ lines, active });
  latest.current = { lines, active };

  useEffect(() => {
    setNotes(null); setError(false); setPlanBlocked(false); setWriting(false);
  }, [sessionId]);

  useEffect(() => {
    if (!enabled || sharedNotes !== undefined || !entitled || planBlocked) return;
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
        if (!(err instanceof ApiError && err.meta?.code === "session_not_live")) setError(true);
      } finally { busy = false; }
    }
    void tick();
    const timer = window.setInterval(() => void tick(), 3_000);
    return () => { stopped = true; window.clearInterval(timer); };
  }, [sessionId, enabled, entitled, planBlocked, retry, sharedNotes]);

  return { notes: sharedNotes === undefined ? privateNotes : sharedNotes, writing, error, planBlocked, retry: () => setRetry(n => n + 1) };
}

export type LiveNotesState = ReturnType<typeof useLiveMeetingNotes>;
