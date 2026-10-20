"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { use, useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { MeetingDetailRouteLoading } from "@/components/skeletons/routes";
import {
  ConfirmDeleteDialog,
  ExportDialog,
  RegenerateDialog,
  RenameSpeakerDialog,
  ShareDialog,
} from "@/components/meetings/MeetingActions";
import { CommentsPanel, FolderSelect, TagEditor, useFolders, useTags } from "@/components/meetings/Organise";
import { useMeetingDetail } from "@/components/meetings/useMeetingDetail";
import { StageProgress } from "@/components/meetings/StageProgress";
import { MediaPlayer, type PlayerHandle } from "@/components/meetings/MediaPlayer";
import { TranscriptPane } from "@/components/meetings/TranscriptPane";
import { LiveMeetingNotesView } from "@/components/meetings/LiveMeetingNotes";
import { LiveTasks } from "@/components/meetings/LiveTasks";
import { useLiveMeetingNotes } from "@/lib/useLiveMeetingNotes";
import { liveUtterances } from "@/components/meetings/transcriptBlocks";
import { useSessionLiveTranscript } from "@/lib/useLiveTranscript";
import { SummaryPanel } from "@/components/meetings/SummaryPanel";
import { ActionItemsPanel } from "@/components/meetings/ActionItems";
import { ChatPanel } from "@/components/meetings/ChatPanel";
import { InsightsPanel } from "@/components/meetings/InsightsPanel";
import { MeetingMenu, type MeetingMenuItem } from "@/components/meetings/MeetingMenu";
import { PRE_TRANSCRIPT, type Workspace as WorkspaceData, type WsParticipant } from "@/components/meetings/detail";
import { RecipientsPanel } from "@/components/delivery/RecipientsPanel";
import {
  ArrowLeft,
  BarChart,
  CheckSquare,
  CircleX,
  Clip,
  ClipboardText,
  Download,
  FileText,
  Folder,
  Globe,
  Heart,
  Mail,
  MessageSquareQuote,
  Moon,
  Pencil,
  Play,
  Pause,
  Video,
  RotateCw,
  Share2,
  Sparkles,
  Sun,
  Trash2,
  TriangleAlert,
  Users,
} from "@/components/icons";
import { PageHeader } from "@/components/shell/PageHeader";
import { Button } from "@/components/ui/Button";
import { Modal } from "@/components/ui/Modal";
import { EmptyState } from "@/components/ui/primitives";
import { Spinner } from "@/components/ui/Spinner";
import { brand } from "@/lib/brand";
import { failureMessage, formatClock, formatLongDate, sourceLabel } from "@/lib/format";
import { useViewerZone } from "@/lib/useViewerZone";
import { useT } from "@/lib/i18n/client";
import type { TKey } from "@/lib/i18n/translate";
import { ApiError, api, useStore } from "@/lib/store";

/**
 * The meeting workspace. /meetings/:id — §7 of the requirements.
 *
 * Speaker insights, notes and transcript share one workspace. Play and Share
 * stay in the header; a single media element keeps the footer controls and
 * transcript timestamps synchronized. Video is placed above the notes without
 * mounting another player. Mobile switches between notes and transcript.
 * The overflow menu retains organisation, export, comments and other actions.
 *
 * States: loading; not found; not shared with you; deleted; could not load
 * (with retry) — each its own screen. Processing, partial, failed, cancelled
 * and ready all share the layout above, with the empty states where there is
 * nothing yet.
 */

type Tab = "summary" | "tasks" | "ask" | "insights";

/** The product's short name ("Wiss"), as the "Ask Wiss" tab reads in the existing app. */
const SHORT_BRAND = brand.name.replace(/\s+AI$/i, "");

export default function MeetingPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const detail = useMeetingDetail(id);

  // The same component loading.tsx shows during navigation, so the hand-over
  // from route loading to data loading moves nothing.
  if (detail.status === "loading") return <MeetingDetailRouteLoading />;
  if (detail.status !== "ready" || !detail.ws) {
    return <Unavailable kind={detail.status} onRetry={() => void detail.reload()} />;
  }
  return <Workspace key={detail.ws.id} detail={detail} ws={detail.ws} />;
}

function Unavailable({ kind, onRetry }: { kind: string; onRetry: () => void }) {
  const t = useT();
  const copy: { title: TKey; body: TKey } =
    kind === "forbidden"
      ? { title: "mtg.workspace.forbiddenTitle", body: "mtg.workspace.forbiddenBody" }
      : kind === "gone"
        ? { title: "mtg.workspace.goneTitle", body: "mtg.workspace.goneBody" }
        : kind === "error"
          ? { title: "mtg.workspace.errorTitle", body: "mtg.workspace.errorBody" }
          : { title: "mtg.workspace.notFoundTitle", body: "mtg.workspace.notFoundBody" };
  return (
    <>
      <PageHeader title={t("mtg.common.meeting")} backHref="/meetings" />
      <main id="main" className="mx-auto max-w-3xl px-6 py-8">
        <div className="surface">
          <EmptyState
            icon={<CircleX size={22} />}
            title={t(copy.title)}
            description={t(copy.body)}
            action={
              <div className="flex flex-wrap justify-center gap-2">
                {kind === "error" ? (
                  <Button variant="secondary" icon={<RotateCw size={15} />} onClick={onRetry}>
                    {t("mtg.common.retry")}
                  </Button>
                ) : null}
                <Link
                  href="/meetings"
                  className="inline-flex h-10 items-center text-[0.875rem] font-bold text-[var(--accent-brand)] hover:underline"
                >
                  {t("mtg.workspace.backToList")}
                </Link>
              </div>
            }
          />
        </div>
      </main>
    </>
  );
}

