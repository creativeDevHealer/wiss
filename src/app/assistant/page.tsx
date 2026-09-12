"use client";

import { AssistantRouteLoading } from "@/components/skeletons/routes";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  Briefcase,
  CircleHelp,
  Clock,
  FileText,
  Globe,
  GraduationCap,
  Headphones,
  Heart,
  Lightbulb,
  MessageSquareQuote,
  Shield,
  Sparkles,
  Target,
  Trash2,
  Upload,
  User,
  Users,
  Zap,
} from "@/components/icons";
import { PageHeader } from "@/components/shell/PageHeader";
import { ChoiceCard, IconBadge, Pill, Textarea } from "@/components/ui/primitives";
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
 */

/** Words: cap.assistant.types.<v>.label / .desc. */
const MEETING_TYPES = [
  { v: "general", icon: <Globe size={17} /> },
  { v: "sales", icon: <Briefcase size={17} /> },
  { v: "interviewee", icon: <User size={17} /> },
  { v: "interviewer", icon: <CircleHelp size={17} /> },
  { v: "negotiation", icon: <Lightbulb size={17} /> },
  { v: "support", icon: <Headphones size={17} /> },
  { v: "team", icon: <Users size={17} /> },
  { v: "custom", icon: <GraduationCap size={17} /> },
];

