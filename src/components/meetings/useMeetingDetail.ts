"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, api } from "@/lib/store";
import { TERMINAL_STATUSES, toWorkspace, type DetailPayload, type Workspace } from "./detail";

/**
 * The meeting workspace's data, kept current while the pipeline works.
 *
 * C13: progress arrives as server-sent events from GET /sessions/:id/events —
 * a change there triggers one refetch. Where the stream is unavailable (an old
 * browser, a proxy that buffers it), the hook falls back to polling every five
 * seconds. Either way it stops once the meeting reaches a terminal state and
 * no regeneration is running.
 *
 * The four ways a load can end are kept apart, because the page says
 * different things for each: not found, not shared with you (403), deleted
 * (410), and a failure to load at all.
 */
export type DetailStatus = "loading" | "ready" | "not_found" | "forbidden" | "gone" | "error";

export function useMeetingDetail(id: string) {
  const [ws, setWs] = useState<Workspace | null>(null);
  const [status, setStatus] = useState<DetailStatus>("loading");
  const [mediaUrl, setMediaUrl] = useState<string | null>(null);
  const [live, setLive] = useState<"sse" | "polling" | "idle">("idle");
  /** A refresh failed while earlier data is still on screen. */
  const [refreshFailed, setRefreshFailed] = useState(false);
  const [liveNonce, setLiveNonce] = useState(0);

  const wsRef = useRef<Workspace | null>(null);
  wsRef.current = ws;
  // A signed media URL is kept across refreshes: swapping it mid-playback
  // would restart the recording. It is replaced only when asked (it expired).
  const freshMedia = useRef(true);

  const load = useCallback(async (): Promise<Workspace | null> => {
    try {
      const body = await api<DetailPayload>(`/sessions/${id}?include=utterances`);
      const next = toWorkspace(body);
      setWs(next);
      setStatus("ready");
      setRefreshFailed(false);
      if (freshMedia.current || body.media_url === null) {
        setMediaUrl(body.media_url);
        freshMedia.current = false;
      } else {
        setMediaUrl((current) => current ?? body.media_url);
      }
      return next;
    } catch (err) {
      if (err instanceof ApiError) {
        if (err.status === 404) return (setStatus("not_found"), null);
        if (err.status === 403) return (setStatus("forbidden"), null);
        if (err.status === 410) return (setStatus("gone"), null);
      }
      setStatus((s) => (s === "ready" ? s : "error"));
      setRefreshFailed(true);
      return null;
    }
  }, [id]);

  useEffect(() => {
    setStatus("loading");
    setWs(null);
    freshMedia.current = true;
    void load();
  }, [load]);

  const inProgress =
    !!ws &&
    (!TERMINAL_STATUSES.includes(ws.status) ||
      ((ws.run?.status === "queued" || ws.run?.status === "running") && !ws.run.stalled));

  useEffect(() => {
    if (!inProgress) {
      setLive("idle");
      return;
    }
    let cancelled = false;
    let timer: number | undefined;
    let source: EventSource | null = null;
    let failures = 0;

    const poll = () => {
      setLive("polling");
      const tick = async () => {
        if (cancelled) return;
        await load();
        if (!cancelled) timer = window.setTimeout(tick, 5000);
      };
      timer = window.setTimeout(tick, 5000);
    };

    if (typeof window !== "undefined" && "EventSource" in window) {
      source = new EventSource(`/api/v1/sessions/${id}/events`);
      setLive("sse");
      let last = "";
      source.addEventListener("status", (e) => {
        failures = 0;
        const data = (e as MessageEvent<string>).data;
        if (data === last) return;
        const first = last === "";
        last = data;
        if (!first) {
          void load();
          return;
        }
        // The first frame is the state at connect time; refetch only if it
        // moved since the page loaded.
        try {
          const s = JSON.parse(data) as { status?: string; run_status?: string | null; saving_recording?: boolean };
          const current = wsRef.current;
          if (current && (s.status !== current.status || (s.run_status ?? null) !== (current.run?.status ?? null)
            || !!s.saving_recording !== current.savingRecording)) {
            void load();
          }
        } catch {
          void load();
        }
      });
      const finish = () => {
        source?.close();
        source = null;
        void load();
      };
      source.addEventListener("end", finish);
      source.addEventListener("gone", finish);
      source.onerror = () => {
        failures++;
        if (failures >= 3 && !cancelled) {
          source?.close();
          source = null;
          poll();
        }
      };
    } else {
      poll();
    }

    return () => {
      cancelled = true;
      source?.close();
      if (timer) window.clearTimeout(timer);
    };
  }, [inProgress, id, load, liveNonce]);

  const mutate = useCallback((fn: (w: Workspace) => Workspace) => setWs((prev) => (prev ? fn(prev) : prev)), []);

  /** The signed media URL expired (§6.3): fetch a new one. */
  const refreshMedia = useCallback(() => {
    freshMedia.current = true;
    void load();
  }, [load]);

  /** After an action that sends the meeting back through the pipeline. */
  const restart = useCallback(async () => {
    await load();
    setLiveNonce((n) => n + 1);
  }, [load]);

  return { ws, status, mediaUrl, live, refreshFailed, reload: load, restart, refreshMedia, mutate };
}
