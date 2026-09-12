"use client";

import { MeetingListSkeleton } from "@/components/skeletons";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Close, FileText, Filter, ListChecks, Plus, RotateCw, Search, Sparkles } from "@/components/icons";
import { PageHeader } from "@/components/shell/PageHeader";
import { Button, ButtonLink } from "@/components/ui/Button";
import { Chip, EmptyState, IconBadge } from "@/components/ui/primitives";
import { Spinner } from "@/components/ui/Spinner";
import { MeetingRow } from "@/components/meetings/MeetingRow";
import { WindowedList } from "@/components/meetings/WindowedList";
import {
  BulkBar,
  FolderAccessDialog,
  FolderNameDialog,
  FolderStrip,
  bulkResultKey,
  useFolders,
  useTags,
  type ArchiveView,
  type FolderRow,
} from "@/components/meetings/Organise";
import { AskAnswer } from "@/components/ask/AskAnswer";
import { askErrorKey, askMeetings, type AskResult } from "@/lib/ask";
import { useT } from "@/lib/i18n/client";
import type { TKey } from "@/lib/i18n/translate";
import { api, useStore } from "@/lib/store";
import type { MeetingSession } from "@/lib/types";

/**
 * The archive. FR-MTG-020–023, NFR-021.
 *
 * Every search and filter runs on the server over everything the caller can
 * read — title and transcript content, date range (when the meeting
 * happened), source, platform, status, participant, duration, folder, tag —
 * never over the page already loaded. Pages of 100 arrive as the list is
 * scrolled, and the list is windowed, so it stays responsive at thousands of
 * meetings. Loading, failure, an empty archive and a filter with no matches
 * are four different screens.
 */

type DateFilter = "all" | "today" | "week" | "month" | "custom";
type LenFilter = "all" | "short" | "mid" | "long";
type StatusFilter = "all" | "ready" | "processing" | "active" | "failed" | "cancelled";
type SourceFilter = "all" | "bot" | "browser" | "upload";
type PlatformFilter = "all" | "meet" | "zoom" | "teams";

const PAGE = 100;
const ROW_HEIGHT = 76;

/** A filter choice: translated, or a product name shown as it is. */
interface FilterOption {
  v: string;
  label?: TKey;
  text?: string;
}
interface FilterGroupDef {
  label: TKey;
  options: FilterOption[];
}

const GROUPS: Record<"date" | "len" | "status" | "source" | "platform", FilterGroupDef> = {
  date: {
    label: "mtg.filters.date",
    options: [
      { v: "all", label: "mtg.filters.dateAll" },
      { v: "today", label: "mtg.filters.today" },
      { v: "week", label: "mtg.filters.week" },
      { v: "month", label: "mtg.filters.month" },
      { v: "custom", label: "mtg.filters.custom" },
    ],
  },
  len: {
    label: "mtg.filters.len",
    options: [
      { v: "all", label: "mtg.filters.lenAll" },
      { v: "short", label: "mtg.filters.short" },
      { v: "mid", label: "mtg.filters.mid" },
      { v: "long", label: "mtg.filters.long" },
    ],
  },
  status: {
    label: "mtg.filters.status",
    options: [
      { v: "all", label: "mtg.filters.statusAll" },
      { v: "ready", label: "mtg.filters.ready" },
      { v: "processing", label: "mtg.filters.processing" },
      { v: "active", label: "mtg.filters.active" },
      { v: "failed", label: "mtg.filters.failed" },
      { v: "cancelled", label: "mtg.filters.cancelled" },
    ],
  },
  source: {
    label: "mtg.filters.source",
    options: [
      { v: "all", label: "mtg.filters.sourceAll" },
      { v: "bot", label: "mtg.filters.bot" },
      { v: "browser", label: "mtg.filters.browser" },
      { v: "upload", label: "mtg.filters.upload" },
    ],
  },
  platform: {
    label: "mtg.filters.platform",
    options: [
      { v: "all", label: "mtg.filters.platformAll" },
      { v: "meet", text: "Google Meet" },
      { v: "zoom", text: "Zoom" },
      { v: "teams", text: "Teams" },
    ],
  },
};

