"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import {
  AudioMix,
  ChevronDown,
  FileText,
  Headphones,
  Mic,
  Monitor,
  Pause,
  Play,
  Sparkles,
  StopSquare,
} from "@/components/icons";
import { PageHeader } from "@/components/shell/PageHeader";
import { LiveAssistant } from "@/components/record/LiveAssistant";
import { useRecordingConsent } from "@/components/capture/ConsentDialog";
import { LanguagePicker } from "@/components/capture/LanguagePicker";
import { AssistantOverride, overridePayload, type AssistantOverrideValue } from "@/components/capture/AssistantOverride";
import { Button } from "@/components/ui/Button";
import { Modal } from "@/components/ui/Modal";
import { ChunkUploader, type UploadProgress } from "@/lib/chunkUploader";
import { canStore } from "@/lib/consent";
import { formatClock, formatDateTime } from "@/lib/format";
import { useT } from "@/lib/i18n/client";
import type { TKey } from "@/lib/i18n/translate";
import {
  beginRecording,
  discardRecording,
  interruptedRecordings,
  markStopped,
  pendingChunks,
  putChunk,
  type RecordingMeta,
} from "@/lib/recordingStore";
import { api, ApiError, useStore } from "@/lib/store";
import type { TranscriptLang } from "@/lib/types";
import { useLiveTranscript } from "@/lib/useLiveTranscript";
import { hasFeature, usePlans } from "@/lib/usePlans";

type Source = "mic" | "system" | "both";

/**
 * Words for each source: cap.record.sources.<v>.label / .description. In the
 * order of the reference screen, the microphone first and chosen by default;
 * "both" says in its description that it is the mode that tells speakers
 * apart (FR-CAP-020).
 */
const SOURCES: { v: Source; icon: (size: number) => React.ReactNode; tone: string }[] = [
  { v: "mic", icon: (size) => <Mic size={size} />, tone: "bg-[var(--tint-brand)] text-[var(--accent-brand)]" },
  { v: "system", icon: (size) => <Monitor size={size} />, tone: "bg-[#e6f6ec] text-[#16a34a]" },
  { v: "both", icon: (size) => <Headphones size={size} />, tone: "bg-[#f1ecfd] text-[#7c3aed]" },
];

const FEATURES = [
  { icon: <Mic size={15} />, key: "hebrew" },
  { icon: <Sparkles size={15} />, key: "assistant" },
  { icon: <FileText size={15} />, key: "summary" },
];

const EXPLAINER_KEY = "wiss.record.display-explained";
/** "Don't show again" for this visit: the only record when there is no consent to keep it (NFR-044). */
let explainedThisVisit = false;

/** What POST /sessions/record returns. */
interface Reserved {
  session_id: string;
  language: TranscriptLang;
  assistant_enabled: boolean;
  chunk_ms: number;
}

type RecState = "idle" | "starting" | "recording" | "paused" | "finishing" | "denied";

