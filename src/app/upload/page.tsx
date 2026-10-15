"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { ChevronDown, CircleCheck, Clock, Close, FileAudio, FileText, Mic, TriangleAlert, Upload, Video } from "@/components/icons";
import { PageHeader } from "@/components/shell/PageHeader";
import { useRecordingConsent } from "@/components/capture/ConsentDialog";
import { LanguagePicker } from "@/components/capture/LanguagePicker";
import { Button, ButtonLink } from "@/components/ui/Button";
import { failureMessage, formatBytes, formatDuration } from "@/lib/format";
import { useT } from "@/lib/i18n/client";
import type { TKey } from "@/lib/i18n/translate";
import { api, ApiError, useStore } from "@/lib/store";
import type { TranscriptLang } from "@/lib/types";

/**
 * File upload. FR-CAP-030–034, §8.4
 *
 * Several files at once, handled one at a time (FR-CAP-034). Each goes through:
 *
 *   1  a duration estimate from the file's own metadata, checked against the
 *      remaining quota before anything moves (FR-CAP-033) — refused with the
 *      top-up path rather than failing after the upload;
 *   2  a reserved session and a signed URL; the bytes go straight to storage
 *      with real progress, and cancelling aborts the transfer;
 *   3  the processing stage, shown separately and driven by the session's own
 *      state (FR-CAP-032) — the server probes the real duration and re-checks.
 *
 * The extension and 500 MB rules are enforced by the server too; the checks
 * here only save a round trip.
 */

const MAX_BYTES = 500 * 1024 * 1024;
const EXTS = ["mp3", "wav", "webm", "m4a", "ogg", "mp4", "mov"];
const ACCEPT = ".mp3,.wav,.webm,.m4a,.ogg,.mp4,.mov,audio/*,video/mp4,video/quicktime";

type ItemStatus = "queued" | "checking" | "uploading" | "processing" | "done" | "failed" | "cancelled";

interface Item {
  id: string;
  file: File;
  status: ItemStatus;
  progress: number;
  sessionId: string | null;
  duration: number | null;
  error: string | null;
  topup: boolean;
}

const STAGE_PROGRESS: Record<string, number> = {
  captured: 15,
  transcribing: 45,
  transcribed: 70,
  summarising: 85,
  ready: 100,
};

const FEATURES = [
  { icon: <Mic size={15} />, key: "hebrew" },
  { icon: <Clock size={15} />, key: "long" },
  { icon: <FileText size={15} />, key: "summary" },
];

/** The file's own length, read by the browser from its metadata; null when it will not say. */
function estimateDuration(file: File): Promise<number | null> {
  return new Promise((resolve) => {
    const isVideo = /\.(mp4|mov)$/i.test(file.name) || file.type.startsWith("video/");
    const el = document.createElement(isVideo ? "video" : "audio");
    const url = URL.createObjectURL(file);
    let settled = false;
    const finish = (value: number | null) => {
      if (settled) return;
      settled = true;
      URL.revokeObjectURL(url);
      el.removeAttribute("src");
      resolve(value);
    };
    const timer = window.setTimeout(() => finish(null), 8000);
    el.preload = "metadata";
    el.onloadedmetadata = () => {
      window.clearTimeout(timer);
      // Recorder WebM files report Infinity: unknown, not endless.
      finish(Number.isFinite(el.duration) && el.duration > 0 ? Math.ceil(el.duration) : null);
    };
    el.onerror = () => {
      window.clearTimeout(timer);
      finish(null);
    };
    el.src = url;
  });
}

function extOf(name: string): string {
  return name.includes(".") ? name.split(".").pop()!.toLowerCase() : "";
}

let nextId = 0;

