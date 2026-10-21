"use client";

import { AssistantRouteLoading } from "@/components/skeletons/routes";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import {
  Briefcase,
  Check,
  ChevronDown,
  CircleHelp,
  FileText,
  Globe,
  GraduationCap,
  Headphones,
  Heart,
  MessageSquareQuote,
  Shield,
  ShieldTick,
  Sparkles,
  Target,
  Trash2,
  Upload,
  User,
  Users,
  Zap,
} from "@/components/icons";
import { PageHeader } from "@/components/shell/PageHeader";
import { Pill, Textarea } from "@/components/ui/primitives";
import { Button } from "@/components/ui/Button";
import { Spinner } from "@/components/ui/Spinner";
import { brand } from "@/lib/brand";
import { formatBytes } from "@/lib/format";
import { useT, type Translator } from "@/lib/i18n/client";
import type { TKey } from "@/lib/i18n/translate";
import { api, ApiError, useStore } from "@/lib/store";
import { hasFeature, usePlans } from "@/lib/usePlans";

/**
 * The real-time assistant's configuration screen. FR-RTA-011–016, FR-RTA-020–024.
 *
 * Saves as you edit (debounced, with a visible saving / saved / error state —
 * FR-RTA-015), shows drafted context as a draft until confirmed (FR-RTA-014,
 * contract C5), previews a suggestion from the current settings (FR-RTA-011),
 * and manages the knowledge base with each document's indexing state.
 *
 * The layout is the reference screen's: meeting type, business context, goal,
 * speaking style and knowledge base, with the live preview beside them. The
 * suggestion cadence (FR-RTA-007), the privacy statement (FR-RTA-010) and the
 * plan note sit below the page, one quiet line each.
 */

/** Words: cap.assistant.types.<v>.label / .desc. */
const MEETING_TYPES = [
  { v: "general", icon: <Globe size={16} /> },
  { v: "sales", icon: <Briefcase size={16} /> },
  { v: "interviewee", icon: <User size={16} /> },
  { v: "interviewer", icon: <CircleHelp size={16} /> },
  { v: "negotiation", icon: <ShieldTick size={16} /> },
  { v: "support", icon: <Headphones size={16} /> },
  { v: "team", icon: <Users size={16} /> },
  { v: "custom", icon: <GraduationCap size={16} /> },
];

/** Words: cap.assistant.styles.<v>.label / .desc. */
const STYLES = [
  { v: "professional", icon: <Target size={16} /> },
  { v: "warm", icon: <Heart size={16} /> },
  { v: "assertive", icon: <Zap size={16} /> },
  { v: "empathetic", icon: <Shield size={16} /> },
];

/** FR-RTA-007: unprompted suggestions per five minutes. "Low" is the default. */
const CADENCES = [0, 3, 5, 8];

interface ProfileWire {
  meeting_type: string;
  custom_meeting_type: string | null;
  business_context: string;
  context_is_draft: boolean;
  objective: string;
  objective_is_draft: boolean;
  style: string;
  max_suggestions_per_5min: number;
}

interface DocWire {
  id: string;
  name?: string;
  filename: string;
  size?: number;
  bytes: number;
  format: string | null;
  approximate: boolean;
  index_status: "pending" | "indexed" | "failed";
  index_error: string | null;
}

interface Detail {
  profile: ProfileWire | null;
  documents: DocWire[];
  entitled: { assistant: boolean; live_interim: boolean; kb: boolean };
  can_manage_kb: boolean;
  limits: { kb_max_bytes: number; kb_extensions: string[] };
  capabilities: { retrieval: boolean; summarisation: boolean };
}

interface Form {
  meetingType: string;
  customMeetingType: string;
  businessContext: string;
  contextIsDraft: boolean;
  objective: string;
  objectiveIsDraft: boolean;
  style: string;
  cadence: number;
}

type SaveState = "idle" | "pending" | "saving" | "saved" | "error";

function formFrom(p: ProfileWire | null): Form {
  return {
    meetingType: p?.meeting_type ?? "general",
    customMeetingType: p?.custom_meeting_type ?? "",
    businessContext: p?.business_context ?? "",
    contextIsDraft: !!p?.context_is_draft,
    objective: p?.objective ?? "",
    objectiveIsDraft: !!p?.objective_is_draft,
    style: p?.style ?? "professional",
    cadence: p?.max_suggestions_per_5min ?? 3,
  };
}

