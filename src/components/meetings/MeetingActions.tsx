"use client";

import { useEffect, useState } from "react";
import { Modal } from "@/components/ui/Modal";
import { Button } from "@/components/ui/Button";
import { Spinner } from "@/components/ui/Spinner";
import { formatClock, formatLongDateTime } from "@/lib/format";
import { useT } from "@/lib/i18n/client";
import type { TKey } from "@/lib/i18n/translate";
import { ApiError, api } from "@/lib/store";
import { lengthLabel, templateLabel } from "./detail";
import { SharingDialog } from "@/components/share/ShareDialog";

/**
 * The meeting workspace's actions. FR-MTG-004/005/007, FR-SUM-004/005/007,
 * FR-SUM-014, FR-ASR-013.
 *
 * Every dialog here is mounted by the page for its whole life and opened by a
 * prop, so each re-seeds its fields on the closed→open transition — the
 * "adjust state during render" pattern — rather than showing whatever the last
 * opening left behind.
 */

function useReseed(open: boolean, seed: () => void) {
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) seed();
  }
}

function errorKey(err: unknown, fallback: TKey): TKey {
  if (err instanceof ApiError) {
    if (err.status === 403) return "mtg.share.errForbidden";
    if (err.status === 422) {
      if (err.meta?.code === "view_level") return "mtg.share.errClipView";
      return err.meta?.field === "mode" ? "mtg.share.errClipLink" : "mtg.share.errInvalid";
    }
  }
  return fallback;
}

/* ---------------------------------------------------------------------------
 * Share and clip
 * ------------------------------------------------------------------------- */

interface ShareRow {
  id: string;
  grantee_email: string | null;
  is_link: boolean;
  range_start_ms: number | null;
  range_end_ms: number | null;
  title: string | null;
  expires_at: string | null;
  clip_status: "pending" | "ready" | "failed" | null;
}

const EXPIRY: { hours: number; label: TKey }[] = [
  { hours: 24, label: "mtg.share.expiry24" },
  { hours: 72, label: "mtg.share.expiry72" },
  { hours: 168, label: "mtg.share.expiry168" },
  { hours: 720, label: "mtg.share.expiry720" },
];

interface ShareResult {
  url: string;
  mode: "person" | "link";
  expires_at: string | null;
  clip_status: string | null;
  /** A person share: false when the address has no account yet, so nobody was told. */
  notified?: boolean;
}

const CLIP_STATUS: Record<string, TKey> = {
  pending: "mtg.share.clipPending",
  ready: "mtg.share.clipReady",
  failed: "mtg.share.clipFailed",
};

/**
 * Share (components/share/ShareDialog.tsx: people, general access, what
 * viewers see, embed) or, with `clip`, cut a clip. Both are mounted for the
 * page's life so each re-seeds on its own opening.
 */
export function ShareDialog({
  open,
  clip,
  preset,
  ...rest
}: {
  open: boolean;
  onClose: () => void;
  sessionId: string;
  sessionTitle: string;
  /** A clip: a real excerpt of the recording and its text (FR-MTG-007), shared by link. */
  clip: boolean;
  utterances: { id: string; startMs: number; endMs: number; text: string }[];
  /** "Share with the team" from the meetings list: workspace access offered first. */
  preset?: "workspace";
}) {
  return (
    <>
      <ClipDialog {...rest} open={open && clip} clip />
      <SharingDialog
        open={open && !clip}
        onClose={rest.onClose}
        sessionId={rest.sessionId}
        sessionTitle={rest.sessionTitle}
        preset={preset}
      />
    </>
  );
}

