"use client";

import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Backward10, Download, Forward10, Pause, Play, Volume, VolumeOff } from "@/components/icons";
import { Spinner } from "@/components/ui/Spinner";
import { canStore } from "@/lib/consent";
import { formatClock } from "@/lib/format";
import { useT } from "@/lib/i18n/client";
import { api } from "@/lib/store";

/**
 * The workspace player. FR-MTG-001, FR-MTG-002, FR-MTG-004, FR-MTG-010.
 *
 * Audio, or video when the meeting was recorded with it — the compressed
 * playback copy when the pipeline made one, the original otherwise (the page
 * gets whichever the server signed). Speed from 0.75× to 2×, and skip-silence
 * over the stretches the media.silences job found once and cached. The time
 * is reported up, so the transcript can follow it; seeking comes down through
 * the handle, so a line or a citation can jump the recording.
 */
export interface PlayerHandle {
  seek(ms: number, play?: boolean): void;
  toggle(): void;
}

const RATES = [0.75, 1, 1.25, 1.5, 1.75, 2];
const RATE_KEY = "wiss.player.rate";
const SKIP_KEY = "wiss.player.skipSilence";

function readPref(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}
function writePref(key: string, value: string) {
  // NFR-044: kept only with consent (lib/consent.ts); without it the setting lasts for this page.
  if (!canStore("preferences")) return;
  try {
    window.localStorage.setItem(key, value);
  } catch {
    /* private mode: the setting lasts for this page */
  }
}

type SilenceState =
  | { status: "off" }
  | { status: "loading" | "pending" }
  | { status: "ready"; list: { start_ms: number; end_ms: number }[] }
  | { status: "failed" | "unavailable" };

export const MediaPlayer = forwardRef<
  PlayerHandle,
  {
    sessionId: string;
    src: string | null;
    kind: "audio" | "video";
    durationMs: number;
    canDownload: boolean;
    onTime: (ms: number) => void;
    onPlayingChange?: (playing: boolean) => void;
    /** The signed URL stopped working (it expires, §6.3). */
    onMediaError?: () => void;
    className?: string;
    /** The meeting page's transcript panel: the same controls, tighter. */
    compact?: boolean;
    /** Keeps one media element while the meeting page places video above its notes. */
    videoTarget?: HTMLElement | null;
  }