interface ArchiveRow extends MeetingSession {
  participantCount: number;
  participantNames: string[];
}

interface WireRow {
  id: string;
  title: string;
  source: string;
  platform: string | null;
  language: string;
  status: string;
  failure_code: string | null;
  started_at: string | null;
  created_at: string;
  duration_seconds: number | null;
  has_video: boolean;
  folder_id: string | null;
  tags: string[] | null;
  is_favorite: boolean;
  comment_count: number | null;
  participant_count: number | null;
  participant_names: string[] | null;
}

function toRow(r: WireRow): ArchiveRow {
  return {
    id: r.id,
    title: r.title,
    source: r.source as MeetingSession["source"],
    platform: r.platform as MeetingSession["platform"],
    language: r.language as MeetingSession["language"],
    status: r.status as MeetingSession["status"],
    failureCode: r.failure_code ?? undefined,
    startedAt: r.started_at ?? r.created_at,
    durationSeconds: r.duration_seconds ?? 0,
    hasVideo: r.has_video,
    folderId: r.folder_id,
    tags: r.tags ?? [],
    favorite: !!r.is_favorite,
    commentCount: r.comment_count ?? 0,
    participants: [],
    utterances: [],
    summary: null,
    actionItems: [],
    participantCount: r.participant_count ?? 0,
    participantNames: r.participant_names ?? [],
  };
}

/** Local midnight, as an ISO instant. Weeks start on Sunday, as the Israeli calendar does. */
function presetFrom(date: DateFilter): string | null {
  if (date === "all" || date === "custom") return null;
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  if (date === "week") d.setDate(d.getDate() - d.getDay());
  if (date === "month") d.setDate(1);
  return d.toISOString();
}

function dayStart(value: string): string | null {
  if (!value) return null;
  const d = new Date(`${value}T00:00:00`);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}