/** Whether the system asks for dark, for the menu's label while the theme follows it. */
function usePrefersDark(): boolean {
  const [dark, setDark] = useState(false);
  useEffect(() => {
    const query = window.matchMedia("(prefers-color-scheme: dark)");
    const update = () => setDark(query.matches);
    update();
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);
  return dark;
}

type Dialog = "share" | "clip" | "export" | "delete" | "regenerate" | "organise" | "comments" | "recipients";

function Workspace({ detail, ws }: { detail: ReturnType<typeof useMeetingDetail>; ws: WorkspaceData }) {
  const t = useT();
  // The header's date on the viewer's own clock, once this is their machine.
  const zone = useViewerZone();
  const router = useRouter();
  const { refreshSessions, theme, set, user } = useStore();
  const prefersDark = usePrefersDark();
  const { folders } = useFolders();
  const { tags: tagRows } = useTags();
  const player = useRef<PlayerHandle>(null);

  const [tab, setTab] = useState<Tab>("summary");
  const [chatStarted, setChatStarted] = useState(false);
  useEffect(() => { if (tab === "ask") setChatStarted(true); }, [tab]);
  const [currentMs, setCurrentMs] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [focus, setFocus] = useState<{ id: string; nonce: number } | null>(null);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [renaming, setRenaming] = useState<WsParticipant | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [titleDraft, setTitleDraft] = useState<string | null>(null);
  const [videoTarget, setVideoTarget] = useState<HTMLDivElement | null>(null);
  const [showVideo, setShowVideo] = useState(true);
  const [mobilePane, setMobilePane] = useState<"notes" | "transcript">("notes");

  const { mutate } = detail;

  const seek = useCallback((ms: number) => player.current?.seek(ms, true), []);

  const hasTranscript = ws.utterances.length > 0;
  const status = String(ws.status);
  const preTranscript = PRE_TRANSCRIPT.includes(status) && !hasTranscript;
  const capturing = ["joining", "waiting_room", "capturing"].includes(status);
  // While the meeting is heard, and until its transcript of record is made
  // from the recording, the transcript column shows the live one: provisional,
  // then replaced by the full transcript once processing ends.
  const sharedPreview = ws.ownerUserId !== user.id;
  const live = useSessionLiveTranscript(ws.id, preTranscript && (ws.source === "bot" || ws.source === "browser"), 1_500, sharedPreview);
  const showLive = preTranscript && !live.accessDenied && (live.lines.length > 0 || capturing || !!live.notes);
  const { reload } = detail;
  useEffect(() => {
    if (sharedPreview && (live.accessDenied || (live.view && live.view !== ws.viewLevel) || (live.status && live.status !== ws.status))) {
      void reload();
    }
  }, [sharedPreview, live.accessDenied, live.view, live.status, ws.viewLevel, ws.status, reload]);
  // The live lines as transcript lines, so the transcript, the talk time and
  // the questions read them exactly as they will read the transcript of record.
  const liveLines = useMemo(() => liveUtterances(live.lines, ws.participants), [live.lines, ws.participants]);
  const lines = showLive ? liveLines : ws.utterances;
  const captureActive = capturing && !ws.savingRecording
    && live.active !== false
    && (live.status === null || ["joining", "waiting_room", "capturing"].includes(live.status))
    && (live.status !== "capturing" || live.insights?.running !== false);
  const insightsLive = showLive && captureActive;
  const showDraft = ["bot", "browser"].includes(ws.source) && !ws.summary
    && !["ready", "cancelled", "deleted"].includes(status) && !live.accessDenied;
  const notesState = useLiveMeetingNotes({ sessionId: ws.id, lines: live.lines, active: captureActive,
    enabled: showDraft, sharedNotes: sharedPreview ? live.notes : undefined });
  const insightsSource = useMemo(
    () => ({ participants: ws.participants, utterances: lines, durationSeconds: ws.durationSeconds,
      liveInsights: showLive ? live.insights : null, elapsedMs: live.elapsedMs }),
    [ws.participants, lines, ws.durationSeconds, showLive, live.insights, live.elapsedMs],
  );

  /** A citation: the transcript scrolls to the line, and the recording to its moment. */
  const cite = useCallback(
    (uid: string, liveStartMs?: number) => {
      const u = lines.find((x) => x.id === uid) ?? (liveStartMs === undefined ? undefined
        : lines.find(x => x.startMs <= liveStartMs && x.endMs >= liveStartMs));
      if (!u && liveStartMs === undefined) return;
      if (u) setFocus({ id: u.id, nonce: Date.now() });
      setMobilePane("transcript");
      player.current?.seek(u?.startMs ?? liveStartMs!);
    },
    [lines],
  );

  // /meetings/:id?u=<utterance> — a cross-meeting answer's or a task's
  // citation lands on the exact line it quoted (FR-ASK-002).
  const initialCite = useRef(false);
  useEffect(() => {
    if (initialCite.current || !ws.utterances.length) return;
    initialCite.current = true;
    const uid = new URLSearchParams(window.location.search).get("u");
    if (uid) window.setTimeout(() => cite(uid), 200);
  }, [ws.utterances.length, cite]);

  async function run(fn: () => Promise<unknown>, after?: () => void | Promise<void>) {
    setBusy(true);
    setError(null);
    try {
      await fn();
      await after?.();
    } catch (err) {
      setError(
        t(
          err instanceof ApiError && err.status === 403
            ? "mtg.workspace.errForbidden"
            : err instanceof ApiError && err.status === 409
              ? "mtg.workspace.errConflict"
              : "mtg.common.actionFailed",
        ),
      );
    } finally {
      setBusy(false);
    }
  }

  const retry = () => run(() => api(`/sessions/${ws.id}/retry`, { method: "POST", json: {} }), detail.restart);

  const regenerate = (template: string, length: string) =>
    run(
      () => api(`/sessions/${ws.id}/summary`, { method: "POST", json: { template, length } }),
      async () => {
        setDialog(null);
        setTab("summary");
        await detail.restart();
      },
    );

  const remove = () =>
    run(
      () => api(`/sessions/${ws.id}`, { method: "DELETE" }),
      () => {
        setDialog(null);
        void refreshSessions();
        router.push("/meetings");
      },
    );

  async function saveTitle() {
    const title = (titleDraft ?? "").trim();
    setTitleDraft(null);
    if (!title || title === ws.title) return;
    const before = ws.title;
    mutate((w) => ({ ...w, title }));
    try {
      await api(`/sessions/${ws.id}`, { method: "PATCH", json: { title } });
    } catch {
      mutate((w) => ({ ...w, title: before }));
      setError(t("mtg.workspace.titleFailed"));
    }
  }

  async function moveToFolder(folderId: string | null) {
    const before = ws.folderId;
    mutate((w) => ({ ...w, folderId }));
    try {
      await api(`/sessions/${ws.id}`, { method: "PATCH", json: { folder_id: folderId } });
    } catch {
      mutate((w) => ({ ...w, folderId: before }));
      setError(t("mtg.workspace.moveFailed"));
    }
  }

  // FR-MTG-006, from the menu: optimistic, put back if the server refuses.
  async function toggleFavorite() {
    const next = !ws.favorite;
    mutate((w) => ({ ...w, favorite: next }));
    try {
      await api(`/sessions/${ws.id}/favorite`, next ? { method: "PUT", json: {} } : { method: "DELETE" });
    } catch {
      mutate((w) => ({ ...w, favorite: !next }));
      setError(t("mtg.common.actionFailed"));
    }
  }

  async function renameSpeaker(p: { id: string; displayName: string }, name: string) {
    const displayName = name.trim();
    setRenaming(null);
    if (!displayName || displayName === p.displayName) return;
    const apply = (value: string) =>
      mutate((w) => ({
        ...w,
        participants: w.participants.map((x) => (x.id === p.id ? { ...x, displayName: value } : x)),
      }));
    apply(displayName);
    try {
      // FR-ASR-013: one rename, every utterance by that speaker — the
      // transcript, the exports and the next summary read names through it.
      await api(`/participants/${p.id}`, { method: "PATCH", json: { display_name: displayName } });
    } catch {
      apply(p.displayName);
      setError(t("mtg.workspace.renameFailed"));
    }
  }

  async function editUtterance(uid: string, text: string) {
    try {
      const res = await api<{ text: string }>(`/utterances/${uid}`, { method: "PATCH", json: { text } });
      // The server preserves the recogniser's original and flags the summary
      // stale (§10.5), which raises the regeneration banner.
      mutate((w) => ({
        ...w,
        summaryStale: true,
        utterances: w.utterances.map((u) => (u.id === uid ? { ...u, text: res.text, edited: true } : u)),
      }));
    } catch (err) {
      setError(t("mtg.workspace.editFailed"));
      throw err;
    }
  }

  const summarising = status === "transcribed" || status === "summarising";
  const failed = status === "failed";
  const cancelled = status === "cancelled";
  // Never recorded: nothing to resume from, and no bot goes back to a meeting that is over.
  // Nothing to run again: a meeting never recorded, or a room nobody came to.
  const canRetry = failed && ws.canWrite && ws.failureCode !== "not_recorded" && ws.failureCode !== "no_one_joined";
  const dark = theme === "dark" || (theme === "system" && prefersDark);
  const title = ws.title || t("mtg.common.untitled");

  // ---- quiet lines under the header -------------------------------------
  const note = "flex items-start gap-1.5 text-[0.75rem] leading-5 text-[var(--muted)]";
  const noteIcon = "mt-[0.1875rem] shrink-0";
  const notes: ReactNode[] = [];
  if (failed) {
    notes.push(
      <p key="failed" className={note}>
        <span>
          {failureMessage(ws.failureCode, t.locale)}
          {canRetry ? (
            <>
              <span aria-hidden> · </span>
              <button
                type="button"
                onClick={() => void retry()}
                disabled={busy}
                title={hasTranscript ? t("mtg.workspace.failedWithTranscript") : t("mtg.workspace.failedNoTranscript")}
                className="font-medium text-[var(--accent-brand)] hover:underline disabled:opacity-60"
              >
                {busy ? t("mtg.workspace.retrying") : t("mtg.common.retry")}
              </button>
            </>
          ) : null}
        </span>
      </p>,
    );
  }
  if (cancelled) {
    notes.push(
      <p key="cancelled" className={note}>
        {t("mtg.workspace.cancelledTitle")} — {t("mtg.workspace.cancelledBody")}
      </p>,
    );
  }
  // NFR-010: a stage past its hard ceiling says so, instead of looking hung.
  if (ws.delayedAt && !failed && !cancelled && status !== "ready") {
    notes.push(
      <p key="delayed" role="status" className={note}>
        <TriangleAlert size={13} className={`${noteIcon} text-[var(--color-warn)]`} />
        {t("mtg.workspace.delayed")}
      </p>,
    );
  }
  if (summarising && hasTranscript) {
    notes.push(
      <p key="summarising" role="status" className={note}>
        <span className={noteIcon}>
          <Spinner size={12} />
        </span>
        {t("mtg.workspace.summarising")}
      </p>,
    );
  }
  // FR-ASR-011: an honest gap over a confident wrong attribution.
  if (hasTranscript && ws.diarized === false) {
    notes.push(
      <p key="diarized" role="note" className={note}>
        {t("mtg.workspace.notDiarized")}
      </p>,
    );
  }
  // §8.2: no recording arrived from the meeting bot, so the bot's own live
  // transcript is the record. With a recording, the live text may still be the
  // record (TRANSCRIPT_SOURCE=provider), but then there is a recording to play.
  // FR-MTG-005: the owner shares less than all of it with this reader. Said
  // once, so a missing transcript or recording reads as a choice, not a fault.
  if (ws.viewLevel !== "full") {
    notes.push(
      <p key="view-level" role="note" className={note}>
        {t(ws.viewLevel === "summary" ? "mtg.workspace.viewSummaryOnly" : "mtg.workspace.viewNoRecording")}
      </p>,
    );
  } else if (hasTranscript && ws.transcriptSource === "bot" && !detail.mediaUrl) {
    notes.push(
      <p key="bot" role="note" className={note}>
        {t("mtg.workspace.botTranscript")}
      </p>,
    );
  } else if (!detail.mediaUrl && !preTranscript && !cancelled) {
    // No player bar with nothing to play: one quiet line says why instead.
    notes.push(
      <p key="no-media" role="note" className={note}>
        {t("mtg.player.noRecording")}
      </p>,
    );
  }
  if (detail.refreshFailed) {
    notes.push(
      <p key="refresh" role="status" className={note}>
        <TriangleAlert size={13} className={`${noteIcon} text-[var(--color-warn)]`} />
        <span>
          {t("mtg.workspace.refreshFailed")}{" "}
          <button
            type="button"
            onClick={() => void detail.reload()}
            className="font-medium text-[var(--accent-brand)] hover:underline"
          >
            {t("mtg.workspace.refresh")}
          </button>
        </span>
      </p>,
    );
  }

  // ---- the "⋯" menu ------------------------------------------------------
  // Dark mode first and delete last, as in the existing app; the page's other
  // actions between them.
  const items: MeetingMenuItem[] = [];
  const add = (item: MeetingMenuItem, when = true) => {
    if (when) items.push(item);
  };
  add({
    key: "theme",
    label: dark ? t("mtg.workspace.lightMode") : t("mtg.workspace.darkMode"),
    icon: dark ? <Sun size={16} /> : <Moon size={16} />,
    onSelect: () => set("theme", dark ? "light" : "dark"),
  });
  const firstAction = items.length;
  add({ key: "rename", label: t("mtg.workspace.editTitle"), icon: <Pencil size={16} />, onSelect: () => setTitleDraft(ws.title) }, ws.canWrite);
  // Everyone who can open the meeting sees who else can (FR-MTG-005); only A1/A2 change it — the dialog asks the server.
  add({ key: "share", label: t("mtg.common.share"), icon: <Share2 size={16} />, onSelect: () => setDialog("share") }, true);
  add(
    { key: "clip", label: t("mtg.share.titleClip"), icon: <Clip size={16} />, onSelect: () => setDialog("clip") },
    ws.canWrite && hasTranscript,
  );
  add({ key: "export", label: t("mtg.common.export"), icon: <Download size={16} />, onSelect: () => setDialog("export") }, hasTranscript);
  add({
    key: "favorite",
    label: ws.favorite ? t("mtg.favorite.remove") : t("mtg.favorite.add"),
    icon: <Heart size={16} variant={ws.favorite ? "Bold" : "Linear"} />,
    onSelect: () => void toggleFavorite(),
  });
  add(
    { key: "organise", label: t("mtg.workspace.organise"), icon: <Folder size={16} />, onSelect: () => setDialog("organise") },
    ws.canWrite,
  );
  // FR-MTG-008: comments anchored to a moment in the recording.
  add({
    key: "comments",
    label: t("mtg.common.comments"),
    icon: <MessageSquareQuote size={16} />,
    onSelect: () => setDialog("comments"),
  });
  // C20: who receives this meeting's summary.
  add(
    { key: "recipients", label: t("mtg.workspace.recipients"), icon: <Mail size={16} />, onSelect: () => setDialog("recipients") },
    ws.canWrite && !cancelled,
  );
  add(
    { key: "regenerate", label: t("mtg.regenerate.title"), icon: <Sparkles size={16} />, onSelect: () => setDialog("regenerate") },
    ws.canWrite && hasTranscript,
  );
  add({ key: "retry", label: t("mtg.common.retry"), icon: <RotateCw size={16} />, onSelect: () => void retry() }, canRetry);
  if (items.length > firstAction) items[firstAction] = { ...items[firstAction], separatorBefore: true };
  add(
    {
      key: "delete",
      label: t("mtg.row.delete"),
      icon: <Trash2 size={16} />,
      danger: true,
      separatorBefore: true,
      onSelect: () => setDialog("delete"),
    },
    ws.canWrite,
  );

  // ---- the tabs ----------------------------------------------------------
  const tabs: { v: Tab; label: string; icon: ReactNode }[] = [
    { v: "summary", label: t("mtg.common.summary"), icon: <ClipboardText size={16} /> },
    { v: "tasks", label: t("mtg.common.tasks"), icon: <CheckSquare size={16} /> },
    { v: "ask", label: t("mtg.workspace.tabAsk", { brand: SHORT_BRAND }), icon: <Sparkles size={16} /> },
    { v: "insights", label: t("mtg.workspace.tabInsights"), icon: <BarChart size={16} /> },
  ];
  const openTasks = ws.actions.filter((a) => a.status === "open").length
    + (showDraft ? notesState.notes?.action_items.length ?? 0 : 0);

  /** Arrow keys move between tabs — in RTL the left arrow is "next" — and Home/End jump to the ends. */
  function onTabKey(e: KeyboardEvent<HTMLDivElement>) {
    const i = tabs.findIndex((x) => x.v === tab);
    const rtl = t.dir === "rtl";
    const next =
      e.key === (rtl ? "ArrowLeft" : "ArrowRight")
        ? (i + 1) % tabs.length
        : e.key === (rtl ? "ArrowRight" : "ArrowLeft")
          ? (i - 1 + tabs.length) % tabs.length
          : e.key === "Home"
            ? 0
            : e.key === "End"
              ? tabs.length - 1
              : -1;
    if (next < 0) return;
    e.preventDefault();
    setTab(tabs[next].v);
    document.getElementById(`tab-${tabs[next].v}`)?.focus();
  }

  return (
    <div className="flex h-[calc(100dvh-var(--mobile-nav-height,0px)-var(--mobile-header-height,0px))] min-h-0 flex-col bg-[var(--surface)]" data-testid="meeting-workspace">
      {/* Header: back, the title over its date and language, and "⋯". */}
      <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2 border-b border-[var(--line)] px-4 py-3 lg:px-6">
        <Link
          href="/meetings"
          aria-label={t("mtg.workspace.backToList")}
          title={t("mtg.workspace.backToList")}
          className="grid size-9 shrink-0 place-items-center rounded-lg text-[var(--ink-2)] transition hover:bg-[var(--sunken)] hover:text-[var(--ink)]"
        >
          {/* ArrowLeft is "back" in English and, mirrored, "→" — back — in Hebrew. */}
          <ArrowLeft size={22} className="rtl:rotate-180" />
        </Link>

        <div className="min-w-0 flex-1 basis-[calc(100%-4rem)] sm:basis-0">
          {titleDraft !== null ? (
            <form
              className="flex items-center gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                void saveTitle();
              }}
            >
              <input
                autoFocus
                dir="auto"
                value={titleDraft}
                onChange={(e) => setTitleDraft(e.target.value)}
                onKeyDown={(e) => e.key === "Escape" && setTitleDraft(null)}
                maxLength={300}
                aria-label={t("mtg.workspace.titleLabel")}
                className="field h-8 min-w-0 flex-1 text-[0.9375rem]"
              />
              <Button size="sm" type="submit">
                {t("common.save")}
              </Button>
              <Button size="sm" type="button" variant="ghost" onClick={() => setTitleDraft(null)}>
                {t("common.cancel")}
              </Button>
            </form>
          ) : (
            <h1 className="truncate text-[1rem] font-bold leading-6 text-[var(--ink)]">
              <bdi>{title}</bdi>
            </h1>
          )}
          <p className="flex flex-wrap items-center gap-x-3 text-[0.75rem] leading-5 text-[var(--muted)]">
            {/* The long month, as the meeting page of the app we match writes it, on the viewer's clock. */}
            <span title={sourceLabel(ws.source, t.locale)}>{formatLongDate(ws.startedAt, t.locale, zone)}</span>
            {ws.durationSeconds > 0 ? <bdi dir="ltr">{formatClock(ws.durationSeconds * 1000)}</bdi> : null}
            {ws.participants.length > 0 ? (
              <span className="inline-flex items-center gap-1" title={ws.participants.map((p) => p.displayName).join(", ")}>
                <Users size={12} />
                <bdi>{ws.participants.length}</bdi>
                <span className="sr-only">{t("mtg.row.participants")}</span>
              </span>
            ) : null}
            {/* The meeting's language; "English" reads the same in both interfaces. */}
            <span className="inline-flex items-center gap-1">
              <Globe size={12} />
              {ws.language === "he" ? t("mtg.workspace.languageHe") : "English"}
            </span>
          </p>
        </div>

        <div className="ms-auto flex shrink-0 items-center gap-2">
          {ws.mediaKind === "video" && detail.mediaUrl ? <button type="button" aria-pressed={showVideo}
            onClick={() => {
              if (mobilePane === "transcript" && window.matchMedia("(max-width: 1023px)").matches) {
                setMobilePane("notes"); setShowVideo(true);
              } else setShowVideo(v => !v);
            }} title={t("mtg.workspace.video")}
            className={`grid size-9 place-items-center rounded-lg border ${showVideo ? "border-[var(--color-brand-300)] bg-[var(--tint-brand)] text-[var(--accent-brand)]" : "border-[var(--line)] text-[var(--muted)]"}`}>
            <Video size={18} /><span className="sr-only">{t("mtg.workspace.video")}</span>
          </button> : null}
          {/* Play only when there is something to play — never a dead button mid-meeting. */}
          {detail.mediaUrl ? <Button size="sm" variant="secondary" onClick={() => player.current?.toggle()}
            icon={playing ? <Pause size={16} /> : <Play size={16} />}>
            {playing ? t("mtg.player.pause") : t("mtg.player.play")}
          </Button> : null}
          <Button size="sm" icon={<Share2 size={16} />} onClick={() => setDialog("share")}>{t("mtg.common.share")}</Button>
          <MeetingMenu label={t("mtg.row.menu", { title })} items={items} />
        </div>
      </div>

      <main id="main" className="flex min-h-0 flex-1 flex-col">
        {notes.length ? <div className="shrink-0 space-y-0.5 px-4 py-2 lg:px-6">{notes}</div> : null}
        <div className="flex shrink-0 gap-1 border-b border-[var(--line)] px-4 py-2 lg:hidden" aria-label={t("mtg.workspace.panelLabel")}>
          {(["notes", "transcript"] as const).map(pane => <button key={pane} type="button" aria-pressed={mobilePane === pane}
            onClick={() => setMobilePane(pane)} aria-controls={`meeting-${pane}`}
            className={`flex h-8 flex-1 items-center justify-center gap-2 rounded-md text-[0.8125rem] font-medium ${mobilePane === pane ? "bg-[var(--tint-brand)] text-[var(--accent-brand-strong)]" : "text-[var(--muted)]"}`}>
            {pane === "notes" ? <ClipboardText size={16} /> : <FileText size={16} />}{pane === "notes" ? t("mtg.workspace.notes") : t("mtg.common.transcript")}
          </button>)}
        </div>

        <div className="flex min-h-0 flex-1 flex-col lg:flex-row">
          {/* The live clock appears before speech; full-meeting totals continue
              even when older captions leave the transcript preview. */}
          {showLive || lines.length || ws.tags.length ? (
            <aside aria-label={t("mtg.insights.talkTime")} className="hidden w-[16rem] shrink-0 overflow-y-auto scroll-thin border-e border-[var(--line)] bg-[var(--page)] px-3 py-5 xl:block">
              <InsightsPanel ws={insightsSource} onCite={cite} compact live={insightsLive} reconnecting={live.state === "error"} />
              {ws.tags.length ? <div className={`flex flex-wrap gap-1.5 ${lines.length ? "mt-5 border-t border-[var(--line)] pt-4" : ""}`}>{ws.tags.map(tag => <span key={tag} className="rounded bg-[var(--tint-brand)] px-2 py-1 text-[0.6875rem] text-[var(--accent-brand)]">#{tag}</span>)}</div> : null}
            </aside>
          ) : null}
          {/* Main panel — inline start. */}
          <section id="meeting-notes" aria-label={t("mtg.workspace.panelLabel")} className={`${mobilePane === "notes" ? "flex" : "hidden lg:flex"} min-h-0 min-w-0 flex-1 flex-col`}>
            {ws.mediaKind === "video" ? <div className={showVideo && detail.mediaUrl ? "shrink-0 border-b border-[var(--line)] bg-black" : "hidden"}>
              <div ref={setVideoTarget} className="mx-auto aspect-video max-h-[34dvh] w-full" data-testid="meeting-video" />
            </div> : null}
            {preTranscript && !cancelled ? (
              <div className="shrink-0 px-4 pb-3 pt-4 lg:px-6">
                <StageProgress
                  sessionId={ws.id}
                  status={status}
                  source={ws.source}
                  scheduledAt={ws.scheduledAt}
                  compact
                  canStop={ws.canWrite}
                  saving={ws.savingRecording}
                  onStopped={() => void detail.reload()}
                />
              </div>
            ) : null}

            <div
              role="tablist"
              aria-label={t("mtg.workspace.panelLabel")}
              onKeyDown={onTabKey}
              // The divider is drawn inside the row (an inset shadow), so the active
              // tab's underline covers it without reaching outside — a tab pushed
              // past the edge made this sideways-scrolling row scroll vertically too.
              className="flex shrink-0 gap-1 overflow-x-auto overflow-y-hidden px-4 shadow-[inset_0_-1px_0_var(--line)] lg:px-6"
            >
              {tabs.map((x) => (
                <button
                  key={x.v}
                  id={`tab-${x.v}`}
                  type="button"
                  role="tab"
                  aria-selected={tab === x.v}
                  aria-controls={`panel-${x.v}`}
                  tabIndex={tab === x.v ? 0 : -1}
                  onClick={() => setTab(x.v)}
                  // One colour for every tab, its icon included: the brand accent
                  // and an underline for the open one, muted for the rest. The
                  // colour is in the content (speakers, figures), not the tabs.
                  className={`inline-flex shrink-0 items-center gap-1.5 border-b-2 px-3 py-3 text-[0.875rem] font-medium transition-colors ${
                    tab === x.v
                      ? "border-[var(--accent-brand)] text-[var(--accent-brand-strong)]"
                      : "border-transparent text-[var(--muted)] hover:text-[var(--ink)]"
                  }`}
                >
                  <span aria-hidden className="shrink-0">{x.icon}</span>
                  {x.label}
                  {x.v === "tasks" && openTasks ? (
                    <span className="rounded-full bg-[var(--tint-brand)] px-1.5 text-[0.6875rem] text-[var(--accent-brand-strong)]">
                      <bdi>{openTasks}</bdi>
                    </span>
                  ) : null}
                </button>
              ))}
            </div>

            <div
              id={`panel-${tab}`}
              role="tabpanel"
              aria-labelledby={`tab-${tab}`}
              tabIndex={tab === "ask" ? undefined : 0}
              className={
                tab === "ask" ? "flex min-h-0 flex-1 flex-col" : "min-h-0 flex-1 overflow-y-auto scroll-thin px-4 py-5 lg:px-6"
              }
            >
              {/* While the meeting is heard, the summary tab shows its live notes;
                  the summary of record replaces them once the recording is processed. */}
              {tab === "summary" && showDraft ? (
                <div className="space-y-5">
                  <LiveMeetingNotesView notesState={notesState} active={captureActive}
                    liveState={!captureActive ? "off" : live.state === "error" ? "unavailable" : "listening"} />
                </div>
              ) : null}
              {tab === "summary" && !showDraft && (
                <SummaryPanel
                  ws={ws}
                  onCite={cite}
                  onRegenerate={() => setDialog("regenerate")}
                  onReload={() => void detail.reload()}
                  onSaved={(summary) => mutate((w) => ({ ...w, summary }))}
                  onError={setError}
                />
              )}
              {tab === "tasks" && (
                <div>
                  {showDraft ? <LiveTasks draft={notesState} active={captureActive} /> : null}
                  {showDraft && ws.actions.length ? <h2 className="mb-3 text-[0.875rem] font-bold">{t("mtg.actions.savedTitle")}</h2> : null}
                  <ActionItemsPanel
                    ws={ws}
                    hideEmpty={showDraft}
                    onCite={cite}
                    onChange={(actions) => mutate((w) => ({ ...w, actions }))}
                    onError={setError}
                  />
                </div>
              )}
              <div className={tab === "ask" ? "flex min-h-0 flex-1 flex-col" : "hidden"}>
                {(tab === "ask" || chatStarted) && ws.viewLevel !== "summary" ? <ChatPanel key={ws.id} sessionId={ws.id}
                  enabled={!live.accessDenied && (hasTranscript || live.lines.length > 0)}
                  phase={hasTranscript ? "final" : captureActive ? "live" : showDraft ? "processing" : "waiting"}
                  onCite={cite} /> : tab === "ask" ? <p className="py-6 text-[0.875rem] text-[var(--muted)]">{t("mtg.chat.transcriptRequired")}</p> : null}
              </div>
              {tab === "insights" && <InsightsPanel ws={insightsSource} onCite={cite} live={insightsLive} reconnecting={live.state === "error"} />}
            </div>
          </section>

          {/* Transcript panel — inline end, about 520 px wide on a large screen. */}
          <section
            id="meeting-transcript"
            aria-label={t("mtg.common.transcript")}
            className={`${mobilePane === "transcript" ? "flex" : "hidden lg:flex"} min-h-0 min-w-0 flex-1 flex-col border-[var(--line)] lg:w-[22rem] lg:flex-none lg:border-s 2xl:w-[26rem]`}
          >
            {/* FR-MTG-001/002/010: the recording — audio, or video — with speed and skip-silence. */}
            <div className="shrink-0 px-4 pb-3 pt-4">
              <h2 className="flex items-center gap-2 text-[0.9375rem] font-bold text-[var(--ink)]">
                <FileText size={18} className="text-[var(--accent-brand)]" />
                {t("mtg.common.transcript")}
                {showLive && captureActive ? (
                  <span className="inline-flex items-center gap-1.5 rounded-full bg-[var(--color-danger-soft)] px-2 py-0.5 text-[0.6875rem] font-bold text-[var(--color-danger)]">
                    <span aria-hidden className="size-1.5 animate-pulse rounded-full bg-[var(--color-danger)]" />
                    {t("mtg.insights.live")}
                  </span>
                ) : null}
              </h2>
              {/* ADR-03: the live text is a preview; the record is made from the recording. */}
              {showLive ? <p className="mt-0.5 text-[0.6875rem] leading-4 text-[var(--faint)]">{t("cap.liveAssistant.transcript.provisional")}</p> : null}
            </div>
            {/* One transcript for both: the live preview reads exactly as the record will. */}
            <TranscriptPane
              utterances={lines}
              participants={ws.participants}
              currentMs={currentMs}
              playing={playing}
              canWrite={ws.canWrite}
              onSeek={seek}
              onEdit={editUtterance}
              onRename={setRenaming}
              focus={focus}
              language={ws.language}
              live={showLive}
              empty={showLive && captureActive ? (
                <p role="status" className="flex items-center gap-2 px-4 py-3 text-[0.75rem] text-[var(--muted)]">
                  {live.state === "error" ? t("cap.liveAssistant.transcript.unavailable") : <><Spinner size={12} /> {t("cap.liveAssistant.transcript.listening")}</>}
                </p>
              ) : undefined}
            />
          </section>
        </div>
      </main>
      {/* The player bar only when there is a recording; mounted either way, so
          the handle and the video's place survive the recording arriving. */}
      <div className={`z-20 shrink-0 border-t border-[var(--line)] bg-[var(--surface)] px-2 shadow-[0_-2px_12px_#00000006] lg:px-5 ${detail.mediaUrl ? "" : "hidden"}`} data-testid="meeting-playback">
        <MediaPlayer ref={player} sessionId={ws.id} src={detail.mediaUrl} kind={ws.mediaKind}
          videoTarget={videoTarget} durationMs={ws.durationSeconds * 1000} canDownload={ws.canDownload}
          onTime={setCurrentMs} onPlayingChange={setPlaying} onMediaError={detail.refreshMedia} />
      </div>

      <ShareDialog
        open={dialog === "share" || dialog === "clip"}
        clip={dialog === "clip"}
        onClose={() => setDialog(null)}
        sessionId={ws.id}
        sessionTitle={ws.title}
        utterances={ws.utterances}
      />
      <ExportDialog
        open={dialog === "export"}
        onClose={() => setDialog(null)}
        sessionId={ws.id}
        canDownload={ws.canDownload}
      />
      <ConfirmDeleteDialog open={dialog === "delete"} onClose={() => setDialog(null)} onConfirm={remove} busy={busy} title={ws.title} />
      <RegenerateDialog
        open={dialog === "regenerate"}
        onClose={() => setDialog(null)}
        onConfirm={regenerate}
        busy={busy}
        edited={!!(ws.summary?.editedAt || ws.summary?.adoptedAt)}
      />
      <RenameSpeakerDialog participant={renaming} onClose={() => setRenaming(null)} onSave={renameSpeaker} />
      {/* FR-MTG-006: the folder and the tags, from the menu. */}
      <Modal open={dialog === "organise"} onClose={() => setDialog(null)} title={t("mtg.workspace.organise")} subtitle={ws.title || undefined}>
        <div className="space-y-4">
          <FolderSelect value={ws.folderId} folders={folders} onChange={(id) => void moveToFolder(id)} />
          <TagEditor
            sessionId={ws.id}
            tags={ws.tags}
            suggestions={tagRows.map((row) => row.tag)}
            onChange={(tags) => mutate((w) => ({ ...w, tags }))}
          />
        </div>
      </Modal>
      <Modal
        open={dialog === "comments"}
        onClose={() => setDialog(null)}
        title={t("mtg.common.comments")}
        subtitle={ws.title || undefined}
        width="lg"
      >
        <CommentsPanel sessionId={ws.id} cursorMs={currentMs} onSeek={seek} />
      </Modal>
      <Modal
        open={dialog === "recipients"}
        onClose={() => setDialog(null)}
        title={t("mtg.workspace.recipients")}
        subtitle={ws.title || undefined}
        width="lg"
      >
        <RecipientsPanel sessionId={ws.id} />
      </Modal>

      {error ? (
        <button
          type="button"
          role="alert"
          onClick={() => setError(null)}
          className="mobile-bottom-clearance fixed inset-x-0 bottom-6 z-50 mx-auto w-fit max-w-[calc(100%-2rem)] rounded-xl bg-[var(--color-danger-solid)] px-4 py-2.5 text-[0.8125rem] text-white shadow-[var(--shadow-pop)]"
        >
          {error}
        </button>
      ) : null}
    </div>
  );
}
