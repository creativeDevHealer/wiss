"use client";

import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import type { AssistantInfo, LiveTranscriptLine } from "@/components/record/LiveAssistant";
import { api, ApiError } from "@/lib/store";
import type { LiveState } from "@/lib/useLiveTranscript";

/**
 * A meeting in progress, as the live views read it: the assistant's view of
 * the session (polled, because the status advances on the server) and the
 * live transcript (contract C1: GET /sessions/:id/live?after_ms=N — for bot
 * meetings through the provider's live feed, for browser recordings from their
 * recent slices).
 *
 * Shared by /live/[id] and its floating popup, /live/[id]/float, so the two
 * cannot read the meeting differently.
 */

/** The in-progress states (cap.live.status.* has a label and detail for each). */
export const LIVE_STATUSES = new Set(["scheduled", "dispatching", "joining", "waiting_room", "capturing"]);

interface LiveSegment {
  id?: string;
  start_ms: number;
  end_ms?: number;
  text: string;
  speaker?: string | null;
}

export function useLiveMeeting(id: string, returnTo: string) {
  const router = useRouter();
  const [info, setInfo] = useState<AssistantInfo | null>(null);
  const [loadError, setLoadError] = useState<null | "not_found" | "not_owner" | "error">(null);
  const [lines, setLines] = useState<LiveTranscriptLine[]>([]);
  const [liveState, setLiveState] = useState<LiveState>("off");
  const afterMs = useRef(0);

  const loadInfo = useCallback(async () => {
    try {
      setInfo(await api<AssistantInfo>(`/sessions/${encodeURIComponent(id)}/assistant`));
      setLoadError(null);
    } catch (err) {
      if (err instanceof ApiError && [401, 403, 404].includes(err.status)) {
        setInfo(null);
        setLines([]);
        afterMs.current = 0;
        setLiveState("off");
      }
      if (err instanceof ApiError && err.status === 401) {
        router.replace(`/login?next=${encodeURIComponent(returnTo)}`);
        return;
      }
      // 403 not_owner: the meeting is readable but another account's — the
      // assistant is its owner's alone (realtime/pipeline.ts loadContext).
      const notOwner = err instanceof ApiError && err.status === 403 && err.meta?.code === "not_owner";
      setLoadError(notOwner ? "not_owner" : err instanceof ApiError && [403, 404].includes(err.status) ? "not_found" : "error");
    }
  }, [id, router, returnTo]);

  // The status advances on the server (joining → capturing → captured …).
  useEffect(() => {
    if (!id) return;
    void loadInfo();
    const timer = window.setInterval(() => void loadInfo(), 10_000);
    return () => window.clearInterval(timer);
  }, [id, loadInfo]);

  const live = !!info && LIVE_STATUSES.has(info.status);

  // C1: new segments after the last one seen.
  useEffect(() => {
    if (!id || !live) return;
    let stopped = false;
    let polling = false;
    setLiveState((s) => (s === "off" ? "listening" : s));

    async function poll() {
      if (stopped || polling) return;
      polling = true;
      try {
        const res = await api<{ status: string; live_available?: boolean; replace?: boolean; segments: LiveSegment[] }>(
          `/sessions/${encodeURIComponent(id)}/live?after_ms=${afterMs.current}`,
        );
        if (stopped) return;
        if (res.live_available === false) {
          const pending = ["scheduled", "dispatching", "joining", "waiting_room"].includes(res.status);
          stopped = !pending;
          setLiveState(pending ? "listening" : "unavailable");
          return;
        }
        const fresh = (res.segments ?? []).filter((s) => typeof s.text === "string" && s.text.trim());
        if (res.replace) {
          setLines(fresh.map((s) => ({
            id: s.id ?? `${s.start_ms}|${s.speaker ?? ""}`,
            startMs: s.start_ms, endMs: s.end_ms ?? s.start_ms,
            text: s.text.trim(), speaker: s.speaker ?? null,
          })).slice(-400));
          setLiveState("listening");
          return;
        }
        if (fresh.length) {
          afterMs.current = Math.max(afterMs.current, ...fresh.map((s) => s.end_ms ?? s.start_ms));
          setLines((prev) => {
            const seen = new Set(prev.map((l) => `${l.startMs}|${l.text}`));
            const added = fresh
              .filter((s) => !seen.has(`${s.start_ms}|${s.text.trim()}`))
              .map((s, i) => ({
                id: `${s.start_ms}-${prev.length + i}`,
                startMs: s.start_ms,
                endMs: s.end_ms ?? s.start_ms,
                text: s.text.trim(),
                speaker: s.speaker ?? null,
              }));
            return [...prev, ...added].sort((a, b) => a.startMs - b.startMs).slice(-400);
          });
        }
        setLiveState("listening");
      } catch (err) {
        if (stopped) return;
        if (!(err instanceof ApiError)) { setLiveState("unavailable"); return; }
        if (err.code === "plan_required") {
          stopped = true;
          setLiveState("not_in_plan");
        } else if (err.status === 404 || err.status === 405 || err.code === "not_configured") {
          stopped = true;
          setLiveState("unavailable");
        } else if (err.status !== 409) {
          setLiveState("unavailable");
        }
        // 409 (not capturing yet) and transient failures: keep polling.
      } finally {
        polling = false;
      }
    }

    void poll();
    // Captions reach the server a second or two after they are spoken; polling
    // every 1.5 s keeps the view within that of the meeting itself.
    const timer = window.setInterval(() => {
      if (!stopped) void poll();
    }, 1_500);
    return () => {
      stopped = true;
      window.clearInterval(timer);
    };
  }, [id, live, info?.status]);

  const usable = live && !!info && info.can_write && info.entitled.assistant;

  return { info, loadError, loadInfo, lines, liveState, live, usable };
}