function dayEnd(value: string): string | null {
  if (!value) return null;
  const d = new Date(`${value}T23:59:59.999`);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

export default function MeetingsPage() {
  const t = useT();
  const { refreshSessions } = useStore();
  const [query, setQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [aiMode, setAiMode] = useState(false);
  const [aiResult, setAiResult] = useState<AskResult | null>(null);
  const [aiError, setAiError] = useState<string | null>(null);
  const [aiBusy, setAiBusy] = useState(false);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const filterRef = useRef<HTMLDivElement>(null);

  const [date, setDate] = useState<DateFilter>("all");
  const [customFrom, setCustomFrom] = useState("");
  const [customTo, setCustomTo] = useState("");
  const [len, setLen] = useState<LenFilter>("all");
  const [status, setStatus] = useState<StatusFilter>("all");
  const [source, setSource] = useState<SourceFilter>("all");
  const [platform, setPlatform] = useState<PlatformFilter>("all");
  const [participant, setParticipant] = useState("");
  const [debouncedParticipant, setDebouncedParticipant] = useState("");

  // FR-MTG-006 / FR-TEA-005: folders, favourites and tags.
  const [view, setView] = useState<ArchiveView>({ kind: "all" });
  const [tagFilter, setTagFilter] = useState<string | null>(null);
  const { folders, reload: reloadFolders } = useFolders();
  const { tags, reload: reloadTags } = useTags();
  const [folderDialog, setFolderDialog] = useState<null | { folder: FolderRow | null }>(null);
  const [accessFolder, setAccessFolder] = useState<FolderRow | null>(null);
  // FR-MTG-023: bulk selection.
  const [selecting, setSelecting] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [notice, setNotice] = useState<string | null>(null);

  // The archive itself: pages from the server, keyed by the filters they answer.
  const [rows, setRows] = useState<ArchiveRow[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [phase, setPhase] = useState<"loading" | "ready" | "error">("loading");
  const [loadingMore, setLoadingMore] = useState(false);
  const [moreFailed, setMoreFailed] = useState(false);
  const [nonce, setNonce] = useState(0);

  const isAdmin = folders.some((f) => f.granted_membership_ids !== undefined);

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedQuery(query.trim()), 300);
    return () => window.clearTimeout(timer);
  }, [query]);
  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedParticipant(participant.trim()), 300);
    return () => window.clearTimeout(timer);
  }, [participant]);

  useEffect(() => {
    if (!filtersOpen) return;
    const onDown = (e: MouseEvent) => {
      if (!filterRef.current?.contains(e.target as Node)) setFiltersOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setFiltersOpen(false);
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [filtersOpen]);

  const from = date === "custom" ? dayStart(customFrom) : presetFrom(date);
  const to = date === "custom" ? dayEnd(customTo) : null;

  const params = useMemo(() => {
    const p: Record<string, string> = { limit: String(PAGE) };
    if (!aiMode && debouncedQuery.length >= 2) p.q = debouncedQuery;
    if (view.kind === "favorites") p.favorite = "1";
    else if (view.kind === "unfiled") p.folder_id = "none";
    else if (view.kind === "folder") p.folder_id = view.id;
    if (tagFilter) p.tag = tagFilter;
    if (from) p.from = from;
    if (to) p.to = to;
    if (len === "short") p.max_duration = "900";
    if (len === "mid") Object.assign(p, { min_duration: "900", max_duration: "3600" });
    if (len === "long") p.min_duration = "3601";
    if (status !== "all") p.status_group = status;
    if (source !== "all") p.source = source;
    if (platform !== "all") p.platform = platform;
    if (debouncedParticipant) p.participant = debouncedParticipant;
    return p;
  }, [aiMode, debouncedQuery, view, tagFilter, from, to, len, status, source, platform, debouncedParticipant]);
  const paramsKey = JSON.stringify(params);
  const liveKey = useRef(paramsKey);
  liveKey.current = paramsKey;

  const fetchPage = useCallback(
    (after: string | null) => {
      const qs = new URLSearchParams(params);
      if (after) qs.set("cursor", after);
      return api<{ data: WireRow[]; next_cursor: string | null }>(`/sessions?${qs}`);
    },
    // paramsKey is params' content.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [paramsKey],
  );

  useEffect(() => {
    let cancelled = false;
    setPhase("loading");
    setMoreFailed(false);
    fetchPage(null)
      .then((page) => {
        if (cancelled) return;
        setRows(page.data.map(toRow));
        setCursor(page.next_cursor);
        setPhase("ready");
      })
      .catch(() => !cancelled && setPhase("error"));
    return () => {
      cancelled = true;
    };
  }, [fetchPage, nonce]);

  const loadMore = useCallback(async () => {
    if (!cursor || loadingMore || phase !== "ready") return;
    const key = paramsKey;
    setLoadingMore(true);
    setMoreFailed(false);
    try {
      const page = await fetchPage(cursor);
      // A reply to filters that have since changed is discarded.
      if (liveKey.current !== key) return;
      setRows((r) => {
        const seen = new Set(r.map((x) => x.id));
        return [...r, ...page.data.map(toRow).filter((x) => !seen.has(x.id))];
      });
      setCursor(page.next_cursor);
    } catch {
      setMoreFailed(true);
    } finally {
      setLoadingMore(false);
    }
  }, [cursor, loadingMore, phase, paramsKey, fetchPage]);

  function changeView(v: ArchiveView) {
    setView(v);
    setSelected(new Set());
  }

  function clearFilters() {
    setQuery("");
    setDate("all");
    setCustomFrom("");
    setCustomTo("");
    setLen("all");
    setStatus("all");
    setSource("all");
    setPlatform("all");
    setParticipant("");
    setTagFilter(null);
  }

  function afterBulk(action: string, r: { done: string[]; skipped: string[] }) {
    // Rows leave the view on delete and move, taking the toolbar with them —
    // so those two report on the page instead.
    if (action === "delete" || action === "move") {
      setSelected(new Set());
      setNotice(t(bulkResultKey(r), { done: r.done.length, skipped: r.skipped.length }));
    }
    void refreshSessions();
    void reloadFolders();
    if (action === "tag") void reloadTags();
    setNonce((n) => n + 1);
  }

  async function deleteFolder(f: FolderRow) {
    if (!window.confirm(t("mtg.list.deleteFolderConfirm", { name: f.name }))) return;
    try {
      await api(`/folders/${f.id}`, { method: "DELETE" });
      if (view.kind === "folder" && view.id === f.id) changeView({ kind: "all" });
      void reloadFolders();
      setNonce((n) => n + 1);
    } catch {
      setNotice(t("mtg.list.deleteFolderFailed"));
    }
  }

  const activeFilters =
    (date !== "all" ? 1 : 0) +
    (len !== "all" ? 1 : 0) +
    (status !== "all" ? 1 : 0) +
    (source !== "all" ? 1 : 0) +
    (platform !== "all" ? 1 : 0) +
    (participant.trim() ? 1 : 0) +
    (tagFilter ? 1 : 0);
  const narrowed = activeFilters > 0 || (!aiMode && debouncedQuery.length >= 2) || view.kind !== "all";

  async function runAsk() {
    const q = query.trim();
    if (!aiMode || !q || aiBusy) return;
    setAiBusy(true);
    setAiError(null);
    try {
      // A cross-meeting answer (FR-ASK-001), scoped by the date range and the
      // participant before retrieval runs (FR-ASK-005).
      setAiResult(
        await askMeetings(q, {
          ...(from ? { from } : {}),
          ...(to ? { to } : {}),
          ...(participant.trim() ? { participant: participant.trim() } : {}),
        }),
      );
    } catch (err) {
      setAiResult(null);
      setAiError(t(askErrorKey(err, "archive")));
    } finally {
      setAiBusy(false);
    }
  }

  const allSelected = rows.length > 0 && rows.every((s) => selected.has(s.id));
  const toggleClass = (on: boolean) =>
    `inline-flex h-[2.6rem] items-center gap-1.5 rounded-xl border px-3 text-[0.75rem] font-medium transition ${
      on
        ? "border-[var(--color-brand-400)] bg-[var(--tint-brand)] text-[var(--accent-brand-strong)]"
        : "border-[var(--line-strong)] bg-[var(--surface)] text-[var(--ink-2)] hover:border-[var(--color-brand-300)]"
    }`;

  return (
    <>
      <PageHeader title={t("mtg.list.title")} />

      <main id="main" className="mx-auto max-w-5xl px-6 py-8">
        <section className="surface p-5">
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div className="flex items-start gap-3">
              <IconBadge>
                <FileText size={17} />
              </IconBadge>
              <div>
                <h2 className="text-[0.95rem] font-bold text-[var(--ink)]">{t("mtg.list.heading")}</h2>
                <p className="text-[0.8125rem] text-[var(--muted)]">{t("mtg.list.sub")}</p>
              </div>
            </div>
            <ButtonLink href="/record" icon={<Plus size={15} />}>
              {t("mtg.list.newMeeting")}
            </ButtonLink>
          </div>

          <div className="mt-4 flex flex-wrap items-center gap-2">
            <form
              className="relative min-w-[16rem] flex-1"
              onSubmit={(e) => {
                e.preventDefault();
                void runAsk();
              }}
            >
              <Search size={16} className="pointer-events-none absolute inset-y-0 start-3 my-auto text-[var(--faint)]" />
              <input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={aiMode ? t("mtg.list.askPlaceholder") : t("mtg.list.searchPlaceholder")}
                aria-label={aiMode ? t("mtg.list.askLabel") : t("mtg.list.searchLabel")}
                className="field ps-10"
              />
            </form>

            <button
              type="button"
              onClick={() => {
                setAiMode((v) => !v);
                setAiResult(null);
                setAiError(null);
              }}
              aria-pressed={aiMode}
              className={toggleClass(aiMode)}
            >
              <Sparkles size={14} />
              {t("mtg.list.askToggle")}
            </button>

            <div className="relative" ref={filterRef}>
              <button
                type="button"
                onClick={() => setFiltersOpen((v) => !v)}
                aria-expanded={filtersOpen}
                className={toggleClass(activeFilters > 0)}
              >
                <Filter size={14} />
                {t("mtg.common.filter")}
                {activeFilters ? (
                  <span className="grid size-4 place-items-center rounded-full bg-[var(--color-brand-600)] text-[0.625rem] text-white">
                    {activeFilters}
                  </span>
                ) : null}
              </button>

              {filtersOpen ? (
                <div className="absolute start-0 top-[calc(100%+0.5rem)] z-30 max-h-[70vh] w-[22rem] max-w-[calc(100vw-2rem)] overflow-y-auto rounded-2xl border border-[var(--line)] bg-[var(--surface)] p-4 shadow-[var(--shadow-pop)] animate-pop-in">
                  <div className="mb-3 flex items-center justify-between">
                    <h3 className="text-[0.875rem] font-bold text-[var(--ink)]">{t("mtg.list.filterTitle")}</h3>
                    {activeFilters ? (
                      <button type="button" onClick={clearFilters} className="text-[0.75rem] text-[var(--accent-brand)] hover:underline">
                        {t("mtg.list.clearAll")}
                      </button>
                    ) : null}
                  </div>
                  <div className="space-y-3.5">
                    <FilterGroup group={GROUPS.date} value={date} onChange={(v) => setDate(v as DateFilter)} />
                    {date === "custom" ? (
                      <div className="flex flex-wrap items-center gap-2 text-[0.75rem] text-[var(--muted)]">
                        <label className="inline-flex items-center gap-1">
                          {t("mtg.list.from")}
                          <input
                            type="date"
                            value={customFrom}
                            onChange={(e) => setCustomFrom(e.target.value)}
                            className="field h-8 w-auto text-[0.75rem]"
                          />
                        </label>
                        <label className="inline-flex items-center gap-1">
                          {t("mtg.list.to")}
                          <input
                            type="date"
                            value={customTo}
                            onChange={(e) => setCustomTo(e.target.value)}
                            className="field h-8 w-auto text-[0.75rem]"
                          />
                        </label>
                      </div>
                    ) : null}
                    <label className="block">
                      <span className="mb-1.5 block text-[0.75rem] font-medium text-[var(--muted)]">{t("mtg.common.participant")}</span>
                      <input
                        value={participant}
                        onChange={(e) => setParticipant(e.target.value)}
                        placeholder={t("mtg.common.participantPlaceholder")}
                        className="field h-9 text-[0.8125rem]"
                      />
                    </label>
                    <FilterGroup group={GROUPS.status} value={status} onChange={(v) => setStatus(v as StatusFilter)} />
                    <FilterGroup group={GROUPS.source} value={source} onChange={(v) => setSource(v as SourceFilter)} />
                    <FilterGroup group={GROUPS.platform} value={platform} onChange={(v) => setPlatform(v as PlatformFilter)} />
                    <FilterGroup group={GROUPS.len} value={len} onChange={(v) => setLen(v as LenFilter)} />
                    {tags.length ? (
                      <div>
                        <div className="mb-1.5 text-[0.75rem] font-medium text-[var(--muted)]">{t("mtg.common.tag")}</div>
                        <div className="flex flex-wrap gap-1.5">
                          <Chip selected={tagFilter === null} onClick={() => setTagFilter(null)}>
                            <span className="text-[0.75rem]">{t("mtg.list.allTags")}</span>
                          </Chip>
                          {tags.slice(0, 16).map((row) => (
                            <Chip key={row.tag} selected={tagFilter === row.tag} onClick={() => setTagFilter(row.tag)}>
                              <span className="text-[0.75rem]">
                                <bdi>{row.tag}</bdi>
                              </span>
                            </Chip>
                          ))}
                        </div>
                      </div>
                    ) : null}
                  </div>
                </div>
              ) : null}
            </div>

            {/* FR-MTG-023: bulk delete, move to folder, tag and export. */}
            <button
              type="button"
              onClick={() => {
                setSelecting((v) => !v);
                setSelected(new Set());
              }}
              aria-pressed={selecting}
              className={toggleClass(selecting)}
            >
              <ListChecks size={14} />
              {t("mtg.list.select")}
            </button>
          </div>

          <FolderStrip
            view={view}
            onView={changeView}
            folders={folders}
            isAdmin={isAdmin}
            onNew={() => setFolderDialog({ folder: null })}
            onRename={(f) => setFolderDialog({ folder: f })}
            onDelete={(f) => void deleteFolder(f)}
            onAccess={(f) => setAccessFolder(f)}
          />

          {tagFilter ? (
            <div className="mt-2">
              <button
                type="button"
                onClick={() => setTagFilter(null)}
                className="inline-flex items-center gap-1 rounded-full bg-[var(--tint-brand)] px-2.5 py-1 text-[0.75rem] text-[var(--accent-brand-strong)]"
              >
                {t.rich("mtg.list.tagChip", { tag: <bdi>{tagFilter}</bdi> })}
                <Close size={11} />
                <span className="sr-only">{t("mtg.list.clearTag")}</span>
              </button>
            </div>
          ) : null}

          {aiMode && (from || to || participant.trim()) ? (
            <p className="mt-2 text-[0.75rem] text-[var(--muted)]">{t("mtg.list.askScope")}</p>
          ) : null}

          {aiBusy || aiResult || aiError ? (
            <div
              aria-live="polite"
              className="mt-4 flex items-start gap-3 rounded-xl border border-[var(--color-brand-200)] bg-[var(--tint-brand)] px-4 py-3 animate-fade-up"
            >
              <div className="min-w-0 flex-1">
                {aiBusy ? (
                  <span className="inline-flex items-center gap-2 text-[0.8125rem] text-[var(--muted)]">
                    <Spinner />
                    {t("mtg.common.searchingMeetings")}
                  </span>
                ) : (
                  <AskAnswer result={aiResult} error={aiError} />
                )}
              </div>
              <button
                type="button"
                onClick={() => {
                  setAiResult(null);
                  setAiError(null);
                }}
                aria-label={t("mtg.list.closeAnswer")}
                className="grid size-6 shrink-0 place-items-center rounded-full text-[var(--muted)] hover:bg-white/60"
              >
                <Close size={14} />
              </button>
            </div>
          ) : null}
        </section>

        <section className="surface mt-6 overflow-hidden" aria-busy={phase === "loading" || undefined}>
          {phase === "loading" ? (
            <MeetingListSkeleton rows={6} />
          ) : phase === "error" ? (
            <EmptyState
              icon={<RotateCw size={22} />}
              title={t("mtg.list.loadFailedTitle")}
              description={t("mtg.list.loadFailedBody")}
              action={
                <Button variant="secondary" icon={<RotateCw size={15} />} onClick={() => setNonce((n) => n + 1)}>
                  {t("mtg.common.retry")}
                </Button>
              }
            />
          ) : rows.length === 0 ? (
            narrowed ? (
              view.kind === "favorites" && activeFilters === 0 && !debouncedQuery ? (
                <EmptyState
                  icon={<FileText size={22} />}
                  title={t("mtg.list.noFavTitle")}
                  description={t("mtg.list.noFavBody")}
                />
              ) : view.kind === "folder" && activeFilters === 0 && !debouncedQuery ? (
                <EmptyState
                  icon={<FileText size={22} />}
                  title={t("mtg.list.emptyFolderTitle")}
                  description={t("mtg.list.emptyFolderBody")}
                />
              ) : (
                <EmptyState
                  icon={<Search size={22} />}
                  title={t("mtg.list.noMatchTitle")}
                  description={t("mtg.list.noMatchBody")}
                  action={
                    <Button variant="secondary" onClick={clearFilters}>
                      {t("mtg.list.clearSearchFilters")}
                    </Button>
                  }
                />
              )
            ) : (
              // FR-MTG-022: the empty state names all three ways to create a
              // first meeting and links to each.
              <EmptyState
                icon={<FileText size={22} />}
                title={t("mtg.common.noMeetingsTitle")}
                description={t("mtg.list.emptyBody")}
                action={
                  <div className="flex flex-wrap justify-center gap-2">
                    <ButtonLink href="/dashboard?open=join" variant="secondary">
                      {t("mtg.list.sendBot")}
                    </ButtonLink>
                    <ButtonLink href="/record" variant="secondary">
                      {t("mtg.list.recordBrowser")}
                    </ButtonLink>
                    <ButtonLink href="/upload" variant="secondary">
                      {t("mtg.list.uploadFile")}
                    </ButtonLink>
                  </div>
                }
              />
            )
          ) : (
            <>
              {selecting ? (
                <label className="flex items-center gap-2.5 border-b border-[var(--line)] px-4 py-2 text-[0.75rem] text-[var(--muted)]">
                  <input
                    type="checkbox"
                    checked={allSelected}
                    onChange={(e) => setSelected(e.target.checked ? new Set(rows.map((s) => s.id)) : new Set())}
                    className="size-4 accent-[var(--color-brand-600)]"
                  />
                  {t.rich("mtg.list.selectAll", { count: <bdi>{rows.length}</bdi> })}
                </label>
              ) : null}
              <p className="sr-only" aria-live="polite">
                {`${t("mtg.list.shown", { count: rows.length })}${cursor ? t("mtg.list.more") : ""}`}
              </p>
              <WindowedList
                items={rows}
                rowHeight={ROW_HEIGHT}
                label={t("mtg.list.listLabel")}
                onNearEnd={() => void loadMore()}
                render={(s) => (
                  <MeetingRow
                    key={s.id}
                    session={s}
                    fixedHeight
                    participantCount={s.participantCount}
                    participantNames={s.participantNames}
                    selectable={selecting}
                    selected={selected.has(s.id)}
                    onSelect={(on) =>
                      setSelected((prev) => {
                        const next = new Set(prev);
                        if (on) next.add(s.id);
                        else next.delete(s.id);
                        return next;
                      })
                    }
                    onFavorite={(favorite) => setRows((r) => r.map((x) => (x.id === s.id ? { ...x, favorite } : x)))}
                  />
                )}
              />
              {cursor || loadingMore || moreFailed ? (
                <div className="border-t border-[var(--line)] px-5 py-3 text-center">
                  {moreFailed ? (
                    <Button variant="ghost" size="sm" onClick={() => void loadMore()}>
                      {t("mtg.list.moreFailed")}
                    </Button>
                  ) : (
                    <Button variant="ghost" size="sm" onClick={() => void loadMore()} disabled={loadingMore}>
                      {loadingMore ? t("mtg.common.loading") : t("mtg.list.loadMore")}
                    </Button>
                  )}
                </div>
              ) : null}
            </>
          )}
        </section>
      </main>

      {selected.size > 0 ? (
        <BulkBar
          items={rows.filter((s) => selected.has(s.id)).map((s) => ({ id: s.id, title: s.title }))}
          folders={folders}
          tagSuggestions={tags.map((row) => row.tag)}
          onClear={() => setSelected(new Set())}
          onDone={afterBulk}
        />
      ) : null}

      <FolderNameDialog
        open={folderDialog !== null}
        folder={folderDialog?.folder ?? null}
        onClose={() => setFolderDialog(null)}
        onSaved={(f) => {
          void reloadFolders();
          if (!folderDialog?.folder) changeView({ kind: "folder", id: f.id });
        }}
      />
      <FolderAccessDialog folder={accessFolder} onClose={() => setAccessFolder(null)} onSaved={() => void reloadFolders()} />

      {notice ? (
        <button
          type="button"
          role="status"
          onClick={() => setNotice(null)}
          className="fixed inset-x-0 bottom-6 z-50 mx-auto w-fit max-w-[calc(100%-2rem)] rounded-xl bg-[var(--ink)] px-4 py-2.5 text-[0.8125rem] text-[var(--surface)] shadow-[var(--shadow-pop)]"
        >
          {notice}
        </button>
      ) : null}
    </>
  );
}

function FilterGroup({
  group,
  value,
  onChange,
}: {
  group: FilterGroupDef;
  value: string;
  onChange: (v: string) => void;
}) {
  const t = useT();
  return (
    <div>
      <div className="mb-1.5 text-[0.75rem] font-medium text-[var(--muted)]">{t(group.label)}</div>
      <div className="flex flex-wrap gap-1.5">
        {group.options.map((o) => (
          <Chip key={o.v} selected={value === o.v} onClick={() => onChange(o.v)}>
            <span className="text-[0.75rem]">{o.label ? t(o.label) : o.text}</span>
          </Chip>
        ))}
      </div>
    </div>
  );
}