/** Words: cap.assistant.styles.<v>.label / .desc. */
const STYLES = [
  { v: "professional", icon: <Target size={17} /> },
  { v: "warm", icon: <Heart size={17} /> },
  { v: "assertive", icon: <Zap size={17} /> },
  { v: "empathetic", icon: <Shield size={17} /> },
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
        <PageHeader title={brand.name} subtitle={t("cap.assistant.tagline")} />
        <main id="main" className="mx-auto max-w-[62rem] px-6 py-8">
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
      <PageHeader title={brand.name} subtitle={t("cap.assistant.subtitle")} />

      <main id="main" className="mx-auto max-w-[62rem] px-6 py-8">
        {!detail.entitled.assistant ? (
          <div className="mb-5 flex flex-wrap items-center gap-3 rounded-2xl border border-[var(--line)] bg-[var(--sunken)] p-4 text-[0.8125rem] leading-5 text-[var(--ink-2)]">
            <Sparkles size={17} className="shrink-0 text-[var(--accent-brand)]" />
            <p className="min-w-0 flex-1">
              {assistantPlans.length
                ? t.rich("cap.assistant.notInPlanWith", { plans: <bdi>{assistantPlans.join(", ")}</bdi> })
                : t("cap.assistant.notInPlan")}
            </p>
            <Link href="/pricing" className="text-[var(--accent-brand)] underline">
              {t("cap.common.comparePlans")}
            </Link>
          </div>
        ) : null}

        <div className="flex flex-col-reverse gap-6 lg:flex-row">
          <div className="min-w-0 flex-1 space-y-5">
            <Section
              icon={<Users size={17} />}
              title={t("cap.assistant.sections.type.title")}
              subtitle={t("cap.assistant.sections.type.subtitle")}
            >
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                {MEETING_TYPES.map((m) => (
                  <ChoiceCard
                    key={m.v}
                    icon={m.icon}
                    title={t(`cap.assistant.types.${m.v}.label` as TKey)}
                    description={t(`cap.assistant.types.${m.v}.desc` as TKey)}
                    selected={form.meetingType === m.v}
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
                className="field-outline min-h-[7rem]"
                value={form.businessContext}
                maxLength={4000}
                onChange={(e) => edit({ businessContext: e.target.value }, { business_context: e.target.value })}
                placeholder={t("cap.assistant.contextPlaceholder")}
              />
            </Section>

            <Section
              icon={<Target size={17} />}
              title={t("cap.assistant.sections.objective.title")}
              subtitle={t("cap.assistant.sections.objective.subtitle")}
            >
              {form.objectiveIsDraft ? <DraftBanner onConfirm={() => void confirmField("objective")} /> : null}
              <Textarea
                aria-label={t("cap.assistant.objectiveAria")}
                className="field-outline min-h-[5rem]"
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
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                {STYLES.map((s) => (
                  <ChoiceCard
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

            <Section
              icon={<Clock size={17} />}
              title={t("cap.assistant.sections.cadence.title")}
              subtitle={t("cap.assistant.sections.cadence.subtitle")}
            >
              <div role="radiogroup" aria-label={t("cap.assistant.cadenceAria")} className="grid gap-2 sm:grid-cols-2">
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
                      <span className="block text-[0.875rem] font-bold text-[var(--ink)]">
                        {t(`cap.assistant.cadences.c${c}.label` as TKey)}
                      </span>
                      <span className="block text-[0.75rem] text-[var(--muted)]">{t(`cap.assistant.cadences.c${c}.desc` as TKey)}</span>
                    </button>
                  );
                })}
              </div>
              {!CADENCES.includes(form.cadence) ? (
                <p className="mt-2 text-[0.75rem] text-[var(--muted)]">
                  {t.rich("cap.assistant.cadenceCurrent", { n: <bdi>{form.cadence}</bdi> })}
                </p>
              ) : null}
            </Section>

            {/* FR-RTA-010 */}
            <Section
              icon={<Shield size={17} />}
              title={t("cap.assistant.sections.privacy.title")}
              subtitle={t("cap.assistant.sections.privacy.subtitle")}
            >
              <p className="text-[0.8125rem] leading-6 text-[var(--ink-2)]">{t("cap.assistant.sections.privacy.body")}</p>
            </Section>

            <KnowledgeBase detail={detail} setDetail={setDetail} />

            <div className="flex items-center justify-between pb-4 text-[0.8125rem]">
              <SaveStatus state={saveState} onRetry={() => void flush()} />
              <Link href="/dashboard" className="text-[var(--muted)] hover:text-[var(--ink)]">
                {t("cap.common.backToDashboard")}
              </Link>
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
  const canUpload = detail.entitled.kb && detail.can_manage_kb;

  return (
    <Section icon={<FileText size={17} />} title={t("cap.assistant.kb.title")} subtitle={t("cap.assistant.kb.subtitle")}>
      {!detail.entitled.kb ? (
        <p className="mb-3 text-[0.8125rem] leading-5 text-[var(--muted)]">
          {kbPlans.length
            ? t.rich("cap.assistant.kb.notInPlanWith", { plans: <bdi>{kbPlans.join(", ")}</bdi> })
            : t("cap.assistant.kb.notInPlan")}
        </p>
      ) : !detail.can_manage_kb ? (
        <p className="mb-3 text-[0.8125rem] leading-5 text-[var(--muted)]">{t("cap.assistant.kb.adminsOnly")}</p>
      ) : null}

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
      ) : detail.entitled.kb ? (
        <p className="mb-3 text-[0.8125rem] text-[var(--muted)]">{t("cap.assistant.kb.empty")}</p>
      ) : null}

      {canUpload ? (
        <>
          <button
            type="button"
            onClick={() => input.current?.click()}
            onDragOver={(e) => e.preventDefault()}
            onDrop={(e) => {
              e.preventDefault();
              void upload(e.dataTransfer.files);
            }}
            disabled={uploading}
            className="flex w-full flex-col items-center gap-2 rounded-2xl border-2 border-dashed border-[var(--line-strong)] px-6 py-8 transition hover:border-[var(--color-brand-400)] hover:bg-[var(--tint-brand)]/40 focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--color-brand-500)] disabled:opacity-60"
          >
            <span className="grid size-10 place-items-center rounded-xl bg-[var(--sunken)] text-[var(--muted)]">
              {uploading ? <Spinner size={18} /> : <Upload size={18} />}
            </span>
            <span className="text-[0.9rem] font-bold text-[var(--ink)]">
              {uploading ? t("cap.assistant.kb.uploading") : t("cap.assistant.kb.upload")}
            </span>
            <span className="text-[0.75rem] text-[var(--muted)]">
              {t.rich("cap.assistant.kb.limit", {
                exts: <bdi>{exts.map((e) => e.toUpperCase()).join(", ")}</bdi>,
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
            onChange={(e) => void upload(e.target.files)}
          />
        </>
      ) : null}
      <p aria-live="polite" className="mt-2 min-h-[1rem] text-[0.75rem]">
        {kbError ? <span className="text-[var(--color-danger)]">{kbError}</span> : null}
      </p>
    </Section>
  );
}

// ---------------------------------------------------------------------------
// FR-RTA-011: a live preview that follows the settings. The sample line and
// the suggestion change with the meeting type and the style; the objective,
// the context (unless drafted) and the cadence are reflected alongside. "Try
// it" runs the real generation stage over the same sample conversation.
// The sample conversations live in cap.assistant.samples.<type>.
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

  const type = SAMPLE_TYPES.has(form.meetingType) ? form.meetingType : "general";
  const style = STYLE_KEYS.has(form.style) ? form.style : "professional";
  const sample = {
    other: t(`cap.assistant.samples.${type}.other` as TKey),
    trigger: t(`cap.assistant.samples.${type}.trigger` as TKey),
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

  return (
    <div className="surface sticky top-6 overflow-hidden" aria-label={t("cap.assistant.preview.label")}>
      <div className="flex items-center justify-between border-b border-[var(--line)] px-4 py-3">
        <span className="inline-flex items-center gap-2 text-[0.875rem] font-bold text-[var(--ink)]">
          <span className="size-2 rounded-full bg-[var(--color-ok)]" aria-hidden />
          <bdi>{brand.name}</bdi>
        </span>
        <span className="text-[0.6875rem] text-[var(--muted)]">{t("cap.assistant.preview.label")}</span>
      </div>

      <div className="flex items-center justify-between px-4 pt-3">
        <span className="text-[0.75rem] font-bold text-[var(--ink-2)]">{t("cap.common.liveTranscript")}</span>
        <Pill tone="neutral">
          <bdi>{typeLabel}</bdi>
        </Pill>
      </div>
      <p className="px-4 pb-3 pt-1.5 text-[0.8125rem] leading-6 text-[var(--ink-2)]">
        <span className="font-bold">{t("cap.assistant.preview.otherSide")}</span> {sample.other}
      </p>

      <div className="mx-4 rounded-xl border border-[var(--line)] p-3.5">
        <div className="mb-2 flex items-center justify-between gap-2">
          <span className="inline-flex items-center gap-1.5 text-[0.75rem] font-bold text-[var(--ink-2)]">
            <Sparkles size={12} className="text-[var(--accent-brand)]" />
            {sample.trigger}
          </span>
          <Pill tone="brand">{styleLabel}</Pill>
        </div>
        <p className="text-[0.8125rem] font-medium leading-6 text-[var(--ink)]">{suggestion}</p>
        <ul className="mt-2 space-y-0.5 border-t border-[var(--line)] pt-2 text-[0.6875rem] leading-4 text-[var(--muted)]">
          <li>{t.rich("cap.assistant.preview.whyNow", { quote: <span dir="auto">{sample.other}</span> })}</li>
          {usesObjective ? (
            <li>
              {t.rich("cap.assistant.preview.aimed", {
                objective: (
                  <>
                    <span dir="auto">{objective.slice(0, 60)}</span>
                    {objective.length > 60 ? "…" : ""}
                  </>
                ),
              })}
            </li>
          ) : null}
          {usesContext ? <li>{t("cap.assistant.preview.usesContext")}</li> : null}
          {form.contextIsDraft || form.objectiveIsDraft ? <li>{t("cap.assistant.preview.draftUnused")}</li> : null}
        </ul>
      </div>

      <div className="px-4 py-3">
        <Button size="sm" variant="secondary" onClick={() => void tryIt()} disabled={aiBusy || !entitled || !canGenerate} className="w-full">
          {aiBusy ? t("cap.assistant.preview.generating") : t("cap.assistant.preview.tryAi")}
        </Button>
        {!entitled ? (
          <p className="mt-1.5 text-[0.6875rem] text-[var(--muted)]">{t("cap.assistant.preview.onlyEntitled")}</p>
        ) : !canGenerate ? (
          <p className="mt-1.5 text-[0.6875rem] text-[var(--muted)]">{t("cap.common.llmNotConfigured")}</p>
        ) : null}
        <div aria-live="polite">
          {aiError ? <p className="mt-2 text-[0.75rem] text-[var(--color-danger)]">{aiError}</p> : null}
          {ai ? (
            ai.produced && ai.text ? (
              <div className="mt-2 rounded-xl bg-[var(--tint-brand)] p-3">
                <p className="text-[0.8125rem] font-medium leading-6 text-[var(--ink)]" dir="auto">
                  {ai.text}
                </p>
                {ai.rationale ? (
                  <p className="mt-1 text-[0.6875rem] leading-4 text-[var(--ink-2)]" dir="auto">
                    {ai.rationale}
                  </p>
                ) : null}
                {ai.source_document ? (
                  <p className="mt-1 text-[0.6875rem] text-[var(--muted)]">
                    {t.rich("cap.common.source", { name: <bdi>{ai.source_document}</bdi> })}
                  </p>
                ) : null}
              </div>
            ) : (
              <p className="mt-2 text-[0.75rem] text-[var(--muted)]">
                {ai.reason === "over_budget" ? t("cap.assistant.preview.overBudget") : t("cap.assistant.preview.noSuggestion")}
              </p>
            )
          ) : null}
        </div>
      </div>

      <div className="border-t border-[var(--line)] px-4 py-3 text-[0.6875rem] leading-4 text-[var(--muted)]">
        <p>
          {form.cadence === 0
            ? t("cap.assistant.preview.manualOnly")
            : t("cap.assistant.preview.cadence", { n: form.cadence })}
        </p>
        <p className="mt-1 flex items-center gap-1">
          <Shield size={11} /> {t("cap.assistant.preview.privateNote")}
        </p>
      </div>
    </div>
  );
}

function Section({
  icon,
  title,
  subtitle,
  children,
}: {
  icon: React.ReactNode;
  title: string;
  subtitle: string;
  children: React.ReactNode;
}) {
  return (
    <section className="surface p-5">
      <header className="mb-4 flex items-start gap-3 border-b border-[var(--line)] pb-4">
        <IconBadge>{icon}</IconBadge>
        <div className="min-w-0">
          <h2 className="text-[0.95rem] font-bold text-[var(--ink)]">{title}</h2>
          <p className="mt-0.5 text-[0.8125rem] leading-5 text-[var(--muted)]">{subtitle}</p>
        </div>
      </header>
      {children}
    </section>
  );
}