export default function UploadPage() {
  const t = useT();
  const { refreshSessions, hydrated, meetingSettings } = useStore();
  const consent = useRecordingConsent();
  const [items, setItems] = useState<Item[]>([]);
  const [dragging, setDragging] = useState(false);
  const [language, setLanguage] = useState<TranscriptLang>("he");
  const languageTouched = useRef(false);
  const [batchWarning, setBatchWarning] = useState<string | null>(null);
  const [langOpen, setLangOpen] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const xhrs = useRef(new Map<string, XMLHttpRequest>());
  const busy = useRef(false);
  const itemsRef = useRef<Item[]>([]);
  itemsRef.current = items;

  // FR-ASR-001: the account default, until changed here.
  useEffect(() => {
    if (hydrated && !languageTouched.current) setLanguage(meetingSettings.language);
  }, [hydrated, meetingSettings.language]);

  const update = useCallback((id: string, patch: Partial<Item>) => {
    setItems((list) => list.map((i) => (i.id === id ? { ...i, ...patch } : i)));
  }, []);

  /** Steps 1–2 for one file. Returns when it is in processing, failed or cancelled. */
  const processItem = useCallback(
    async (item: Item) => {
      update(item.id, { status: "checking", error: null, topup: false });
      const duration = item.duration ?? (await estimateDuration(item.file));
      update(item.id, { duration });

      if (duration && duration > 0) {
        try {
          const check = await api<{ ok: boolean; remaining_seconds: number }>("/sessions/upload/check", {
            method: "POST",
            json: { duration_seconds: duration },
          });
          if (!check.ok) {
            update(item.id, {
              status: "failed",
              topup: true,
              error: t("cap.upload.errors.overQuota", { remaining: formatDuration(check.remaining_seconds, t.locale) }),
            });
            return;
          }
        } catch {
          /* the server re-checks at reservation; carry on */
        }
      }

      const body = {
        filename: item.file.name,
        bytes: item.file.size,
        mime: item.file.type || undefined,
        duration_seconds: duration ?? undefined,
        language,
      };
      let reserved: { session_id: string; upload_url: string; upload_headers: Record<string, string>; storage_key: string };
      try {
        try {
          reserved = await api("/sessions/upload", { method: "POST", json: body });
        } catch (err) {
          if (!(await consent.handleError(err))) throw err;
          reserved = await api("/sessions/upload", { method: "POST", json: body });
        }
      } catch (err) {
        const code = err instanceof ApiError ? err.code : "";
        update(item.id, {
          status: "failed",
          topup: code === "quota_exceeded",
          error:
            code === "quota_exceeded"
              ? t("cap.upload.errors.quota")
              : code === "payload_too_large"
                ? t("cap.upload.errors.tooLarge")
                : code === "validation_failed"
                  ? t("cap.upload.errors.badType")
                  : code === "email_unverified"
                    ? t("cap.upload.errors.unverified")
                    : code === "consent_required"
                      ? t("cap.upload.errors.consent")
                      : t("cap.upload.errors.startFailed"),
        });
        return;
      }

      update(item.id, { status: "uploading", sessionId: reserved.session_id, progress: 0 });
      const uploaded = await new Promise<"ok" | "cancelled" | "failed">((resolve) => {
        // XHR rather than fetch: upload progress is the one thing fetch still
        // cannot report, and a 500 MB file with no progress bar reads as a hang.
        const xhr = new XMLHttpRequest();
        xhrs.current.set(item.id, xhr);
        xhr.open("PUT", reserved.upload_url);
        for (const [k, v] of Object.entries(reserved.upload_headers)) xhr.setRequestHeader(k, v);
        xhr.upload.onprogress = (e) => {
          if (e.lengthComputable) update(item.id, { progress: Math.round((e.loaded / e.total) * 100) });
        };
        xhr.onload = () => resolve(xhr.status >= 200 && xhr.status < 300 ? "ok" : "failed");
        xhr.onerror = () => resolve("failed");
        xhr.onabort = () => resolve("cancelled");
        xhr.send(item.file);
      });
      xhrs.current.delete(item.id);

      if (uploaded !== "ok") {
        // The reservation holds quota; give it back rather than leave an empty meeting.
        void api(`/sessions/${reserved.session_id}`, { method: "DELETE" }).catch(() => {});
        update(
          item.id,
          uploaded === "cancelled" ? { status: "cancelled" } : { status: "failed", error: t("cap.upload.errors.interrupted") },
        );
        return;
      }

      try {
        await api(`/sessions/${reserved.session_id}/upload-complete`, {
          method: "POST",
          json: { storage_key: reserved.storage_key },
        });
        update(item.id, { status: "processing", progress: STAGE_PROGRESS.captured });
        void refreshSessions();
      } catch {
        update(item.id, { status: "failed", error: t("cap.upload.errors.processFailed") });
      }
    },
    [consent, language, refreshSessions, update, t],
  );

  // The queue: one file at a time, in the order chosen. FR-CAP-034
  useEffect(() => {
    if (busy.current) return;
    const next = items.find((i) => i.status === "queued");
    if (!next || items.some((i) => i.status === "checking" || i.status === "uploading")) return;
    busy.current = true;
    void processItem(next).finally(() => {
      busy.current = false;
      // Re-run the effect for the next one.
      setItems((list) => [...list]);
    });
  }, [items, processItem]);

  // The processing stage, from the session's own state machine. FR-CAP-032
  const processingIds = items
    .filter((i) => i.status === "processing" && i.sessionId)
    .map((i) => `${i.id}:${i.sessionId}`)
    .join(",");
  useEffect(() => {
    if (!processingIds) return;
    let cancelled = false;
    const timer = window.setInterval(async () => {
      for (const item of itemsRef.current.filter((i) => i.status === "processing" && i.sessionId)) {
        try {
          const body = await api<{ session: { status: string; failure_code: string | null } }>(`/sessions/${item.sessionId}`);
          if (cancelled) return;
          const status = body.session.status;
          if (status === "ready") {
            update(item.id, { status: "done", progress: 100 });
            void refreshSessions();
          } else if (status === "failed") {
            update(item.id, {
              status: "failed",
              topup: body.session.failure_code === "quota_exceeded",
              error: failureMessage(body.session.failure_code, t.locale),
            });
          } else {
            update(item.id, { progress: STAGE_PROGRESS[status] ?? 15 });
          }
        } catch {
          /* transient; the next tick retries */
        }
      }
    }, 2000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [processingIds, refreshSessions, update, t.locale]);

  async function addFiles(list: FileList | File[]) {
    const files = [...list];
    if (!files.length) return;
    if (!(await consent.ensure())) return;
    const supported = EXTS.join(", ").toUpperCase();
    const added: Item[] = files.map((file) => {
      const ext = extOf(file.name);
      const base: Item = {
        id: `f${++nextId}`,
        file,
        status: "queued",
        progress: 0,
        sessionId: null,
        duration: null,
        error: null,
        topup: false,
      };
      if (!EXTS.includes(ext)) {
        return {
          ...base,
          status: "failed",
          error: ext
            ? t("cap.upload.errors.unsupportedExt", { ext: `.${ext}`, list: supported })
            : t("cap.upload.errors.unsupportedNoExt", { list: supported }),
        };
      }
      if (file.size > MAX_BYTES) {
        return { ...base, status: "failed", error: t("cap.upload.errors.tooHeavy", { size: formatBytes(file.size) }) };
      }
      return base;
    });
    setItems((prev) => [...prev, ...added]);
    if (inputRef.current) inputRef.current.value = "";

    // A warning for the batch as a whole; each file is still checked on its own.
    const durations = await Promise.all(added.filter((a) => a.status === "queued").map((a) => estimateDuration(a.file)));
    const total = durations.reduce<number>((sum, d) => sum + (d ?? 0), 0);
    if (total > 0) {
      try {
        const check = await api<{ ok: boolean; remaining_seconds: number }>("/sessions/upload/check", {
          method: "POST",
          json: { duration_seconds: total },
        });
        setBatchWarning(
          check.ok
            ? null
            : t("cap.upload.batchWarning", {
                total: formatDuration(total, t.locale),
                remaining: formatDuration(check.remaining_seconds, t.locale),
              }),
        );
      } catch {
        setBatchWarning(null);
      }
    }
  }

  function cancel(item: Item) {
    if (item.status === "uploading") {
      xhrs.current.get(item.id)?.abort();
      return;
    }
    if (item.status === "queued" || item.status === "checking") update(item.id, { status: "cancelled" });
  }

  function remove(item: Item) {
    setItems((list) => list.filter((i) => i.id !== item.id));
  }

  function retry(item: Item) {
    update(item.id, { status: "queued", error: null, topup: false, progress: 0, sessionId: null });
  }

  const hasItems = items.length > 0;
  const active = items.filter((i) => ["queued", "checking", "uploading", "processing"].includes(i.status)).length;

  return (
    <>
      <PageHeader title={t("cap.upload.title")} subtitle={t("cap.upload.subtitle")} width="narrow" showBack={false} />

      <main id="main" className="mx-auto max-w-[42rem] px-6 pb-12 pt-12">
        <div
          onDragOver={(e) => {
            e.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragging(false);
            if (e.dataTransfer.files?.length) void addFiles(e.dataTransfer.files);
          }}
          onClick={() => inputRef.current?.click()}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              inputRef.current?.click();
            }
          }}
          role="button"
          tabIndex={0}
          aria-label={t("cap.upload.dropAria")}
          className={`bg-clouds-soft cursor-pointer rounded-2xl border border-dashed px-6 ${hasItems ? "py-8" : "py-16"} text-center transition focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-brand-500)] ${
            dragging
              ? "border-[var(--color-brand-500)] bg-[var(--tint-brand)]"
              : "border-[var(--color-brand-200)] hover:border-[var(--color-brand-400)]"
          }`}
        >
          <span className="mx-auto grid size-16 place-items-center rounded-2xl border border-[var(--color-brand-200)] bg-[var(--tint-brand)] text-[var(--accent-brand)]">
            <Upload size={26} />
          </span>
          <h2 className="mt-6 text-[1.1875rem] font-extrabold text-[var(--ink)]">
            {hasItems ? t("cap.upload.addMore") : t("cap.upload.drop")}
          </h2>
          <p className="mt-2 text-[0.875rem] text-[var(--ink-2)]">{t("cap.upload.orClick")}</p>
          {/* The formats the reference names; MP4 and MOV are accepted as well
              (ACCEPT), and several files can be chosen at once (FR-CAP-034). */}
          <p className="mt-4 text-[0.75rem] text-[var(--faint)]">
            <bdi>MP3, WAV, WebM, M4A, OGG</bdi>
            <span aria-hidden className="mx-2.5">
              ·
            </span>
            {t.rich("cap.upload.perFile", { size: <bdi>500MB</bdi> })}
          </p>
          <input
            ref={inputRef}
            type="file"
            multiple
            accept={ACCEPT}
            className="sr-only"
            onChange={(e) => {
              if (e.target.files?.length) void addFiles(e.target.files);
            }}
          />
        </div>

        {batchWarning ? (
          <p role="status" className="mt-5 flex items-start gap-2 rounded-xl bg-[var(--color-warn-soft)] px-3.5 py-2.5 text-[0.8125rem] leading-5 text-[var(--ink)]">
            <TriangleAlert size={15} className="mt-0.5 shrink-0 text-[var(--color-warn)]" />
            <span>{batchWarning}</span>
          </p>
        ) : null}

        {hasItems ? (
          <section aria-label={t("cap.upload.queueLabel")} className="mt-5">
            <div className="mb-2 flex items-center justify-between text-[0.8125rem] text-[var(--muted)]">
              <span aria-live="polite">
                {active ? t("cap.upload.active", { n: active }) : t("cap.upload.allDone")} ·{" "}
                {t.rich("cap.upload.total", { n: <bdi>{items.length}</bdi> })}
              </span>
              {!active ? (
                <button type="button" onClick={() => setItems([])} className="font-medium text-[var(--accent-brand)] hover:underline">
                  {t("cap.upload.clear")}
                </button>
              ) : null}
            </div>
            <ul className="space-y-3">
              {items.map((item) => (
                <UploadRow
                  key={item.id}
                  item={item}
                  onCancel={() => cancel(item)}
                  onRemove={() => remove(item)}
                  onRetry={() => retry(item)}
                />
              ))}
            </ul>
          </section>
        ) : null}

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

        {/* FR-ASR-002: the transcription language, one quiet line under the
            page; the account's default applies until it is changed here. */}
        <div className="mt-10 text-center">
          <button
            type="button"
            onClick={() => setLangOpen((v) => !v)}
            aria-expanded={langOpen}
            aria-controls="upload-language"
            className="inline-flex items-center gap-1 rounded text-[0.75rem] text-[var(--muted)] transition hover:text-[var(--ink)] focus-visible:outline-2 focus-visible:outline-[var(--color-brand-500)]"
          >
            {t("cap.upload.languageToggle", { lang: t(language === "he" ? "cap.language.he" : "cap.language.en") })}
            <ChevronDown size={12} className={`transition-transform ${langOpen ? "rotate-180" : ""}`} />
          </button>
        </div>
        {langOpen ? (
          <div id="upload-language" className="surface mx-auto mt-3 max-w-[26rem] p-5 animate-fade-up">
            <LanguagePicker
              value={language}
              onChange={(l) => {
                languageTouched.current = true;
                setLanguage(l);
              }}
            />
          </div>
        ) : null}
      </main>
      {consent.dialog}
    </>
  );
}