>(function MediaPlayer(
  { sessionId, src, kind, durationMs, canDownload, onTime, onPlayingChange, onMediaError, className = "", compact = false, videoTarget },
  ref,
) {
  const t = useT();
  const media = useRef<HTMLMediaElement | null>(null);
  const [playing, setPlaying] = useState(false);
  const [now, setNow] = useState(0);
  const [length, setLength] = useState(durationMs);
  const [rate, setRate] = useState(1);
  const [volume, setVolume] = useState(1);
  const [muted, setMuted] = useState(false);
  const [skip, setSkip] = useState(false);
  const [silences, setSilences] = useState<SilenceState>({ status: "off" });
  const erroredFor = useRef<string | null>(null);
  const resumeAt = useRef<number | null>(null);
  const recoveryAttempted = useRef(false);
  const [playbackError, setPlaybackError] = useState(false);

  // Preferences are per browser.
  useEffect(() => {
    const r = Number(readPref(RATE_KEY));
    if (RATES.includes(r)) setRate(r);
    if (readPref(SKIP_KEY) === "1") setSkip(true);
  }, []);

  useEffect(() => {
    if (media.current) media.current.playbackRate = rate;
  }, [rate, src]);

  useEffect(() => setLength((l) => (l > 0 ? l : durationMs)), [durationMs]);

  // A new signed URL for the same recording resumes where playback was.
  useEffect(() => {
    const el = media.current;
    if (!el || !src) return;
    if (resumeAt.current !== null) {
      const at = resumeAt.current;
      const onReady = () => {
        el.currentTime = at / 1000;
        resumeAt.current = null;
      };
      el.addEventListener("loadedmetadata", onReady, { once: true });
      return () => el.removeEventListener("loadedmetadata", onReady);
    }
  }, [src]);

  // Skip-silence: the silences are asked for when the switch is first turned
  // on, and polled while the job computes them.
  useEffect(() => {
    if (!skip) {
      setSilences({ status: "off" });
      return;
    }
    let cancelled = false;
    let timer: number | undefined;
    let tries = 0;
    const fetchOnce = async () => {
      try {
        const r = await api<{ status: string; silences: { start_ms: number; end_ms: number }[] }>(
          `/sessions/${sessionId}/silences`,
        );
        if (cancelled) return;
        if (r.status === "ready") setSilences({ status: "ready", list: r.silences });
        else if (r.status === "pending" && tries++ < 60) {
          setSilences({ status: "pending" });
          timer = window.setTimeout(fetchOnce, 5000);
        } else setSilences({ status: r.status === "unavailable" ? "unavailable" : "failed" });
      } catch {
        if (!cancelled) setSilences({ status: "failed" });
      }
    };
    setSilences({ status: "loading" });
    void fetchOnce();
    return () => {
      cancelled = true;
      if (timer) window.clearTimeout(timer);
    };
  }, [skip, sessionId]);

  const seek = useCallback(
    (ms: number, play = false) => {
      const el = media.current;
      const bounded = Math.max(0, Math.min(ms, length || ms));
      setNow(bounded);
      onTime(bounded);
      if (!el) return;
      el.currentTime = bounded / 1000;
      if (play) void el.play().catch(() => setPlaybackError(true));
    },
    [length, onTime],
  );

  const toggle = useCallback(() => {
    const el = media.current;
    if (!el) return;
    if (el.paused) void el.play().catch(() => setPlaybackError(true));
    else el.pause();
  }, []);

  useImperativeHandle(ref, () => ({ seek, toggle }), [seek, toggle]);

  function onTimeUpdate(el: HTMLMediaElement) {
    const ms = Math.round(el.currentTime * 1000);
    if (skip && silences.status === "ready" && !el.paused) {
      // Land just before the next word, never on top of it.
      const s = silences.list.find((x) => ms >= x.start_ms + 150 && ms < x.end_ms - 250);
      if (s) {
        el.currentTime = (s.end_ms - 250) / 1000;
        return;
      }
    }
    setNow(ms);
    onTime(ms);
  }

  const disabled = !src;
  const Tag = kind === "video" ? "video" : "audio";

  const mediaElement = src ? (
        <Tag
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          ref={media as any}
          src={src}
          preload="metadata"
          playsInline
          controls={kind === "video"}
          controlsList={canDownload ? undefined : "nodownload"}
          aria-label={kind === "video" ? t("mtg.workspace.video") : t("mtg.player.play")}
          onLoadedData={() => { recoveryAttempted.current = false; setPlaybackError(false); }}
          onLoadedMetadata={(e) => {
            const d = e.currentTarget.duration;
            if (Number.isFinite(d) && d > 0) setLength(Math.round(d * 1000));
            e.currentTarget.playbackRate = rate;
          }}
          onTimeUpdate={(e) => onTimeUpdate(e.currentTarget)}
          onVolumeChange={e => { setVolume(e.currentTarget.volume); setMuted(e.currentTarget.muted); }}
          onPlay={() => {
            setPlaybackError(false);
            setPlaying(true);
            onPlayingChange?.(true);
          }}
          onPause={() => {
            setPlaying(false);
            onPlayingChange?.(false);
          }}
          onError={() => {
            // One refresh per URL: an expired signature, not a broken file.
            setPlaying(false);
            onPlayingChange?.(false);
            if (src && erroredFor.current !== src && !recoveryAttempted.current && onMediaError) {
              recoveryAttempted.current = true;
              erroredFor.current = src;
              resumeAt.current = now;
              onMediaError?.();
            } else setPlaybackError(true);
          }}
          className={kind === "video" ? videoTarget ? "h-full w-full object-contain" : "aspect-video w-full rounded-lg bg-black" : "hidden"}
        />
      ) : kind === "video" ? (
        <div className="grid aspect-video w-full place-items-center rounded-lg bg-[var(--sunken)] text-[0.8125rem] text-[var(--muted)]">
          {t("mtg.player.noRecording")}
        </div>
      ) : null;

  return (
    <div className={className}>
      {kind === "video" && videoTarget ? createPortal(mediaElement, videoTarget) : kind === "video" && videoTarget === null ? null : mediaElement}

      <div className={`flex flex-wrap items-center ${compact ? "gap-x-2 gap-y-1.5 pt-2" : "gap-x-3 gap-y-2 px-4 py-3"}`}>
        <button
          type="button"
          onClick={toggle}
          disabled={disabled}
          aria-label={playing ? t("mtg.player.pause") : t("mtg.player.play")}
          title={disabled ? t("mtg.player.noRecording") : playing ? t("mtg.player.pause") : t("mtg.player.play")}
          className={`grid shrink-0 place-items-center rounded-full bg-[var(--color-brand-600)] text-white transition hover:bg-[var(--color-brand-700)] disabled:opacity-40 ${compact ? "size-8" : "size-11"}`}
        >
          {playing ? <Pause size={16} /> : <Play size={16} />}
        </button>
        <button
          type="button"
          onClick={() => seek(now - 10_000)}
          disabled={disabled}
          aria-label={t("mtg.player.back10")}
          title={t("mtg.player.back10")}
          className="rounded-lg px-1.5 py-1 text-[0.75rem] text-[var(--muted)] hover:bg-[var(--sunken)] disabled:opacity-40"
        >
          <Backward10 size={22} />
        </button>
        <button
          type="button"
          onClick={() => seek(now + 10_000)}
          disabled={disabled}
          aria-label={t("mtg.player.forward10")}
          title={t("mtg.player.forward10")}
          className="rounded-lg px-1.5 py-1 text-[0.75rem] text-[var(--muted)] hover:bg-[var(--sunken)] disabled:opacity-40"
        >
          <Forward10 size={22} />
        </button>

        <input
          type="range"
          dir="ltr"
          min={0}
          max={Math.max(1, length)}
          value={Math.min(now, Math.max(1, length))}
          onChange={(e) => seek(Number(e.target.value))}
          disabled={disabled}
          aria-label={t("mtg.player.position")}
          aria-valuetext={t("mtg.player.positionValue", { now: formatClock(now), total: formatClock(length) })}
          className={`h-1.5 flex-1 accent-[var(--color-brand-600)] ${compact ? "min-w-[6rem]" : "min-w-[8rem]"}`}
        />
        <span className="shrink-0 text-[0.75rem] tabular-nums text-[var(--muted)]" dir="ltr">
          {formatClock(now)} / {formatClock(length)}
        </span>

        <label className="inline-flex shrink-0 items-center gap-1 text-[0.75rem] text-[var(--muted)]">
          <span className="sr-only">{t("mtg.player.speed")}</span>
          <select
            value={rate}
            onChange={(e) => {
              const r = Number(e.target.value);
              setRate(r);
              writePref(RATE_KEY, String(r));
            }}
            disabled={disabled}
            className="h-8 rounded-lg border border-[var(--line-strong)] bg-[var(--surface)] px-1.5 text-[0.75rem] text-[var(--ink-2)]"
          >
            {RATES.map((r) => (
              <option key={r} value={r}>
                {r}×
              </option>
            ))}
          </select>
        </label>

        <button type="button" disabled={disabled} aria-label={muted ? t("mtg.player.unmute") : t("mtg.player.mute")}
          title={muted ? t("mtg.player.unmute") : t("mtg.player.mute")}
          onClick={() => { if (media.current) media.current.muted = !media.current.muted; }}
          className="grid size-8 shrink-0 place-items-center rounded-lg text-[var(--muted)] hover:bg-[var(--sunken)] disabled:opacity-40">
          {muted || volume === 0 ? <VolumeOff size={18} /> : <Volume size={18} />}
        </button>
        {!compact ? <input type="range" min={0} max={1} step={0.05} value={muted ? 0 : volume} disabled={disabled}
          aria-label={t("mtg.player.volume")} className="hidden h-1.5 w-16 accent-[var(--color-brand-600)] xl:block"
          onChange={e => { if (media.current) { media.current.volume = Number(e.target.value); media.current.muted = false; } }} /> : null}

        <label className="inline-flex h-8 shrink-0 items-center gap-1.5 px-1 text-[0.75rem] text-[var(--muted)]">
          <input type="checkbox" checked={skip} disabled={disabled} className="accent-[var(--color-brand-600)]"
            onChange={e => { setSkip(e.target.checked); writePref(SKIP_KEY, e.target.checked ? "1" : "0"); }} />
          {silences.status === "loading" || silences.status === "pending" ? <Spinner size={12} /> : null}
          {t("mtg.player.skipSilence")}
        </label>

        {canDownload ? (
          <a
            href={`/api/v1/sessions/${sessionId}/audio`}
            download
            title={t("mtg.player.download")}
            aria-label={t("mtg.player.download")}
            className="inline-flex size-8 shrink-0 items-center justify-center rounded-lg text-[var(--muted)] transition hover:bg-[var(--sunken)] hover:text-[var(--ink)]"
          >
            <Download size={14} />
          </a>
        ) : null}
        {playbackError ? <p role="alert" className="basis-full text-[0.75rem] text-[var(--color-danger)]">
          {t("mtg.player.failed")}{onMediaError ? <button type="button" className="ms-2 underline" onClick={() => { recoveryAttempted.current = false; erroredFor.current = null; setPlaybackError(false); onMediaError(); }}>{t("mtg.common.retry")}</button> : null}
        </p> : null}

        <p aria-live="polite" className="basis-full text-[0.6875rem] text-[var(--muted)] empty:hidden">
          {silences.status === "pending" || silences.status === "loading"
            ? t("mtg.player.silenceFinding")
            : silences.status === "failed"
              ? t("mtg.player.silenceFailed")
              : silences.status === "unavailable"
                ? t("mtg.player.silenceUnavailable")
                : silences.status === "ready" && skip
                  ? silences.list.length
                    ? t("mtg.player.silenceSkipping", { count: silences.list.length })
                    : t("mtg.player.silenceNone")
                  : ""}
        </p>
      </div>
    </div>
  );
});