function ClipDialog({
  open,
  onClose,
  sessionId,
  sessionTitle,
  clip,
  utterances,
}: {
  open: boolean;
  onClose: () => void;
  sessionId: string;
  sessionTitle: string;
  clip: boolean;
  utterances: { id: string; startMs: number; endMs: number; text: string }[];
}) {
  const t = useT();
  const [mode, setMode] = useState<"person" | "link">("person");
  const [email, setEmail] = useState("");
  const [hours, setHours] = useState(72);
  const [startId, setStartId] = useState("");
  const [endId, setEndId] = useState("");
  const [clipTitle, setClipTitle] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<ShareResult | null>(null);
  const [shares, setShares] = useState<ShareRow[]>([]);
  const [copied, setCopied] = useState(false);

  useReseed(open, () => {
    setMode(clip ? "link" : "person");
    setEmail("");
    setHours(72);
    setResult(null);
    setError(null);
    setCopied(false);
    setClipTitle("");
    setStartId(utterances[0]?.id ?? "");
    setEndId(utterances[Math.min(utterances.length - 1, 4)]?.id ?? "");
  });

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    api<{ data: ShareRow[] }>(`/sessions/${sessionId}/shares`)
      .then((r) => !cancelled && setShares(r.data))
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [open, sessionId, result]);

  const range = (() => {
    if (!clip) return null;
    const a = utterances.find((u) => u.id === startId);
    const b = utterances.find((u) => u.id === endId);
    if (!a || !b) return null;
    const start = Math.min(a.startMs, b.startMs);
    const end = Math.max(a.endMs, b.endMs);
    return end > start ? { start, end } : null;
  })();

  const effectiveMode = clip ? "link" : mode;
  const canSubmit =
    !busy && (effectiveMode === "link" || /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email.trim())) && (!clip || !!range);

  async function submit() {
    setBusy(true);
    setError(null);
    try {
      const res = await api<ShareResult>(
        `/sessions/${sessionId}/share`,
        {
          method: "POST",
          json: {
            mode: effectiveMode,
            ...(effectiveMode === "person" ? { grantee_email: email.trim() } : { expires_in_hours: hours }),
            ...(range
              ? {
                  range_start_ms: range.start,
                  range_end_ms: range.end,
                  ...(clipTitle.trim() ? { title: clipTitle.trim() } : {}),
                }
              : {}),
          },
        },
      );
      setResult(res);
    } catch (err) {
      setError(t(errorKey(err, "mtg.share.failed")));
    } finally {
      setBusy(false);
    }
  }

  async function revoke(id: string) {
    try {
      await api(`/shares/${id}`, { method: "DELETE" });
      setShares((s) => s.filter((x) => x.id !== id));
    } catch (err) {
      setError(t(errorKey(err, "mtg.share.revokeFailed")));
    }
  }

  async function copy(url: string) {
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={clip ? t("mtg.share.titleClip") : t("mtg.share.title")}
      subtitle={sessionTitle}
      width="lg"
      footer={
        result ? (
          <div className="flex justify-end">
            <Button onClick={onClose}>{t("common.close")}</Button>
          </div>
        ) : (
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={onClose}>
              {t("common.cancel")}
            </Button>
            <Button onClick={submit} disabled={!canSubmit}>
              {busy
                ? t("mtg.share.creating")
                : effectiveMode === "link"
                  ? t("mtg.share.createLink")
                  : t("mtg.common.share")}
            </Button>
          </div>
        )
      }
    >
      {result ? (
        <div className="space-y-3">
          <p className="text-[0.875rem] text-[var(--ink-2)]">
            {result.mode === "link"
              ? t("mtg.share.linkReady", {
                  // A deadline keeps its full date and its clock: "today" would
                  // go stale on a page left open, and the hour matters.
                  until: result.expires_at ? formatLongDateTime(result.expires_at, t.locale) : t("mtg.share.untilRevoked"),
                })
              : result.notified === false
                ? t("mtg.share.sharedWithNoAccount", { email: email.trim() })
                : t("mtg.share.sharedWith", { email: email.trim() })}
          </p>
          {result.clip_status === "pending" ? (
            <p role="status" className="inline-flex items-center gap-2 text-[0.8125rem] text-[var(--muted)]">
              <Spinner size={12} /> {t("mtg.share.clipCutting")}
            </p>
          ) : null}
          <div className="flex items-center gap-2">
            <input
              readOnly
              value={result.url}
              dir="ltr"
              className="field h-10 flex-1 text-[0.8125rem]"
              aria-label={t("mtg.share.linkLabel")}
            />
            <Button variant="secondary" onClick={() => copy(result.url)}>
              {copied ? t("mtg.common.copied") : t("mtg.common.copy")}
            </Button>
          </div>
          {/* FR-MTG-005: by email, by link, or pushed to WhatsApp. */}
          <div className="flex flex-wrap gap-2 text-[0.8125rem]">
            <a
              className="font-bold text-[var(--accent-brand-strong)] hover:underline"
              href={`https://wa.me/?text=${encodeURIComponent(`${sessionTitle}\n${result.url}`)}`}
              target="_blank"
              rel="noopener noreferrer"
            >
              {t("mtg.share.whatsapp")}
            </a>
            <span className="text-[var(--faint)]">·</span>
            <a
              className="font-bold text-[var(--accent-brand-strong)] hover:underline"
              href={`mailto:?subject=${encodeURIComponent(sessionTitle)}&body=${encodeURIComponent(result.url)}`}
            >
              {t("mtg.share.email")}
            </a>
          </div>
        </div>
      ) : (
        <div className="space-y-4">
          {clip ? (
            <p className="rounded-xl bg-[var(--tint-brand)] px-3 py-2 text-[0.8125rem] leading-5 text-[var(--ink-2)]">
              {t("mtg.share.clipExplain")}
            </p>
          ) : (
            <div role="radiogroup" aria-label={t("mtg.share.kind")} className="grid gap-2 sm:grid-cols-2">
              {(
                [
                  ["person", "mtg.share.person", "mtg.share.personHint"],
                  ["link", "mtg.share.publicLink", "mtg.share.publicLinkHint"],
                ] as const
              ).map(([v, label, hint]) => (
                <button
                  key={v}
                  type="button"
                  role="radio"
                  aria-checked={mode === v}
                  onClick={() => setMode(v)}
                  className={`rounded-xl border p-3 text-start transition ${
                    mode === v
                      ? "border-[var(--color-brand-400)] bg-[var(--tint-brand)]"
                      : "border-[var(--line-strong)] hover:border-[var(--color-brand-300)]"
                  }`}
                >
                  <div className="text-[0.875rem] font-bold text-[var(--ink)]">{t(label)}</div>
                  <p className="mt-0.5 text-[0.75rem] leading-5 text-[var(--muted)]">{t(hint)}</p>
                </button>
              ))}
            </div>
          )}

          {effectiveMode === "person" ? (
            <label className="block">
              <span className="mb-1 block text-[0.8125rem] font-medium text-[var(--ink-2)]">{t("mtg.share.emailLabel")}</span>
              <input
                type="email"
                dir="ltr"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                className="field h-10 text-[0.875rem]"
                placeholder="name@company.com"
              />
            </label>
          ) : (
            <div>
              <span className="mb-1 block text-[0.8125rem] font-medium text-[var(--ink-2)]">{t("mtg.share.expiryLabel")}</span>
              <div className="flex flex-wrap gap-1.5">
                {EXPIRY.map((e) => (
                  <button
                    key={e.hours}
                    type="button"
                    aria-pressed={hours === e.hours}
                    onClick={() => setHours(e.hours)}
                    className={`rounded-full border px-3 py-1 text-[0.75rem] transition ${
                      hours === e.hours
                        ? "border-[var(--color-brand-400)] bg-[var(--tint-brand)] text-[var(--accent-brand-strong)]"
                        : "border-[var(--line-strong)] text-[var(--ink-2)]"
                    }`}
                  >
                    {t(e.label)}
                  </button>
                ))}
              </div>
            </div>
          )}

          {clip ? (
            <fieldset className="space-y-2">
              <legend className="mb-1 text-[0.8125rem] font-medium text-[var(--ink-2)]">{t("mtg.share.range")}</legend>
              {(
                [
                  ["mtg.share.startsAt", startId, setStartId],
                  ["mtg.share.endsAt", endId, setEndId],
                ] as const
              ).map(([label, value, set]) => (
                <label key={label} className="flex items-center gap-2 text-[0.8125rem]">
                  <span className="w-16 shrink-0 text-[var(--muted)]">{t(label)}</span>
                  <select value={value} onChange={(e) => set(e.target.value)} className="field h-9 flex-1 text-[0.8125rem]">
                    {utterances.map((u) => (
                      <option key={u.id} value={u.id}>
                        {formatClock(u.startMs)} · {u.text.slice(0, 60)}
                      </option>
                    ))}
                  </select>
                </label>
              ))}
              {range ? (
                <p className="text-[0.75rem] text-[var(--muted)]">
                  {t.rich("mtg.share.clipLength", { length: <bdi dir="ltr">{formatClock(range.end - range.start)}</bdi> })}
                </p>
              ) : null}
              <input
                value={clipTitle}
                onChange={(e) => setClipTitle(e.target.value)}
                className="field h-9 text-[0.8125rem]"
                placeholder={t("mtg.share.clipTitlePlaceholder")}
                aria-label={t("mtg.share.clipTitleLabel")}
              />
            </fieldset>
          ) : null}

          {error ? (
            <p role="alert" className="text-[0.8125rem] text-[var(--color-danger)]">
              {error}
            </p>
          ) : null}

          {shares.length > 0 ? (
            <div className="border-t border-[var(--line)] pt-3">
              <h3 className="mb-1.5 text-[0.8125rem] font-bold text-[var(--muted)]">{t("mtg.share.active")}</h3>
              <ul className="space-y-1.5">
                {shares.map((s) => (
                  <li key={s.id} className="flex items-center gap-2 text-[0.8125rem] text-[var(--ink-2)]">
                    <span className="min-w-0 flex-1 truncate">
                      {s.is_link ? t("mtg.share.publicRow") : <bdi>{s.grantee_email}</bdi>}
                      {s.range_start_ms !== null
                        ? `${t("mtg.share.clipRow")}${
                            s.clip_status && CLIP_STATUS[s.clip_status] ? ` (${t(CLIP_STATUS[s.clip_status])})` : ""
                          }`
                        : ""}
                      {s.expires_at ? t("mtg.share.untilRow", { date: formatLongDateTime(s.expires_at, t.locale) }) : ""}
                    </span>
                    <button
                      type="button"
                      onClick={() => revoke(s.id)}
                      className="shrink-0 text-[0.75rem] font-bold text-[var(--color-danger)] hover:underline"
                    >
                      {t("mtg.share.revoke")}
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </div>
      )}
    </Modal>
  );
}

/* ---------------------------------------------------------------------------
 * Export. FR-MTG-004, FR-SUM-014
 * ------------------------------------------------------------------------- */

type ExportFormat = "pdf" | "docx" | "txt" | "srt" | "vtt";

/** Latin-only format names are shown as they are; the rest are translated. */
const FORMATS: { v: ExportFormat; label: TKey | null; text?: string; hint: TKey }[] = [
  { v: "pdf", label: null, text: "PDF", hint: "mtg.exportDialog.pdfHint" },
  { v: "docx", label: null, text: "Word (DOCX)", hint: "mtg.exportDialog.docxHint" },
  { v: "txt", label: "mtg.exportDialog.txt", hint: "mtg.exportDialog.txtHint" },
  { v: "srt", label: "mtg.exportDialog.srt", hint: "mtg.exportDialog.srtHint" },
  { v: "vtt", label: "mtg.exportDialog.vtt", hint: "mtg.exportDialog.vttHint" },
];

export function ExportDialog({
  open,
  onClose,
  sessionId,
  canDownload = false,
}: {
  open: boolean;
  onClose: () => void;
  sessionId: string;
  canDownload?: boolean;
}) {
  const t = useT();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useReseed(open, () => {
    setBusy(null);
    setError(null);
  });

  async function run(format: ExportFormat) {
    // PDF is laid out by the browser from a print page: it renders Hebrew
    // right-to-left correctly, which a server-side PDF library does not.
    if (format === "pdf") {
      window.open(`/meetings/${sessionId}/print`, "_blank", "noopener");
      onClose();
      return;
    }
    setBusy(format);
    setError(null);
    try {
      const job = await api<{ export_id: string }>(`/sessions/${sessionId}/export`, {
        method: "POST",
        json: { format },
      });
      for (let i = 0; i < 40; i++) {
        await new Promise((r) => setTimeout(r, 1500));
        const s = await api<{ status: string; url: string | null; error_code: string | null }>(
          `/exports/${job.export_id}`,
        );
        if (s.status === "ready" && s.url) {
          window.location.href = s.url;
          onClose();
          return;
        }
        if (s.status === "failed") throw new Error(s.error_code ?? "failed");
      }
      throw new Error("timeout");
    } catch {
      setError(t("mtg.exportDialog.failed"));
    } finally {
      setBusy(null);
    }
  }

  const row =
    "flex w-full items-center gap-3 rounded-xl border border-[var(--line-strong)] px-4 py-3 text-start transition hover:border-[var(--color-brand-300)] disabled:opacity-60";

  return (
    <Modal open={open} onClose={onClose} title={t("mtg.exportDialog.title")} subtitle={t("mtg.exportDialog.subtitle")} width="lg">
      <h3 className="mb-2 text-[0.8125rem] font-bold text-[var(--muted)]">{t("mtg.exportDialog.summaryAndTranscript")}</h3>
      <ul className="grid gap-2 sm:grid-cols-2">
        {FORMATS.map((f) => (
          <li key={f.v}>
            <button type="button" onClick={() => run(f.v)} disabled={busy !== null} className={row}>
              <span className="min-w-0 flex-1">
                <span className="block text-[0.875rem] font-bold text-[var(--ink)]">{f.label ? t(f.label) : f.text}</span>
                <span className="block text-[0.75rem] text-[var(--muted)]">{t(f.hint)}</span>
              </span>
              {busy === f.v ? <Spinner size={16} /> : null}
            </button>
          </li>
        ))}
      </ul>

      <h3 className="mb-2 mt-5 text-[0.8125rem] font-bold text-[var(--muted)]">{t("mtg.exportDialog.recordingAndTasks")}</h3>
      <ul className="grid gap-2 sm:grid-cols-2">
        <li>
          {canDownload ? (
            <a href={`/api/v1/sessions/${sessionId}/audio`} download className={row}>
              <span className="min-w-0 flex-1">
                <span className="block text-[0.875rem] font-bold text-[var(--ink)]">{t("mtg.exportDialog.original")}</span>
                <span className="block text-[0.75rem] text-[var(--muted)]">{t("mtg.exportDialog.originalHint")}</span>
              </span>
            </a>
          ) : (
            <div className={`${row} opacity-60`} aria-disabled="true">
              <span className="min-w-0 flex-1">
                <span className="block text-[0.875rem] font-bold text-[var(--ink)]">{t("mtg.exportDialog.original")}</span>
                <span className="block text-[0.75rem] text-[var(--muted)]">{t("mtg.exportDialog.noOriginal")}</span>
              </span>
            </div>
          )}
        </li>
        <li>
          <a href={`/api/v1/sessions/${sessionId}/action-items/export?format=csv`} download className={row}>
            <span className="min-w-0 flex-1">
              <span className="block text-[0.875rem] font-bold text-[var(--ink)]">{t("mtg.exportDialog.tasksCsv")}</span>
              <span className="block text-[0.75rem] text-[var(--muted)]">{t("mtg.exportDialog.tasksCsvHint")}</span>
            </span>
          </a>
        </li>
        <li>
          <a href={`/api/v1/sessions/${sessionId}/action-items/export?format=ics`} download className={row}>
            <span className="min-w-0 flex-1">
              <span className="block text-[0.875rem] font-bold text-[var(--ink)]">{t("mtg.exportDialog.tasksIcs")}</span>
              <span className="block text-[0.75rem] text-[var(--muted)]">{t("mtg.exportDialog.tasksIcsHint")}</span>
            </span>
          </a>
        </li>
      </ul>
      {error ? (
        <p role="alert" className="mt-3 text-[0.8125rem] text-[var(--color-danger)]">
          {error}
        </p>
      ) : null}
    </Modal>
  );
}

/* ---------------------------------------------------------------------------
 * Delete
 * ------------------------------------------------------------------------- */

export function ConfirmDeleteDialog({
  open,
  onClose,
  onConfirm,
  busy,
  title,
}: {
  open: boolean;
  onClose: () => void;
  onConfirm: () => void;
  busy: boolean;
  title: string;
}) {
  const t = useT();
  return (
    <Modal
      open={open}
      onClose={onClose}
      title={t("mtg.deleteDialog.title")}
      subtitle={title}
      footer={
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <button
            type="button"
            onClick={onConfirm}
            disabled={busy}
            className="inline-flex h-10 items-center rounded-xl bg-[var(--color-danger-solid)] px-4 text-[0.875rem] font-bold text-white transition hover:opacity-90 disabled:opacity-60"
          >
            {busy ? t("mtg.deleteDialog.deleting") : t("mtg.common.deletePermanently")}
          </button>
        </div>
      }
    >
      {/* FR-MTG-006: deletion with confirmation, destroying media, transcript, summary and embeddings. */}
      <p className="text-[0.875rem] leading-6 text-[var(--ink-2)]">{t("mtg.deleteDialog.body")}</p>
    </Modal>
  );
}

/* ---------------------------------------------------------------------------
 * Regenerate summary. FR-SUM-004/005/007
 * ------------------------------------------------------------------------- */

const TEMPLATES = ["auto", "general", "sales", "interview", "one_to_one", "standup", "support"];
const LENGTHS = ["auto", "brief", "standard", "detailed"];

export function RegenerateDialog({
  open,
  onClose,
  onConfirm,
  busy,
  edited = false,
}: {
  open: boolean;
  onClose: () => void;
  onConfirm: (template: string, length: string) => void;
  busy: boolean;
  /** The current summary was edited or chosen by hand — it stays primary. */
  edited?: boolean;
}) {
  const t = useT();
  const [template, setTemplate] = useState("auto");
  const [length, setLength] = useState("auto");
  useReseed(open, () => {
    setTemplate("auto");
    setLength("auto");
  });

  const choice = (value: string, current: string, set: (v: string) => void, label: string) => (
    <button
      key={value}
      type="button"
      role="radio"
      aria-checked={current === value}
      onClick={() => set(value)}
      className={`rounded-xl border px-3 py-2.5 text-[0.8125rem] font-medium transition ${
        current === value
          ? "border-[var(--color-brand-400)] bg-[var(--tint-brand)] text-[var(--accent-brand-strong)]"
          : "border-[var(--line-strong)] text-[var(--ink-2)] hover:border-[var(--color-brand-300)]"
      }`}
    >
      {label}
    </button>
  );

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={t("mtg.regenerate.title")}
      subtitle={t("mtg.regenerate.subtitle")}
      footer={
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button onClick={() => onConfirm(template, length)} disabled={busy}>
            {busy ? t("mtg.regenerate.starting") : t("mtg.summary.regenerate")}
          </Button>
        </div>
      }
    >
      {/* FR-SUM-005: templates by meeting type, each with its own sections. */}
      <h3 className="mb-2 text-[0.8125rem] font-bold text-[var(--muted)]">{t("mtg.regenerate.template")}</h3>
      <div role="radiogroup" aria-label={t("mtg.regenerate.templateLabel")} className="grid gap-2 sm:grid-cols-4">
        {TEMPLATES.map((key) => choice(key, template, setTemplate, templateLabel(key, t.locale)))}
      </div>
      {template === "auto" ? (
        <p className="mt-1.5 text-[0.75rem] text-[var(--muted)]">{t("mtg.regenerate.autoHint")}</p>
      ) : null}
      {/* FR-SUM-007 */}
      <h3 className="mb-2 mt-4 text-[0.8125rem] font-bold text-[var(--muted)]">{t("mtg.regenerate.length")}</h3>
      <div role="radiogroup" aria-label={t("mtg.regenerate.lengthLabel")} className="grid gap-2 sm:grid-cols-4">
        {LENGTHS.map((key) => choice(key, length, setLength, lengthLabel(key, t.locale)))}
      </div>
      <p className="mt-3 text-[0.75rem] leading-5 text-[var(--muted)]">
        {t("mtg.regenerate.historyNote")}
        {edited ? t("mtg.regenerate.editedNote") : ""}
      </p>
    </Modal>
  );
}

/* ---------------------------------------------------------------------------
 * Rename a speaker. FR-ASR-013
 * ------------------------------------------------------------------------- */

export function RenameSpeakerDialog<P extends { id: string; displayName: string }>({
  participant,
  onClose,
  onSave,
}: {
  participant: P | null;
  onClose: () => void;
  onSave: (p: P, name: string) => void;
}) {
  const t = useT();
  const open = participant !== null;
  const [name, setName] = useState("");
  useReseed(open, () => setName(participant?.displayName ?? ""));

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={t("mtg.rename.title")}
      subtitle={t("mtg.rename.subtitle")}
      width="sm"
      footer={
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button onClick={() => participant && onSave(participant, name)} disabled={!name.trim()}>
            {t("common.save")}
          </Button>
        </div>
      }
    >
      <input
        autoFocus
        value={name}
        onChange={(e) => setName(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && participant && name.trim()) onSave(participant, name);
        }}
        className="field h-10 text-[0.875rem]"
        aria-label={t("mtg.rename.label")}
      />
    </Modal>
  );
}