export default function AssistantPage() {
  const t = useT();
  const { ready, set } = useStore();
  const { plans } = usePlans();
  const [detail, setDetail] = useState<Detail | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [form, setForm] = useState<Form | null>(null);
  const [saveState, setSaveState] = useState<SaveState>("idle");
  const [moreOpen, setMoreOpen] = useState(false);
  const pending = useRef<Record<string, unknown>>({});
  const timer = useRef<number | undefined>(undefined);
  const saving = useRef(false);

  const load = useCallback(async () => {
    try {
      const d = await api<Detail>("/assistant/profile");
      setDetail(d);
      setForm((prev) => prev ?? formFrom(d.profile));
      setLoadError(false);
    } catch {
      setLoadError(true);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const applyServer = useCallback(
    (row: ProfileWire) => {
      // The draft flags are the server's to decide (C5); text typed while the
      // request was in flight stays as it is on screen.
      setForm((f) => (f ? { ...f, contextIsDraft: row.context_is_draft, objectiveIsDraft: row.objective_is_draft } : f));
      set("assistant", {
        meetingType: row.meeting_type,
        businessContext: row.business_context,
        contextIsDraft: row.context_is_draft,
        objective: row.objective,
        objectiveIsDraft: row.objective_is_draft,
        style: row.style,
        maxSuggestionsPer5Min: row.max_suggestions_per_5min,
      });
    },
    [set],
  );

  const flush = useCallback(async () => {
    window.clearTimeout(timer.current);
    if (saving.current) {
      timer.current = window.setTimeout(() => void flush(), 300);
      return;
    }
    const body = pending.current;
    if (!Object.keys(body).length) return;
    pending.current = {};
    saving.current = true;
    setSaveState("saving");
    try {
      applyServer(await api<ProfileWire>("/assistant/profile", { method: "PUT", json: body }));
      setSaveState(Object.keys(pending.current).length ? "pending" : "saved");
    } catch {
      // Kept for the retry; anything typed since is newer and wins.
      pending.current = { ...body, ...pending.current };
      setSaveState("error");
    } finally {
      saving.current = false;
    }
  }, [applyServer]);

  /** FR-RTA-015: one save per pause in typing, not one per keystroke. */
  const edit = useCallback(
    (patch: Partial<Form>, wire: Record<string, unknown>, delayMs = 800) => {
      setForm((f) => (f ? { ...f, ...patch } : f));
      pending.current = { ...pending.current, ...wire };
      setSaveState("pending");
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => void flush(), delayMs);
    },
    [flush],
  );

  // Leaving the page mid-debounce still saves.
  useEffect(
    () => () => {
      window.clearTimeout(timer.current);
      if (Object.keys(pending.current).length) {
        void api("/assistant/profile", { method: "PUT", json: pending.current }).catch(() => {});
      }
    },
    [],
  );

  async function confirmField(field: "business_context" | "objective") {
    await flush();
    setSaveState("saving");
    try {
      applyServer(await api<ProfileWire>("/assistant/profile", { method: "PUT", json: { confirm: [field] } }));
      setSaveState("saved");
    } catch {
      setSaveState("error");
    }
  }

  if (!ready || (!detail && !loadError) || (detail && !form)) return <AssistantRouteLoading />;

  if (!detail || !form) {
    return (
      <>
        <PageHeader title={brand.name} subtitle={t("cap.assistant.tagline")} width="wide" showBack={false} />
        <main id="main" className="mx-auto max-w-5xl px-6 py-8">
          <div role="alert" className="surface p-6 text-[0.9rem] text-[var(--ink-2)]">
            <p>{t("cap.assistant.loadFailed")}</p>
            <Button size="sm" variant="secondary" className="mt-4" onClick={() => void load()}>
              {t("common.retry")}
            </Button>
          </div>
        </main>
      </>
    );
  }

  const assistantPlans = (plans ?? []).filter((p) => hasFeature(p, "assistant")).map((p) => p.display_name);

  return (
    <>
      {/* The reference screen tops the wide two-column page with the narrow band, like record and upload. */}
      <PageHeader title={brand.name} subtitle={t("cap.assistant.subtitle")} width="wide" showBack={false} />

      <main id="main" className="mx-auto max-w-5xl px-6 py-8">
        <section className="surface mb-6 space-y-3 p-5" aria-label={t("cap.assistant.quick.title")}>
          <h2 className="font-bold text-[var(--ink)]">{t("cap.assistant.quick.title")}</h2>
          <p className="text-[0.875rem] leading-6 text-[var(--ink-2)]">{t("cap.assistant.quick.body")}</p>
          <div className="flex flex-wrap gap-3 text-[0.875rem] font-semibold text-[var(--accent-brand)]">
            <a href="#assistant-instructions" className="underline underline-offset-4">{t("cap.assistant.quick.instructions")}</a>
            <a href="#assistant-knowledge" className="underline underline-offset-4">{t("cap.assistant.quick.files")}</a>
          </div>
          <p className="text-[0.75rem] leading-5 text-[var(--muted)]">{t("cap.assistant.quick.scope")}</p>
        </section>
        <div className="flex flex-col-reverse gap-8 lg:flex-row">
          <div className="min-w-0 flex-1 space-y-5">
            <Section
              icon={<Users size={17} />}
              title={t("cap.assistant.sections.type.title")}
              subtitle={t("cap.assistant.sections.type.subtitle")}
            >
              <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
                {MEETING_TYPES.map((m) => (
                  <Tile
                    key={m.v}
                    icon={m.icon}
                    title={t(`cap.assistant.types.${m.v}.label` as TKey)}
                    description={t(`cap.assistant.types.${m.v}.desc` as TKey)}
                    selected={form.meetingType === m.v}
                    check
                    onClick={() => edit({ meetingType: m.v }, { meeting_type: m.v }, 0)}
                  />
                ))}
              </div>
              {/* FR-RTA-012: "custom" is a free-text description, not a label. */}
              {form.meetingType === "custom" ? (
                <div className="mt-4 space-y-1.5">
                  <label htmlFor="custom-type" className="block text-[0.8125rem] font-medium text-[var(--ink-2)]">
                    {t("cap.assistant.customLabel")}
                  </label>
                  <input
                    id="custom-type"
                    className="field field-outline"
                    maxLength={120}
                    value={form.customMeetingType}
                    onChange={(e) => edit({ customMeetingType: e.target.value }, { custom_meeting_type: e.target.value })}
                    placeholder={t("cap.assistant.customPlaceholder")}
                  />
                </div>
              ) : null}
            </Section>

            <Section
              icon={<Briefcase size={17} />}
              title={t("cap.assistant.sections.context.title")}
              subtitle={t("cap.assistant.sections.context.subtitle")}
            >
              {form.contextIsDraft ? (
                <DraftBanner onConfirm={() => void confirmField("business_context")} />
              ) : null}
              <Textarea
                aria-label={t("cap.assistant.contextAria")}
                className="field-outline min-h-[7.25rem]"
                value={form.businessContext}
                maxLength={4000}
                onChange={(e) => edit({ businessContext: e.target.value }, { business_context: e.target.value })}
                placeholder={t("cap.assistant.contextPlaceholder")}
              />
              <p className="mt-4 flex items-center gap-1.5 text-[0.6875rem] text-[var(--muted)]">
                <Sparkles size={12} className="shrink-0 text-[var(--accent-brand)]" />
                {t("cap.assistant.contextTip")}
              </p>
            </Section>

            <Section
              id="assistant-instructions"
              icon={<Target size={17} />}
              title={t("cap.assistant.sections.objective.title")}
              subtitle={t("cap.assistant.sections.objective.subtitle")}
            >
              {form.objectiveIsDraft ? <DraftBanner onConfirm={() => void confirmField("objective")} /> : null}
              <Textarea
                aria-label={t("cap.assistant.objectiveAria")}
                className="field-outline min-h-32"
                value={form.objective}
                maxLength={2000}
                onChange={(e) => edit({ objective: e.target.value }, { objective: e.target.value })}
                placeholder={t("cap.assistant.objectivePlaceholder")}
              />
            </Section>

            <Section
              icon={<MessageSquareQuote size={17} />}
              title={t("cap.assistant.sections.style.title")}
              subtitle={t("cap.assistant.sections.style.subtitle")}
            >
              <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
                {STYLES.map((s) => (
                  <Tile
                    key={s.v}
                    icon={s.icon}
                    title={t(`cap.assistant.styles.${s.v}.label` as TKey)}
                    description={t(`cap.assistant.styles.${s.v}.desc` as TKey)}
                    selected={form.style === s.v}
                    onClick={() => edit({ style: s.v }, { style: s.v }, 0)}
                  />
                ))}
              </div>
            </Section>

            <div id="assistant-knowledge" className="scroll-mt-6">
              <KnowledgeBase detail={detail} setDetail={setDetail} />
            </div>

            <div className="flex items-center justify-between pt-2 text-[0.75rem]">
              <SaveStatus state={saveState} onRetry={() => void flush()} />
              <Link href="/dashboard" className="text-[0.875rem] font-medium text-[var(--ink)] hover:underline">
                {t("cap.common.backToDashboard")}
              </Link>
            </div>

            <div className="space-y-2 pb-4 text-[0.75rem] text-[var(--muted)]">
              {!detail.entitled.assistant ? (
                <p>
                  {assistantPlans.length
                    ? t.rich("cap.assistant.notInPlanWith", { plans: <bdi>{assistantPlans.join(", ")}</bdi> })
                    : t("cap.assistant.notInPlan")}{" "}
                  <Link href="/pricing" className="text-[var(--accent-brand)] underline">
                    {t("cap.common.comparePlans")}
                  </Link>
                </p>
              ) : null}
              <button
                type="button"
                onClick={() => setMoreOpen((v) => !v)}
                aria-expanded={moreOpen}
                aria-controls="assistant-more"
                className="inline-flex items-center gap-1 rounded transition hover:text-[var(--ink)] focus-visible:outline-2 focus-visible:outline-[var(--color-brand-500)]"
              >
                {t("cap.assistant.advanced")}
                <ChevronDown size={12} className={`transition-transform ${moreOpen ? "rotate-180" : ""}`} />
              </button>
              {moreOpen ? (
                <div id="assistant-more" className="surface space-y-5 p-6 text-[var(--ink-2)] animate-fade-up">
                  <div>
                    <h2 className="text-[0.875rem] font-bold text-[var(--ink)]">{t("cap.assistant.sections.cadence.title")}</h2>
                    <p className="mt-0.5 text-[0.75rem] leading-5 text-[var(--muted)]">
                      {t("cap.assistant.sections.cadence.subtitle")}
                    </p>
                    <div role="radiogroup" aria-label={t("cap.assistant.cadenceAria")} className="mt-3 grid gap-2 sm:grid-cols-2">
                      {CADENCES.map((c) => {
                        const selected = form.cadence === c;
                        return (
                          <button
                            key={c}
                            type="button"
                            role="radio"
                            aria-checked={selected}
                            onClick={() => edit({ cadence: c }, { max_suggestions_per_5min: c }, 0)}
                            className={`rounded-xl border p-3 text-start transition focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--color-brand-500)] ${
                              selected
                                ? "border-[var(--color-brand-400)] bg-[var(--tint-brand)]"
                                : "border-[var(--line)] bg-[var(--surface)] hover:border-[var(--color-brand-200)]"
                            }`}
                          >
                            <span className="block text-[0.8125rem] font-bold text-[var(--ink)]">
                              {t(`cap.assistant.cadences.c${c}.label` as TKey)}
                            </span>
                            <span className="block text-[0.75rem] text-[var(--muted)]">
                              {t(`cap.assistant.cadences.c${c}.desc` as TKey)}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                    <p className="mt-2 text-[0.75rem] text-[var(--muted)]">
                      {!CADENCES.includes(form.cadence)
                        ? t.rich("cap.assistant.cadenceCurrent", { n: <bdi>{form.cadence}</bdi> })
                        : form.cadence === 0
                          ? t("cap.assistant.preview.manualOnly")
                          : t("cap.assistant.preview.cadence", { n: form.cadence })}
                    </p>
                  </div>

                  {/* FR-RTA-010 */}
                  <div className="border-t border-[var(--line)] pt-4">
                    <h2 className="flex items-center gap-1.5 text-[0.875rem] font-bold text-[var(--ink)]">
                      <Shield size={14} className="text-[var(--accent-brand)]" />
                      {t("cap.assistant.sections.privacy.title")}
                    </h2>
                    <p className="mt-1 text-[0.8125rem] leading-6">{t("cap.assistant.sections.privacy.body")}</p>
                  </div>
                </div>
              ) : null}
            </div>
          </div>

          <aside className="lg:w-[20rem] lg:shrink-0">
            <Preview form={form} entitled={detail.entitled.assistant} canGenerate={detail.capabilities.summarisation} />
          </aside>
        </div>
      </main>
    </>
  );
}

function SaveStatus({ state, onRetry }: { state: SaveState; onRetry: () => void }) {
  const t = useT();
  return (
    <span role="status" aria-live="polite" className="flex items-center gap-2 text-[var(--muted)]">
      {state === "pending" || state === "saving" ? (
        <>
          <Spinner size={12} /> {t("common.saving")}
        </>
      ) : state === "saved" ? (
        <span className="text-[var(--color-ok)]">{t("common.saved")}</span>
      ) : state === "error" ? (
        <span className="text-[var(--color-danger)]">
          {t("cap.assistant.save.failed")}{" "}
          <button type="button" onClick={onRetry} className="underline">
            {t("common.retry")}
          </button>
        </span>
      ) : (
        t("cap.assistant.save.auto")
      )}
    </span>
  );
}

/** FR-RTA-014: drafted text is labelled, and unused until confirmed. */
function DraftBanner({ onConfirm }: { onConfirm: () => void }) {
  const t = useT();
  return (
    <div className="mb-3 flex flex-wrap items-start gap-3 rounded-xl border border-[var(--color-warn)]/30 bg-[var(--color-warn-soft)] p-3">
      <Sparkles size={16} className="mt-0.5 shrink-0 text-[var(--color-warn)]" />
      <p className="min-w-0 flex-1 text-[0.8125rem] leading-5 text-[var(--color-warn)]">
        <strong className="font-bold">{t("cap.assistant.draft.label")}</strong> {t("cap.assistant.draft.body")}
      </p>
      <Button size="sm" onClick={onConfirm}>
        {t("cap.assistant.draft.confirm")}
      </Button>
    </div>
  );
}

/**
 * A selectable tile — meeting type or speaking style. The meeting type marks
 * its choice with a check in the corner; the style with the frame alone.
 */
function Tile({
  icon,
  title,
  description,
  selected,
  check = false,
  onClick,
}: {
  icon: ReactNode;
  title: string;
  description: string;
  selected: boolean;
  check?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={selected}
      className={`relative flex min-h-[6.25rem] flex-col items-center justify-center gap-1.5 rounded-xl border px-2.5 py-3 text-center transition focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-brand-500)] ${
        selected
          ? "border-[var(--color-brand-400)] bg-[var(--tint-brand)] shadow-[0_0_0_3px_var(--tint-brand-strong)]"
          : "border-[var(--line)] bg-[var(--surface)] hover:border-[var(--color-brand-200)]"
      }`}
    >
      {selected && check ? (
        <Check size={18} variant="Bold" className="absolute end-2 top-2 text-[var(--accent-brand)]" />
      ) : null}
      <span className={selected ? "text-[var(--accent-brand)]" : "text-[var(--muted)]"}>{icon}</span>
      <span className="text-[0.875rem] font-bold text-[var(--ink)]">{title}</span>
      <span className="text-[0.6875rem] leading-4 text-[var(--muted)]">{description}</span>
    </button>
  );
}

// ---------------------------------------------------------------------------
// Knowledge base. FR-RTA-020–024
// ---------------------------------------------------------------------------
function kbErrorText(err: unknown, maxBytes: number, t: Translator): string {
  if (!(err instanceof ApiError)) return t("cap.assistant.kb.errors.network");
  if (err.code === "payload_too_large") return t("cap.assistant.kb.errors.tooLarge", { max: formatBytes(maxBytes) });
  if (err.code === "unsupported_media_type") return t("cap.assistant.kb.errors.badType");
  if (err.code === "plan_required") return t("cap.assistant.kb.notInPlan");
  if (err.code === "forbidden") return t("cap.assistant.kb.errors.forbidden");
  if (err.meta.code === "file_empty") return t("cap.assistant.kb.errors.empty");
  return t("cap.assistant.kb.errors.failed");
}

/**
 * The formats the drop area names, in the reference screen's order. Every
 * extension the server accepts (limits.kb_extensions — MD, TSV, JSON, DOCX as
 * well) can still be chosen and dropped; the line names the common four.
 */
const KB_NAMED = ["csv", "txt", "doc", "pdf"];

function indexErrorText(error: string, t: Translator): string {
  return /no extractable text/i.test(error) ? t("cap.assistant.kb.errors.noText") : t("cap.assistant.kb.errors.indexFailed");
}

function KnowledgeBase({
  detail,
  setDetail,
}: {
  detail: Detail;
  setDetail: (fn: (d: Detail | null) => Detail | null) => void;
}) {
  const t = useT();
  const { set } = useStore();
  const { plans } = usePlans();
  const input = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);
  const [kbError, setKbError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const docs = detail.documents;
  const exts = detail.limits.kb_extensions;
  const named = KB_NAMED.filter((e) => exts.includes(e));
  const shownExts = named.length ? named : exts;
  const pendingCount = docs.filter((d) => d.index_status === "pending").length;

  // The store's list is what other screens read.
  useEffect(() => {
    set(
      "kbFiles",
      docs.map((d) => ({ id: d.id, name: d.name ?? d.filename, size: Number(d.size ?? d.bytes ?? 0) })),
    );
  }, [docs, set]);

  // Indexing runs in the background; follow it until every document settles.
  useEffect(() => {
    if (!pendingCount) return;
    const timer = window.setInterval(() => {
      void api<Detail>("/assistant/profile")
        .then((d) => setDetail((prev) => (prev ? { ...prev, documents: d.documents } : d)))
        .catch(() => {});
    }, 4_000);
    return () => window.clearInterval(timer);
  }, [pendingCount, setDetail]);

  async function upload(files: FileList | null) {
    const f = files?.[0];
    if (!f) return;
    const ext = f.name.split(".").pop()?.toLowerCase() ?? "";
    if (!exts.includes(ext)) {
      setKbError(t("cap.assistant.kb.errors.badTypeList", { list: exts.join(", ").toUpperCase() }));
      return;
    }
    if (f.size > detail.limits.kb_max_bytes) {
      setKbError(
        t("cap.assistant.kb.errors.tooHeavy", { size: formatBytes(f.size), max: formatBytes(detail.limits.kb_max_bytes) }),
      );
      return;
    }
    setKbError(null);
    setUploading(true);
    try {
      // Reserve, upload straight to storage, confirm: the file never passes
      // through an API function, whose request body a serverless host caps
      // (Vercel: 4.5 MB) below the knowledge base's own limit. §6.3
      const mime = f.type || "application/octet-stream";
      const slot = await api<{ document_id: string; upload_url: string; upload_headers: Record<string, string> }>(
        "/assistant/kb/upload",
        { method: "POST", json: { filename: f.name, bytes: f.size, mime } },
      );
      const put = await fetch(slot.upload_url, { method: "PUT", headers: slot.upload_headers, body: f });
      if (!put.ok) {
        throw new ApiError(put.status, put.status === 413 ? "payload_too_large" : "internal_error", "upload failed");
      }
      const doc = await api<DocWire>(`/assistant/kb/${encodeURIComponent(slot.document_id)}/complete`, {
        method: "POST",
        json: { filename: f.name, mime },
      });
      setDetail((d) => (d ? { ...d, documents: [doc, ...d.documents.filter((x) => x.id !== doc.id)] } : d));
    } catch (err) {
      setKbError(kbErrorText(err, detail.limits.kb_max_bytes, t));
    } finally {
      setUploading(false);
      if (input.current) input.current.value = "";
    }
  }

  async function remove(id: string) {
    setConfirmDelete(null);
    try {
      await api(`/assistant/kb/${encodeURIComponent(id)}`, { method: "DELETE" });
      setDetail((d) => (d ? { ...d, documents: d.documents.filter((x) => x.id !== id) } : d));
    } catch {
      setKbError(t("cap.assistant.kb.errors.deleteFailed"));
    }
  }

  const kbPlans = (plans ?? []).filter((p) => hasFeature(p, "kb")).map((p) => p.display_name);
  // The drop area stays as the reference shows it; when uploading is not
  // possible here — not in the plan, or not an admin — pressing it says why.
  const blocked = !detail.entitled.kb
    ? kbPlans.length
      ? t("cap.assistant.kb.notInPlanWith", { plans: kbPlans.join(", ") })
      : t("cap.assistant.kb.notInPlan")
    : !detail.can_manage_kb
      ? t("cap.assistant.kb.adminsOnly")
      : null;

  return (
    <Section icon={<FileText size={17} />} title={t("cap.assistant.kb.title")} subtitle={t("cap.assistant.kb.subtitle")}>
      {docs.length > 0 ? (
        <ul className="mb-3 divide-y divide-[var(--line)] overflow-hidden rounded-xl border border-[var(--line)]">
          {docs.map((d) => {
            const name = d.name ?? d.filename;
            return (
              <li key={d.id} className="px-3.5 py-2.5">
                <div className="flex items-center gap-3">
                  <FileText size={15} className="shrink-0 text-[var(--faint)]" />
                  <span className="min-w-0 flex-1 truncate text-[0.8125rem] text-[var(--ink)]" dir="auto">
                    {name}
                  </span>
                  <span className="shrink-0 text-[0.75rem] text-[var(--muted)]">
                    <bdi>{formatBytes(Number(d.size ?? d.bytes ?? 0))}</bdi>
                  </span>
                  {d.index_status === "indexed" ? (
                    <Pill tone="ok">{t("cap.assistant.kb.ready")}</Pill>
                  ) : d.index_status === "failed" ? (
                    <Pill tone="danger">{t("cap.assistant.kb.broken")}</Pill>
                  ) : (
                    <Pill tone="neutral">
                      <Spinner size={10} /> {t("cap.assistant.kb.indexing")}
                    </Pill>
                  )}
                  {detail.can_manage_kb ? (
                    confirmDelete === d.id ? (
                      <span className="flex shrink-0 items-center gap-1 text-[0.75rem]">
                        <button
                          type="button"
                          onClick={() => void remove(d.id)}
                          className="rounded-md px-1.5 py-0.5 font-bold text-[var(--color-danger)] hover:bg-[var(--color-danger-soft)]"
                        >
                          {t("cap.common.delete")}
                        </button>
                        <button type="button" onClick={() => setConfirmDelete(null)} className="rounded-md px-1.5 py-0.5 text-[var(--muted)]">
                          {t("common.cancel")}
                        </button>
                      </span>
                    ) : (
                      // FR-RTA-023: deleting the document removes its embeddings too.
                      <button
                        type="button"
                        onClick={() => setConfirmDelete(d.id)}
                        aria-label={t("cap.assistant.kb.deleteAria", { name })}
                        className="grid size-7 shrink-0 place-items-center rounded-lg text-[var(--muted)] transition hover:bg-[var(--color-danger-soft)] hover:text-[var(--color-danger)]"
                      >
                        <Trash2 size={14} />
                      </button>
                    )
                  ) : null}
                </div>
                {d.index_status === "failed" && d.index_error ? (
                  <p className="mt-1 ps-7 text-[0.75rem] text-[var(--color-danger)]">{indexErrorText(d.index_error, t)}</p>
                ) : null}
                {d.approximate && d.index_status !== "failed" ? (
                  <p className="mt-1 ps-7 text-[0.75rem] text-[var(--muted)]">
                    {t.rich("cap.assistant.kb.partialDoc", { doc: <bdi>DOC</bdi>, docx: <bdi>DOCX</bdi>, pdf: <bdi>PDF</bdi> })}
                  </p>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : null}

      <button
        type="button"
        onClick={() => (blocked ? setKbError(blocked) : input.current?.click())}
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => {
          e.preventDefault();
          if (blocked) setKbError(blocked);
          else void upload(e.dataTransfer.files);
        }}
        disabled={uploading}
        aria-disabled={blocked ? true : undefined}
        className="flex w-full flex-col items-center gap-2 rounded-xl border-2 border-dashed border-[var(--line-strong)] px-6 py-6 transition hover:border-[var(--color-brand-400)] hover:bg-[var(--tint-brand)]/40 focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--color-brand-500)] disabled:opacity-60"
      >
        <span className="grid size-10 place-items-center rounded-xl border border-[var(--line)] bg-[var(--surface)] text-[var(--ink-2)]">
          {uploading ? <Spinner size={18} /> : <Upload size={18} />}
        </span>
        <span className="text-[0.875rem] font-medium text-[var(--ink-2)]">
          {uploading ? t("cap.assistant.kb.uploading") : t("cap.assistant.kb.upload")}
        </span>
        <span className="text-[0.6875rem] text-[var(--muted)]">
          {t.rich("cap.assistant.kb.limit", {
            exts: <bdi>{shownExts.map((e) => e.toUpperCase()).join(", ")}</bdi>,
            max: <bdi>{formatBytes(detail.limits.kb_max_bytes)}</bdi>,
          })}
        </span>
      </button>
      <input
        ref={input}
        type="file"
        accept={exts.map((e) => `.${e}`).join(",")}
        className="sr-only"
        aria-label={t("cap.assistant.kb.pickAria")}
        tabIndex={-1}
        onChange={(e) => void upload(e.target.files)}
      />
      <p aria-live="polite" className={kbError ? "mt-2 text-[0.75rem] text-[var(--color-danger)]" : undefined}>
        {kbError}
      </p>
    </Section>
  );
}

// ---------------------------------------------------------------------------
// FR-RTA-011: a live preview that follows the settings. The situation, the
// suggestion and the transcript line change with the meeting type and the
// style. "Help me" runs the real generation stage over the same sample
// conversation, with the objective and the context (unless drafted). The
// sample conversations live in cap.assistant.samples.<type>.
// ---------------------------------------------------------------------------
const SAMPLE_TYPES = new Set(["general", "sales", "interviewee", "interviewer", "negotiation", "support", "team"]);
const STYLE_KEYS = new Set(["professional", "warm", "assertive", "empathetic"]);

interface AiPreview {
  produced: boolean;
  text?: string;
  rationale?: string;
  source_document?: string | null;
  reason?: string;
}

function Preview({ form, entitled, canGenerate }: { form: Form; entitled: boolean; canGenerate: boolean }) {
  const t = useT();
  const [ai, setAi] = useState<AiPreview | null>(null);
  const [aiBusy, setAiBusy] = useState(false);
  const [aiError, setAiError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);

  const type = SAMPLE_TYPES.has(form.meetingType) ? form.meetingType : "general";
  const style = STYLE_KEYS.has(form.style) ? form.style : "professional";
  const sample = {
    speaker: t(`cap.assistant.samples.${type}.speaker` as TKey),
    other: t(`cap.assistant.samples.${type}.other` as TKey),
    situation: t(`cap.assistant.samples.${type}.situation` as TKey),
  };
  const suggestion = t(`cap.assistant.samples.${type}.${style}` as TKey);
  const styleLabel = t(`cap.assistant.styles.${style}.label` as TKey);
  const typeLabel =
    form.meetingType === "custom" && form.customMeetingType.trim()
      ? form.customMeetingType.trim()
      : MEETING_TYPES.some((m) => m.v === form.meetingType)
        ? t(`cap.assistant.types.${form.meetingType}.label` as TKey)
        : t("cap.assistant.types.general.label");
  const usesContext = !!form.businessContext.trim() && !form.contextIsDraft;
  const usesObjective = !!form.objective.trim() && !form.objectiveIsDraft;

  // Any change of settings makes an earlier AI preview stale.
  const signature = `${form.meetingType}|${form.customMeetingType}|${form.style}|${usesContext ? form.businessContext : ""}|${usesObjective ? form.objective : ""}`;
  const [aiFor, setAiFor] = useState(signature);
  if (aiFor !== signature) {
    setAiFor(signature);
    setAi(null);
  }

  async function tryIt() {
    setAiBusy(true);
    setAiError(null);
    setNote(null);
    try {
      setAi(
        await api<AiPreview>("/assistant/preview", {
          method: "POST",
          json: {
            meeting_type: form.meetingType,
            custom_meeting_type: form.customMeetingType,
            style: form.style,
            // Drafts never reach a prompt, the preview's included. [FR-RTA-014]
            objective: usesObjective ? form.objective : "",
            business_context: usesContext ? form.businessContext : "",
          },
        }),
      );
    } catch (err) {
      setAiError(
        err instanceof ApiError && err.code === "plan_required"
          ? t("cap.assistant.preview.planError")
          : err instanceof ApiError && err.code === "not_configured"
            ? t("cap.common.llmNotConfigured")
            : err instanceof ApiError && err.code === "rate_limited"
              ? t("cap.common.tryAgainMinute")
              : t("cap.assistant.preview.failed"),
      );
    } finally {
      setAiBusy(false);
    }
  }

  const objective = form.objective.trim();
  const produced = !!(ai?.produced && ai.text);

  return (
    <div className="surface sticky top-6 overflow-hidden" aria-label={t("cap.assistant.preview.label")}>
      <div className="flex items-center justify-between border-b border-[var(--line)] px-3 py-2">
        <span className="inline-flex items-center gap-1.5 text-[0.9375rem] font-medium text-[var(--ink)]">
          <bdi>{brand.name}</bdi>
          <span className="size-1.5 rounded-full bg-[var(--color-ok)]" aria-hidden />
        </span>
        <span className="inline-flex items-center gap-1 text-[0.625rem] text-[var(--muted)]">
          <span className="size-1.5 rounded-full bg-[var(--color-ok)]" aria-hidden />
          {t("cap.assistant.preview.label")}
        </span>
      </div>

      {/* The live panel's two actions. "Help me" asks the real model over the
          sample conversation; the interim summary exists only in a meeting,
          and pressing it says so. */}
      <div className="flex gap-2 px-3 pt-3">
        <button
          type="button"
          onClick={() => void tryIt()}
          disabled={aiBusy}
          title={!entitled ? t("cap.assistant.preview.onlyEntitled") : !canGenerate ? t("cap.common.llmNotConfigured") : undefined}
          className="inline-flex h-9 flex-1 items-center justify-center gap-1.5 rounded-xl bg-[var(--color-brand-600)] text-[0.875rem] font-medium text-white transition hover:bg-[var(--color-brand-700)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-brand-500)] disabled:opacity-70"
        >
          {aiBusy ? <Spinner size={14} /> : <Sparkles size={14} />}
          {t("cap.assistant.preview.helpMe")}
        </button>
        <button
          type="button"
          aria-disabled="true"
          onClick={() => setNote(t("cap.assistant.preview.summariseHint"))}
          className="inline-flex h-9 flex-1 items-center justify-center gap-1.5 rounded-xl border border-[var(--line-strong)] bg-[var(--surface)] text-[0.875rem] font-medium text-[var(--ink)] transition hover:border-[var(--color-brand-300)] focus-visible:outline-2 focus-visible:outline-[var(--color-brand-500)]"
        >
          <FileText size={14} />
          {t("cap.assistant.preview.summarise")}
        </button>
      </div>

      <div className="mx-3 mt-3 rounded-2xl border border-[var(--line)] bg-[color-mix(in_oklab,var(--tint-brand)_40%,var(--surface))] p-3.5">
        <div className="flex items-center justify-between gap-2">
          <span className="inline-flex items-center gap-1.5 text-[0.75rem] text-[var(--muted)]">
            <Sparkles size={13} className="text-[var(--accent-brand)]" />
            {t("cap.assistant.preview.suggestion")}
          </span>
          <span className="rounded-full bg-[var(--tint-brand-strong)] px-2 py-0.5 text-[0.625rem] text-[var(--accent-brand-strong)]">
            {styleLabel}
          </span>
        </div>
        <p className="mt-2.5 border-s-2 border-[var(--color-brand-300)] ps-2 text-[0.75rem] italic leading-5 text-[var(--muted)]">
          {sample.situation}
        </p>
        <p className="mt-2.5 text-[0.9375rem] leading-[1.45rem] text-[var(--ink)]" dir="auto" aria-live="polite">
          {aiBusy ? t("cap.assistant.preview.generating") : produced ? ai?.text : suggestion}
        </p>
        {produced && ai?.rationale ? (
          <p className="mt-1.5 text-[0.6875rem] leading-4 text-[var(--ink-2)]" dir="auto">
            {ai.rationale}
          </p>
        ) : null}
        {produced && ai?.source_document ? (
          <p className="mt-1 text-[0.6875rem] text-[var(--muted)]">
            {t.rich("cap.common.source", { name: <bdi>{ai.source_document}</bdi> })}
          </p>
        ) : null}
        {/* What shaped the suggestion, for screen readers; the settings beside it show the rest. */}
        <ul className="sr-only">
          <li>{t("cap.assistant.preview.whyNow", { quote: sample.other })}</li>
          {usesObjective ? (
            <li>
              {t("cap.assistant.preview.aimed", {
                objective: `${objective.slice(0, 60)}${objective.length > 60 ? "…" : ""}`,
              })}
            </li>
          ) : null}
          {usesContext ? <li>{t("cap.assistant.preview.usesContext")}</li> : null}
          {form.contextIsDraft || form.objectiveIsDraft ? <li>{t("cap.assistant.preview.draftUnused")}</li> : null}
          <li>{t("cap.assistant.preview.privateNote")}</li>
        </ul>
      </div>

      <div aria-live="polite" className="px-3">
        {aiError ? <p className="mt-2 text-[0.75rem] text-[var(--color-danger)]">{aiError}</p> : null}
        {ai && !produced ? (
          <p className="mt-2 text-[0.75rem] text-[var(--muted)]">
            {ai.reason === "over_budget" ? t("cap.assistant.preview.overBudget") : t("cap.assistant.preview.noSuggestion")}
          </p>
        ) : null}
        {note ? <p className="mt-2 text-[0.75rem] text-[var(--muted)]">{note}</p> : null}
      </div>

      <div className="mt-3 flex items-center justify-between border-y border-[var(--line)] px-3 py-2">
        <span className="text-[0.6875rem] text-[var(--muted)]">{t("cap.common.liveTranscript")}</span>
        <span className="inline-flex items-center gap-1 rounded-full border border-[var(--color-brand-300)] bg-[var(--tint-brand)] px-2 py-0.5 text-[0.625rem] text-[var(--accent-brand-strong)]">
          <span className="size-1 rounded-full bg-[var(--color-brand-500)]" aria-hidden />
          <bdi>{typeLabel}</bdi>
        </span>
      </div>
      <p className="px-3 py-3 text-[0.9375rem] leading-6 text-[var(--ink)]">
        <span className="text-[0.6875rem] text-[var(--muted)]">{sample.speaker}:</span> <span dir="auto">{sample.other}</span>
      </p>
    </div>
  );
}

function Section({
  id,
  icon,
  title,
  subtitle,
  children,
}: {
  id?: string;
  icon: ReactNode;
  title: string;
  subtitle: string;
  children: ReactNode;
}) {
  return (
    <section id={id} className="surface scroll-mt-6 p-6">
      <header className="mb-4 flex items-center gap-3 border-b border-[var(--line)] pb-3.5">
        <span aria-hidden className="icon-surface grid size-10 shrink-0 place-items-center rounded-xl">{icon}</span>
        <div className="min-w-0">
          <h2 className="text-[0.9375rem] font-bold text-[var(--ink)]">{title}</h2>
          <p className="mt-0.5 text-[0.75rem] leading-5 text-[var(--muted)]">{subtitle}</p>
        </div>
      </header>
      {children}
    </section>
  );
}