function UploadRow({
  item,
  onCancel,
  onRemove,
  onRetry,
}: {
  item: Item;
  onCancel: () => void;
  onRemove: () => void;
  onRetry: () => void;
}) {
  const t = useT();
  const isVideo = /\.(mp4|mov)$/i.test(item.file.name);
  const label = t(`cap.upload.status.${item.status}` as TKey);
  const showBar = item.status === "uploading" || item.status === "processing" || item.status === "done";
  const stage = Object.entries(STAGE_PROGRESS).find(([, v]) => v === item.progress)?.[0] ?? "captured";

  return (
    <li className="surface p-4">
      <div className="flex items-start gap-3">
        <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-[var(--tint-brand)] text-[var(--accent-brand)]">
          {isVideo ? <Video size={18} /> : <FileAudio size={18} />}
        </span>
        <div className="min-w-0 flex-1">
          <div className="truncate text-[0.9rem] font-bold text-[var(--ink)]" dir="auto">
            {item.file.name}
          </div>
          <div className="text-[0.75rem] text-[var(--muted)]">
            <bdi>{formatBytes(item.file.size)}</bdi>
            {item.duration ? (
              <>
                {" · "}
                <bdi>{formatDuration(item.duration, t.locale)}</bdi>
              </>
            ) : null}
            {" · "}
            <span aria-live="polite">{label}</span>
          </div>
        </div>
        {item.status === "done" ? <CircleCheck size={18} className="shrink-0 text-[var(--color-ok)]" /> : null}
        {["queued", "checking", "uploading"].includes(item.status) ? (
          <button
            type="button"
            onClick={onCancel}
            aria-label={t("cap.upload.cancelAria", { name: item.file.name })}
            className="grid size-8 shrink-0 place-items-center rounded-lg text-[var(--muted)] hover:bg-[var(--sunken)]"
          >
            <Close size={16} />
          </button>
        ) : ["failed", "cancelled", "done"].includes(item.status) ? (
          <button
            type="button"
            onClick={onRemove}
            aria-label={t("cap.upload.removeAria", { name: item.file.name })}
            className="grid size-8 shrink-0 place-items-center rounded-lg text-[var(--muted)] hover:bg-[var(--sunken)]"
          >
            <Close size={16} />
          </button>
        ) : null}
      </div>

      {showBar ? (
        <div className="mt-3">
          <div className="mb-1 flex items-center justify-between text-[0.75rem] text-[var(--muted)]">
            <span>{item.status === "uploading" ? t("cap.upload.barUpload") : t("cap.upload.barProcess")}</span>
            <span dir="ltr">{item.status === "done" ? "100%" : `${Math.min(99, item.progress)}%`}</span>
          </div>
          <div
            className="h-2 overflow-hidden rounded-full bg-[var(--sunken)]"
            role="progressbar"
            aria-label={
              item.status === "uploading"
                ? t("cap.upload.progressUpload", { name: item.file.name })
                : t("cap.upload.progressProcess", { name: item.file.name })
            }
            aria-valuenow={item.status === "done" ? 100 : item.progress}
            aria-valuemin={0}
            aria-valuemax={100}
          >
            <div
              className={`h-full rounded-full transition-[width] duration-150 ${
                item.status === "uploading" ? "bg-[var(--color-brand-500)]" : "bg-[var(--color-ok)]"
              }`}
              style={{ width: `${item.status === "done" ? 100 : item.progress}%` }}
            />
          </div>
          {item.status === "processing" ? (
            <p className="mt-1.5 text-[0.75rem] text-[var(--muted)]">
              {t("cap.upload.processingNote", { stage: t(`cap.upload.stage.${stage}` as TKey) })}
            </p>
          ) : null}
        </div>
      ) : null}

      {item.status === "failed" && item.error ? (
        <div role="alert" className="mt-3 rounded-xl bg-[var(--color-danger-soft)] px-3 py-2 text-[0.8125rem] leading-5 text-[var(--color-danger)]">
          <p>{item.error}</p>
          <div className="mt-2 flex flex-wrap gap-2">
            {item.topup ? (
              <ButtonLink href="/settings?tab=billing" size="sm" variant="secondary">
                {t("cap.common.addHours")}
              </ButtonLink>
            ) : null}
            {!item.sessionId || item.topup ? (
              <Button size="sm" variant="ghost" onClick={onRetry}>
                {t("cap.common.tryAgain")}
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}
    </li>
  );
}