export default function RecordPage() {
  const t = useT();
  const { refreshSessions, user, hydrated, meetingSettings } = useStore();
  const router = useRouter();
  const consent = useRecordingConsent();

  const [source, setSource] = useState<Source>("mic");
  const [language, setLanguage] = useState<TranscriptLang>("he");
  const languageTouched = useRef(false);
  const [open, setOpen] = useState(false);
  const [optionsOpen, setOptionsOpen] = useState(false);
  const [state, setState] = useState<RecState>("idle");
  const [elapsed, setElapsed] = useState(0);
  const [level, setLevel] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [explainOpen, setExplainOpen] = useState(false);
  const [micPermission, setMicPermission] = useState<PermissionState | "unknown">("unknown");
  const [progress, setProgress] = useState<UploadProgress | null>(null);

  const streamsRef = useRef<MediaStream[]>([]);
  const ctxRef = useRef<AudioContext | null>(null);
  const rafRef = useRef<number | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const uploaderRef = useRef<ChunkUploader | null>(null);
  const seqRef = useRef(0);
  const writesRef = useRef<Promise<unknown>>(Promise.resolve());

  const [sessionId, setSessionId] = useState<string | null>(null);
  const sessionRef = useRef<string | null>(null);
  const [liveStream, setLiveStream] = useState<MediaStream | null>(null);
  const elapsedRef = useRef(0);
  elapsedRef.current = elapsed;
  // Whether the browser let us keep a local copy (FR-CAP-024). Said plainly on
  // screen either way.
  const [durable, setDurable] = useState(false);

  // FR-ASR-001: the account's default language, until the person picks one here.
  useEffect(() => {
    if (hydrated && !languageTouched.current) setLanguage(meetingSettings.language);
  }, [hydrated, meetingSettings.language]);

  // FR-RTA-001: the live assistant, on by default where the plan includes it —
  // read from the live plan table (C6), not from a list of plan names.
  const { byCode } = usePlans();
  const assistantEntitled = hasFeature(byCode(user.plan), "assistant");
  const [assistantOn, setAssistantOn] = useState(false);
  const assistantTouched = useRef(false);
  // FR-RTA-016: this recording's assistant settings, over the profile (C2).
  const [override, setOverride] = useState<AssistantOverrideValue>({});
  const [panelOpen, setPanelOpen] = useState(true);
  useEffect(() => {
    if (hydrated && !assistantTouched.current) setAssistantOn(assistantEntitled);
  }, [hydrated, assistantEntitled]);
  // §12.4: the owner's own microphone, for the assistant's speaking suppression.
  const [micStream, setMicStream] = useState<MediaStream | null>(null);

  const recording = state === "recording" || state === "paused";
  const live = useLiveTranscript({
    stream: liveStream,
    sessionId,
    enabled: assistantOn && recording,
    paused: state === "paused",
  });

  // FR-CAP-021: know before asking whether the microphone was already refused.
  useEffect(() => {
    let cancelled = false;
    const permissions = (navigator as Navigator & { permissions?: Permissions }).permissions;
    if (!permissions?.query) return;
    permissions
      .query({ name: "microphone" as PermissionName })
      .then((status) => {
        if (cancelled) return;
        setMicPermission(status.state);
        status.onchange = () => setMicPermission(status.state);
      })
      .catch(() => setMicPermission("unknown"));
    return () => {
      cancelled = true;
    };
  }, []);

  // FR-CAP-024: recordings a crash, a closed tab or a lost connection left behind.
  const [recoverable, setRecoverable] = useState<(RecordingMeta & { pending: number })[]>([]);
  const [recovering, setRecovering] = useState<string | null>(null);
  const loadRecoverable = useCallback(async () => {
    const list = await interruptedRecordings();
    setRecoverable(list.filter((r) => r.sessionId !== sessionRef.current));
  }, []);
  useEffect(() => {
    void loadRecoverable();
  }, [loadRecoverable]);

  const current = SOURCES.find((s) => s.v === source)!;
  const currentLabel = t(`cap.record.sources.${current.v}.label` as TKey);
  const needsMic = source === "mic" || source === "both";
  const needsDisplay = source === "system" || source === "both";

  const releaseDevices = useCallback(() => {
    if (rafRef.current) cancelAnimationFrame(rafRef.current);
    rafRef.current = null;
    for (const s of streamsRef.current) s.getTracks().forEach((track) => track.stop());
    streamsRef.current = [];
    void ctxRef.current?.close().catch(() => {});
    ctxRef.current = null;
    setLiveStream(null);
    setMicStream(null);
    setLevel(0);
  }, []);

  useEffect(
    () => () => {
      if (recorderRef.current && recorderRef.current.state !== "inactive") recorderRef.current.stop();
      releaseDevices();
      uploaderRef.current?.dispose();
    },
    [releaseDevices],
  );

  // A visible timer and level meter. FR-CAP-022
  useEffect(() => {
    if (state !== "recording") return;
    const id = window.setInterval(() => setElapsed((s) => s + 1), 1000);
    return () => window.clearInterval(id);
  }, [state]);

  // Leaving mid-recording loses nothing that was stored, but say so.
  useEffect(() => {
    if (!recording && state !== "finishing") return;
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault();
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [recording, state]);

  /** Start: consent, then the explanation of what will be asked, then the browser's prompts. */
  async function start() {
    setError(null);
    if (!(await consent.ensure())) return;
    let displayExplained = explainedThisVisit;
    if (!displayExplained) {
      try {
        displayExplained = window.localStorage.getItem(EXPLAINER_KEY) === "1";
      } catch {
        /* storage refused: explain every visit */
      }
    }
    const micWillPrompt = needsMic && micPermission !== "granted";
    const displayWillPrompt = needsDisplay && !displayExplained;
    if (micWillPrompt || displayWillPrompt) {
      setExplainOpen(true);
      return;
    }
    await begin();
  }

  /** Acquires the devices first, so a refusal leaves no half-created meeting behind. */
  async function acquire(): Promise<MediaStream[] | null> {
    const acquired: MediaStream[] = [];
    try {
      if (needsMic) {
        acquired.push(await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } }));
      }
      if (needsDisplay) {
        const display = await navigator.mediaDevices.getDisplayMedia({ audio: true, video: true });
        if (display.getAudioTracks().length === 0) {
          display.getTracks().forEach((track) => track.stop());
          acquired.forEach((s) => s.getTracks().forEach((track) => track.stop()));
          setError(t("cap.record.errors.noAudioShared"));
          setState("idle");
          return null;
        }
        // Only the sound is recorded; the picture is dropped at once.
        display.getVideoTracks().forEach((track) => track.stop());
        acquired.push(new MediaStream(display.getAudioTracks()));
      }
      return acquired;
    } catch (err) {
      acquired.forEach((s) => s.getTracks().forEach((track) => track.stop()));
      const name = err instanceof DOMException ? err.name : "";
      if (name === "NotAllowedError" && needsDisplay && acquired.length === (needsMic ? 1 : 0)) {
        setError(t("cap.record.errors.screenCancelled"));
        setState("idle");
      } else if (name === "NotAllowedError" || name === "SecurityError") {
        setError(t("cap.record.errors.micDenied"));
        setState("denied");
      } else if (name === "NotFoundError") {
        setError(t("cap.record.errors.noMic"));
        setState("idle");
      } else {
        setError(t("cap.record.errors.sourceFailed"));
        setState("idle");
      }
      return null;
    }
  }

  async function reserve(): Promise<Reserved | null> {
    const body = {
      title: t("cap.record.defaultTitle"),
      language,
      assistant_enabled: assistantOn,
      ...(assistantOn ? { assistant_override: overridePayload(override) } : {}),
    };
    try {
      return await api<Reserved>("/sessions/record", { method: "POST", json: body });
    } catch (err) {
      if (await consent.handleError(err)) {
        return api<Reserved>("/sessions/record", { method: "POST", json: body }).catch(() => null);
      }
      setError(
        err instanceof ApiError && err.code === "quota_exceeded"
          ? t("cap.common.quotaUsed")
          : err instanceof ApiError && err.code === "email_unverified"
            ? t("cap.record.errors.unverified")
            : t("cap.record.errors.startFailed"),
      );
      return null;
    }
  }

  async function begin() {
    setExplainOpen(false);
    setError(null);
    setState("starting");

    const streams = await acquire();
    if (!streams) return;
    const reserved = await reserve();
    if (!reserved) {
      streams.forEach((s) => s.getTracks().forEach((track) => track.stop()));
      setState("idle");
      return;
    }

    try {
      const ctx = new AudioContext();
      const dest = ctx.createMediaStreamDestination();
      for (const s of streams) ctx.createMediaStreamSource(s).connect(dest);

      const analyser = ctx.createAnalyser();
      analyser.fftSize = 512;
      ctx.createMediaStreamSource(dest.stream).connect(analyser);
      const buf = new Uint8Array(analyser.frequencyBinCount);
      const tick = () => {
        analyser.getByteTimeDomainData(buf);
        let peak = 0;
        for (const v of buf) peak = Math.max(peak, Math.abs(v - 128) / 128);
        setLevel((prev) => prev * 0.7 + peak * 0.3);
        rafRef.current = requestAnimationFrame(tick);
      };
      tick();

      const mime = ["audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus", "audio/mp4"].find((type) =>
        MediaRecorder.isTypeSupported(type),
      );
      const recorder = new MediaRecorder(dest.stream, {
        ...(mime ? { mimeType: mime } : {}),
        audioBitsPerSecond: 64_000,
      });
      const containerMime = (recorder.mimeType || mime || "audio/webm").split(";")[0];
      const id = reserved.session_id;

      setDurable(await beginRecording({ sessionId: id, startedAt: Date.now(), mime: containerMime }));
      const uploader = new ChunkUploader({ sessionId: id, mime: containerMime, onProgress: setProgress });
      uploaderRef.current = uploader;
      seqRef.current = 0;
      writesRef.current = Promise.resolve();

      // §8.3: each chunk is written to IndexedDB first, then uploaded, then
      // deleted locally once storage has it. The chain keeps them in order.
      recorder.ondataavailable = (e) => {
        if (e.data.size === 0) return;
        const seq = seqRef.current++;
        const blob = e.data;
        writesRef.current = writesRef.current.then(async () => {
          await putChunk(id, seq, blob, elapsedRef.current);
          uploader.enqueue(seq, blob);
        });
      };
      recorder.start(reserved.chunk_ms || 5000);

      streamsRef.current = streams;
      recorderRef.current = recorder;
      ctxRef.current = ctx;
      sessionRef.current = id;
      setSessionId(id);
      setLiveStream(dest.stream);
      // The microphone alone (never the mix): the assistant holds back while the owner speaks.
      setMicStream(needsMic ? streams[0] : null);
      setPanelOpen(true);
      live.reset();
      setElapsed(0);
      setProgress(null);
      setState("recording");
    } catch {
      releaseDevices();
      void api(`/sessions/${reserved.session_id}`, { method: "DELETE" }).catch(() => {});
      void discardRecording(reserved.session_id);
      setError(t("cap.record.errors.browserFailed"));
      setState("idle");
    }
  }

  /**
   * Stop: wait for the final chunk, let the remaining uploads finish, then
   * close the recording with its chunk count — the durability boundary (§6.3).
   */
  function stop() {
    const recorder = recorderRef.current;
    const id = sessionRef.current;
    if (!recorder || !id || recorder.state === "inactive") {
      releaseDevices();
      setState("idle");
      return;
    }
    setState("finishing");
    recorder.onstop = () => {
      releaseDevices();
      void (async () => {
        await writesRef.current;
        const count = seqRef.current;
        if (count === 0) {
          setError(t("cap.record.errors.empty"));
          await discardRecording(id);
          await api(`/sessions/${id}`, { method: "DELETE" }).catch(() => {});
          finishLocal();
          return;
        }
        await markStopped(id, count);
        const uploaded = (await uploaderRef.current?.flush(180_000)) ?? false;
        if (!uploaded) {
          setError(durable ? t("cap.record.errors.partialDurable") : t("cap.record.errors.partialVolatile"));
          finishLocal();
          void loadRecoverable();
          return;
        }
        try {
          await api(`/sessions/${id}/upload-complete`, { method: "POST", json: { chunk_count: count } });
          await discardRecording(id);
          finishLocal();
          await refreshSessions();
          router.push(`/meetings/${id}`);
        } catch {
          setError(t("cap.record.errors.closeFailed"));
          finishLocal();
          void loadRecoverable();
        }
      })();
    };
    recorder.stop();
  }

  function finishLocal() {
    uploaderRef.current?.dispose();
    uploaderRef.current = null;
    recorderRef.current = null;
    sessionRef.current = null;
    setSessionId(null);
    setElapsed(0);
    setState("idle");
  }

  /**
   * Finishes an interrupted recording into the session it began (FR-CAP-024):
   * the chunks not yet uploaded go up, then the close. When the server already
   * finalised it from what arrived, only the local copy is cleared.
   */
  async function recover(meta: RecordingMeta & { pending: number }) {
    setRecovering(meta.sessionId);
    setError(null);
    try {
      let status: string | null = null;
      try {
        const body = await api<{ session: { status: string } }>(`/sessions/${meta.sessionId}`);
        status = body.session.status;
      } catch (err) {
        if (!(err instanceof ApiError && (err.status === 404 || err.status === 410))) throw err;
      }
      if (status === "capturing") {
        if (meta.nextSeq === 0) {
          await api(`/sessions/${meta.sessionId}`, { method: "DELETE" }).catch(() => {});
        } else {
          const chunks = await pendingChunks(meta.sessionId);
          const uploader = new ChunkUploader({ sessionId: meta.sessionId, mime: meta.mime });
          for (const c of chunks) uploader.enqueue(c.seq, c.blob);
          const ok = await uploader.flush(300_000);
          uploader.dispose();
          if (!ok) throw new Error("upload_incomplete");
          await api(`/sessions/${meta.sessionId}/upload-complete`, {
            method: "POST",
            json: { chunk_count: meta.nextSeq },
          });
        }
      }
      await discardRecording(meta.sessionId);
      setRecoverable((r) => r.filter((x) => x.sessionId !== meta.sessionId));
      await refreshSessions();
      if (status !== null && meta.nextSeq > 0) router.push(`/meetings/${meta.sessionId}`);
    } catch {
      setError(t("cap.record.errors.recoverFailed"));
    } finally {
      setRecovering(null);
    }
  }

  async function discard(meta: RecordingMeta) {
    if (!window.confirm(t("cap.record.discardConfirm"))) return;
    await discardRecording(meta.sessionId);
    await api(`/sessions/${meta.sessionId}`, { method: "DELETE" }).catch(() => {});
    setRecoverable((r) => r.filter((x) => x.sessionId !== meta.sessionId));
  }

  function confirmExplainer(dontShowAgain: boolean) {
    if (dontShowAgain) {
      explainedThisVisit = true;
      try {
        // NFR-044: remembered across visits only with consent (lib/consent.ts); without it, for this visit.
        if (canStore("preferences")) window.localStorage.setItem(EXPLAINER_KEY, "1");
      } catch {
        /* storage refused: this visit only */
      }
    }
    void begin();
  }

  const showPanel = recording && assistantOn && panelOpen && sessionId !== null;
  const busy = state === "starting" || state === "finishing";

  return (
    <>
      <PageHeader title={t("cap.record.title")} subtitle={t("cap.record.subtitle")} width="narrow" />

      <main id="main" className={`mx-auto px-6 pb-12 pt-12 ${showPanel ? "max-w-5xl" : "max-w-[42rem]"}`}>
        {recoverable.length > 0 && !recording && state !== "finishing" ? (
          <section
            aria-label={t("cap.record.recover.label")}
            className="mb-5 rounded-lg border border-[var(--color-warn)] bg-[var(--color-warn-soft)] px-4 py-3"
          >
            <h2 className="text-[0.875rem] font-bold text-[var(--ink)]">{t("cap.record.recover.heading")}</h2>
            <p className="mt-0.5 text-[0.8125rem] text-[var(--ink-2)]">{t("cap.record.recover.body")}</p>
            <ul className="mt-2 space-y-2">
              {recoverable.map((r) => (
                <li key={r.sessionId} className="flex flex-wrap items-center gap-2 text-[0.8125rem]">
                  <span className="min-w-0 flex-1 text-[var(--ink-2)]">
                    {formatDateTime(new Date(r.startedAt).toISOString(), t.locale)}
                    {r.durationSeconds > 0 ? (
                      <>
                        {" · "}
                        <bdi dir="ltr">{formatClock(r.durationSeconds * 1000)}</bdi>
                      </>
                    ) : null}
                    {r.pending > 0 ? (
                      <>
                        {" · "}
                        {t.rich("cap.record.recover.pending", { n: <bdi>{r.pending}</bdi> })}
                      </>
                    ) : null}
                  </span>
                  <Button size="sm" onClick={() => void recover(r)} disabled={recovering !== null}>
                    {recovering === r.sessionId ? t("cap.record.recover.working") : t("cap.record.recover.cta")}
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => void discard(r)} disabled={recovering !== null}>
                    {t("cap.common.delete")}
                  </Button>
                </li>
              ))}
            </ul>
          </section>
        ) : null}

        <div className={showPanel ? "grid items-start gap-5 lg:grid-cols-[minmax(0,26rem)_minmax(0,1fr)]" : ""}>
          <div className="bg-clouds-soft rounded-2xl border border-dashed border-[var(--color-brand-200)] px-6 py-16">
            {recording || state === "finishing" ? (
              <RecordingPanel
                elapsed={elapsed}
                level={level}
                paused={state === "paused"}
                finishing={state === "finishing"}
                durable={durable}
                progress={progress}
                onToggle={() =>
                  setState((s) => {
                    // Pause the recorder too, or a "paused" meeting keeps
                    // recording and the timer lies about the length.
                    const next = s === "paused" ? "recording" : "paused";
                    const recorder = recorderRef.current;
                    if (recorder) {
                      if (next === "paused" && recorder.state === "recording") recorder.pause();
                      if (next === "recording" && recorder.state === "paused") recorder.resume();
                    }
                    return next;
                  })
                }
                onStop={stop}
                assistantHidden={assistantOn && !panelOpen}
                onShowAssistant={() => setPanelOpen(true)}
              />
            ) : (
              <div className="mx-auto flex max-w-[24rem] flex-col items-center text-center">
                <span className="grid size-16 place-items-center rounded-2xl border border-[var(--color-brand-200)] bg-[var(--tint-brand)] text-[var(--accent-brand)]">
                  <Mic size={28} />
                </span>
                <h2 className="mt-6 text-[1.1875rem] font-extrabold text-[var(--ink)]">{t("cap.record.title")}</h2>
                <p className="mt-2 text-[0.875rem] leading-6 text-[var(--ink-2)]">{t("cap.record.idle.hint")}</p>

                {/* The source list opens in place, pushing the start button down. */}
                <div className="mt-6 w-full max-w-[20rem]">
                  <button
                    type="button"
                    onClick={() => setOpen((v) => !v)}
                    aria-expanded={open}
                    aria-haspopup="listbox"
                    aria-label={t("cap.record.idle.sourceAria", { source: currentLabel })}
                    className="flex h-[2.625rem] w-full items-center gap-2.5 rounded-xl border border-[var(--line-strong)] bg-[var(--surface)] pe-3 ps-2 text-start transition hover:border-[var(--color-brand-300)]"
                  >
                    <span className={`grid size-6 shrink-0 place-items-center rounded-full ${current.tone}`}>{current.icon(13)}</span>
                    <span className="min-w-0 flex-1 truncate text-[0.875rem] font-medium text-[var(--ink)]">{currentLabel}</span>
                    <ChevronDown
                      size={14}
                      className={`shrink-0 text-[var(--faint)] transition-transform ${open ? "rotate-180" : ""}`}
                    />
                  </button>

                  {open ? (
                    <ul
                      role="listbox"
                      aria-label={t("cap.record.idle.sourceList")}
                      className="mt-2 space-y-1 rounded-xl border border-[var(--line)] bg-[var(--surface)] p-2 text-start animate-pop-in"
                    >
                      {SOURCES.map((s) => {
                        const chosen = source === s.v;
                        return (
                          <li key={s.v}>
                            <button
                              type="button"
                              role="option"
                              aria-selected={chosen}
                              onClick={() => {
                                setSource(s.v);
                                setOpen(false);
                              }}
                              className={`flex w-full items-center gap-3 rounded-xl border p-3 text-start transition ${
                                chosen
                                  ? "border-[var(--color-brand-300)] bg-[var(--tint-brand)]"
                                  : "border-transparent hover:bg-[var(--sunken)]"
                              }`}
                            >
                              <span className={`grid size-8 shrink-0 place-items-center rounded-full ${s.tone}`}>{s.icon(15)}</span>
                              <span className="min-w-0 flex-1">
                                <span className="flex items-center gap-2">
                                  <span className="text-[0.875rem] font-medium text-[var(--ink)]">
                                    {t(`cap.record.sources.${s.v}.label` as TKey)}
                                  </span>
                                  {chosen ? (
                                    <span className="text-[0.6875rem] text-[var(--accent-brand)]">{t("cap.record.idle.selected")}</span>
                                  ) : null}
                                </span>
                                <span className="mt-0.5 block max-w-[12rem] text-[0.75rem] leading-4 text-[var(--muted)]">
                                  {t(`cap.record.sources.${s.v}.description` as TKey)}
                                </span>
                              </span>
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                  ) : null}
                </div>

                <button
                  type="button"
                  onClick={() => void start()}
                  disabled={busy}
                  className="mt-5 inline-flex h-11 items-center justify-center gap-2 rounded-xl bg-[var(--color-brand-600)] px-6 text-[0.875rem] font-bold text-white shadow-[var(--shadow-lift)] transition hover:bg-[var(--color-brand-700)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-brand-500)] disabled:cursor-not-allowed disabled:opacity-70"
                >
                  <Mic size={16} />
                  {state === "starting" ? t("cap.record.idle.starting") : t("cap.record.idle.start")}
                </button>

                {/* FR-CAP-021: what the browser will ask for, before it asks; the
                    explainer dialog then says why. */}
                <p className="mt-3 text-[0.75rem] text-[var(--muted)]">
                  {t(`cap.record.idle.needs.${source}` as TKey)}
                  {needsMic && micPermission === "granted" ? t("cap.record.idle.micGranted") : null}
                </p>

                {micPermission === "denied" && needsMic ? (
                  <p className="mt-3 w-full rounded-xl bg-[var(--color-warn-soft)] px-3 py-2 text-start text-[0.8125rem] leading-5 text-[var(--ink)]">
                    {t("cap.record.idle.micBlocked")}
                  </p>
                ) : null}

                {error ? (
                  <p
                    role="alert"
                    className="mt-3 rounded-xl bg-[var(--color-danger-soft)] px-3 py-2 text-[0.8125rem] leading-5 text-[var(--color-danger)]"
                  >
                    {error}
                  </p>
                ) : null}
              </div>
            )}
          </div>

          {showPanel && sessionId ? (
            <LiveAssistant
              sessionId={sessionId}
              lines={live.lines}
              liveState={live.state}
              micStream={micStream}
              onClose={() => setPanelOpen(false)}
            />
          ) : null}
        </div>

        {!recording && state !== "finishing" ? (
          <>
            <ul className="mt-10 grid gap-9 sm:grid-cols-3">
              {FEATURES.map((f) => (
                <li key={f.key} className="flex items-start gap-2">
                  <span className="mt-0.5 shrink-0 text-[var(--accent-brand)]">{f.icon}</span>
                  <span>
                    <span className="block text-[0.8125rem] font-bold text-[var(--ink)]">{t(`cap.features.${f.key}.title` as TKey)}</span>
                    <span className="mt-0.5 block text-[0.6875rem] leading-[1.125rem] text-[var(--muted)]">
                      {t(`cap.features.${f.key}.body` as TKey)}
                    </span>
                  </span>
                </li>
              ))}
            </ul>

            {/* FR-ASR-002 (this recording's language) and FR-RTA-001/016 (the
                live assistant and its settings for this recording): one quiet
                line under the page. The account's defaults apply until opened. */}
            <div className="mt-10 text-center">
              <button
                type="button"
                onClick={() => setOptionsOpen((v) => !v)}
                aria-expanded={optionsOpen}
                aria-controls="record-options"
                className="inline-flex items-center gap-1 rounded text-[0.75rem] text-[var(--muted)] transition hover:text-[var(--ink)] focus-visible:outline-2 focus-visible:outline-[var(--color-brand-500)]"
              >
                {t("cap.record.idle.options")}
                <ChevronDown size={12} className={`transition-transform ${optionsOpen ? "rotate-180" : ""}`} />
              </button>
            </div>
            {optionsOpen ? (
              <div id="record-options" className="surface mx-auto mt-3 max-w-[26rem] space-y-4 p-5 animate-fade-up">
                <LanguagePicker
                  value={language}
                  onChange={(l) => {
                    languageTouched.current = true;
                    setLanguage(l);
                  }}
                />

                {/* FR-RTA-001 — the assistant and the live transcript, together. */}
                <label className="flex w-full items-start gap-2.5 rounded-xl border border-[var(--line)] bg-[var(--surface)] px-3 py-2.5 text-start">
                  <input
                    type="checkbox"
                    checked={assistantOn}
                    onChange={(e) => {
                      assistantTouched.current = true;
                      setAssistantOn(e.target.checked);
                    }}
                    className="mt-0.5 size-4 shrink-0 accent-[var(--color-brand-600)]"
                  />
                  <span>
                    <span className="block text-[0.8125rem] font-bold text-[var(--ink)]">{t("cap.record.idle.assistant")}</span>
                    <span className="block text-[0.75rem] leading-5 text-[var(--muted)]">{t("cap.record.idle.assistantHint")}</span>
                  </span>
                </label>

                {assistantOn ? <AssistantOverride value={override} onChange={setOverride} disabled={busy} /> : null}
              </div>
            ) : null}
          </>
        ) : null}
      </main>

      <PermissionExplainer
        open={explainOpen}
        needsMic={needsMic && micPermission !== "granted"}
        needsDisplay={needsDisplay}
        onCancel={() => setExplainOpen(false)}
        onContinue={confirmExplainer}
      />
      {consent.dialog}
    </>
  );
}

/** FR-CAP-021: why each permission is needed, before the browser asks for it. */
function PermissionExplainer({
  open,
  needsMic,
  needsDisplay,
  onCancel,
  onContinue,
}: {
  open: boolean;
  needsMic: boolean;
  needsDisplay: boolean;
  onCancel: () => void;
  onContinue: (dontShowAgain: boolean) => void;
}) {
  const t = useT();
  const [dontShow, setDontShow] = useState(false);
  return (
    <Modal
      open={open}
      onClose={onCancel}
      title={t("cap.record.explainer.title")}
      footer={
        <>
          <Button size="lg" className="flex-1" onClick={() => onContinue(dontShow)}>
            {t("cap.record.explainer.continue")}
          </Button>
          <Button size="lg" variant="secondary" onClick={onCancel}>
            {t("common.cancel")}
          </Button>
        </>
      }
    >
      <ul className="space-y-3 text-[0.875rem] leading-6 text-[var(--ink-2)]">
        {needsMic ? (
          <li className="flex items-start gap-2.5">
            <Mic size={16} className="mt-1 shrink-0 text-[var(--accent-brand)]" />
            <span>{t("cap.record.why.mic")}</span>
          </li>
        ) : null}
        {needsDisplay ? (
          <li className="flex items-start gap-2.5">
            <Monitor size={16} className="mt-1 shrink-0 text-[var(--accent-brand)]" />
            <span>{t("cap.record.why.system")}</span>
          </li>
        ) : null}
      </ul>
      {needsDisplay ? (
        <label className="mt-4 flex items-center gap-2 text-[0.8125rem] text-[var(--muted)]">
          <input
            type="checkbox"
            checked={dontShow}
            onChange={(e) => setDontShow(e.target.checked)}
            className="size-4 accent-[var(--color-brand-600)]"
          />
          {t("cap.record.explainer.dontShow")}
        </label>
      ) : null}
    </Modal>
  );
}

function RecordingPanel({
  elapsed,
  level,
  paused,
  finishing,
  durable,
  progress,
  onToggle,
  onStop,
  assistantHidden,
  onShowAssistant,
}: {
  elapsed: number;
  level: number;
  paused: boolean;
  finishing: boolean;
  durable: boolean;
  progress: UploadProgress | null;
  onToggle: () => void;
  onStop: () => void;
  assistantHidden: boolean;
  onShowAssistant: () => void;
}) {
  const t = useT();
  const bars = 28;
  return (
    <div className="mx-auto flex max-w-md flex-col items-center gap-5 text-center">
      <div className="flex items-center gap-2 text-[0.8125rem] font-bold text-[var(--color-danger)]" aria-live="polite">
        <span className={`size-2.5 rounded-full bg-[var(--color-danger)] ${paused || finishing ? "" : "animate-rec"}`} />
        {finishing ? t("cap.record.panel.finishing") : paused ? t("cap.record.panel.paused") : t("cap.record.panel.recording")}
      </div>

      <div className="font-mono text-[2.5rem] font-bold leading-none text-[var(--ink)]" dir="ltr">
        {formatClock(elapsed * 1000)}
      </div>

      {/* Input level meter — a recording with no meter is indistinguishable from a broken one. */}
      <div
        className="flex h-14 w-full items-center justify-center gap-1"
        role="meter"
        aria-label={t("cap.record.panel.level")}
        aria-valuenow={Math.round(level * 100)}
        aria-valuemin={0}
        aria-valuemax={100}
      >
        {Array.from({ length: bars }, (_, i) => {
          const dist = Math.abs(i - (bars - 1) / 2) / ((bars - 1) / 2);
          const h = paused || finishing ? 4 : Math.max(4, level * 52 * (1 - dist * 0.65) * (0.6 + Math.random() * 0.7));
          return (
            <span
              key={i}
              className="w-1.5 rounded-full bg-[var(--color-brand-500)] transition-[height] duration-75"
              style={{ height: `${Math.min(52, h)}px`, opacity: paused || finishing ? 0.35 : 1 }}
            />
          );
        })}
      </div>

      <div className="flex flex-wrap items-center justify-center gap-3">
        <Button
          size="lg"
          variant="secondary"
          icon={paused ? <Play size={16} /> : <Pause size={16} />}
          onClick={onToggle}
          disabled={finishing}
        >
          {paused ? t("cap.record.panel.resume") : t("cap.record.panel.pause")}
        </Button>
        <Button size="lg" icon={<StopSquare size={15} />} onClick={onStop} disabled={finishing}>
          {finishing ? t("common.saving") : t("cap.record.panel.stop")}
        </Button>
      </div>

      {assistantHidden && !finishing ? (
        <button
          type="button"
          onClick={onShowAssistant}
          className="inline-flex items-center gap-1.5 text-[0.8125rem] font-bold text-[var(--accent-brand)] hover:underline"
        >
          <Sparkles size={13} />
          {t("cap.record.panel.openAssistant")}
        </button>
      ) : null}

      <p className="flex items-center gap-1.5 text-[0.75rem] text-[var(--muted)]" aria-live="polite">
        <AudioMix size={13} />
        {progress && progress.failing > 0
          ? durable
            ? t("cap.record.panel.offlineDurable")
            : t("cap.record.panel.offlineVolatile")
          : progress
            ? progress.pending
              ? t("cap.record.panel.uploadedPending", { n: progress.uploaded, pending: progress.pending })
              : t("cap.record.panel.uploaded", { n: progress.uploaded })
            : durable
              ? t("cap.record.panel.durableNote")
              : t("cap.record.panel.volatileNote")}
      </p>
    </div>
  );
}
