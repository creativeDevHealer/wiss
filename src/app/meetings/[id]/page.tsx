"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { use, useCallback, useEffect, useRef, useState, type KeyboardEvent } from "react";
import { MeetingDetailRouteLoading } from "@/components/skeletons/routes";
import {
  ConfirmDeleteDialog,
  ExportDialog,
  RegenerateDialog,
  RenameSpeakerDialog,
  ShareDialog,
} from "@/components/meetings/MeetingActions";
import {
  CommentsPanel,
  FavoriteButton,
  FolderSelect,
  TagEditor,
  useFolders,
  useTags,
} from "@/components/meetings/Organise";
import { StatusBadge } from "@/components/meetings/MeetingRow";
import { useMeetingDetail } from "@/components/meetings/useMeetingDetail";
import { StageProgress } from "@/components/meetings/StageProgress";
import { MediaPlayer, type PlayerHandle } from "@/components/meetings/MediaPlayer";
import { TranscriptPane } from "@/components/meetings/TranscriptPane";
import { SummaryPanel } from "@/components/meetings/SummaryPanel";
import { ActionItemsPanel } from "@/components/meetings/ActionItems";
import { ChatPanel } from "@/components/meetings/ChatPanel";
import { PRE_TRANSCRIPT, type Workspace as WorkspaceData, type WsParticipant } from "@/components/meetings/detail";
import { RecipientsPanel } from "@/components/delivery/RecipientsPanel";
import {
  CircleX,
  Clip,
  Download,
  ListChecks,
  MessageSquare,
  MessageSquareQuote,
  Pencil,
  RotateCw,
  Share2,
  Sparkles,
  Trash2,
  TriangleAlert,
  Users,
} from "@/components/icons";
import { PageHeader } from "@/components/shell/PageHeader";
import { Button } from "@/components/ui/Button";
import { EmptyState } from "@/components/ui/primitives";
import { Spinner } from "@/components/ui/Spinner";
import { failureMessage, formatDateTime, formatDuration, sourceLabel } from "@/lib/format";
import { useT } from "@/lib/i18n/client";
import type { TKey } from "@/lib/i18n/translate";
import { ApiError, api, useStore } from "@/lib/store";

/**
 * The meeting workspace. /meetings/:id — §7 of the requirements.
 *
 * States, each its own screen: loading; not found; not shared with you;
 * deleted; could not load (with retry); processing by stage (capture or upload
 * → transcribing → summarising, C13 progress over SSE); partial (the
 * transcript is ready while the summary is written); failed with its reason
 * and a retry; cancelled; ready.
 */

type Tab = "summary" | "tasks" | "chat" | "comments";
const TABS: { v: Tab; label: TKey; icon: React.ReactNode }[] = [
  { v: "summary", label: "mtg.common.summary", icon: <Sparkles size={14} /> },
  { v: "tasks", label: "mtg.common.tasks", icon: <ListChecks size={14} /> },
  { v: "chat", label: "mtg.workspace.tabChat", icon: <MessageSquare size={14} /> },
  // FR-MTG-008: comments anchored to a moment in the recording.
  { v: "comments", label: "mtg.common.comments", icon: <MessageSquareQuote size={14} /> },
];

export default function MeetingPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const detail = useMeetingDetail(id);

  // The same component loading.tsx shows during navigation, so the hand-over
  // from route loading to data loading moves nothing.
  if (detail.status === "loading") return <MeetingDetailRouteLoading />;
  if (detail.status !== "ready" || !detail.ws) {
    return <Unavailable kind={detail.status} onRetry={() => void detail.reload()} />;
  }
  return <Workspace detail={detail} ws={detail.ws} />;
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

function Workspace({ detail, ws }: { detail: ReturnType<typeof useMeetingDetail>; ws: WorkspaceData }) {
  const t = useT();
  const router = useRouter();
  const { refreshSessions } = useStore();
  const { folders } = useFolders();
  const { tags: tagRows } = useTags();
  const player = useRef<PlayerHandle>(null);

  const [tab, setTab] = useState<Tab>("summary");
  const [currentMs, setCurrentMs] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [focus, setFocus] = useState<{ id: string; nonce: number } | null>(null);
  const [dialog, setDialog] = useState<null | "share" | "clip" | "export" | "delete" | "regenerate">(null);
  const [renaming, setRenaming] = useState<WsParticipant | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [titleDraft, setTitleDraft] = useState<string | null>(null);

  const { mutate } = detail;

  const seek = useCallback((ms: number) => player.current?.seek(ms, true), []);

  /** A citation: the transcript scrolls to the line, and the recording to its moment. */
  const cite = useCallback(
    (uid: string) => {
      const u = ws.utterances.find((x) => x.id === uid);
      if (!u) return;
      setFocus({ id: uid, nonce: Date.now() });
      player.current?.seek(u.startMs);
    },
    [ws.utterances],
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

  const hasTranscript = ws.utterances.length > 0;
  const status = String(ws.status);
  const preTranscript = PRE_TRANSCRIPT.includes(status) && !hasTranscript;
  const summarising = status === "transcribed" || status === "summarising";
  const failed = status === "failed";
  const cancelled = status === "cancelled";
  const showWorkspace = hasTranscript && !cancelled;

  const panels = (
    <div className="surface overflow-hidden">
      <div
        role="tablist"
        aria-label={t("mtg.workspace.panelLabel")}
        className="flex border-b border-[var(--line)]"
        onKeyDown={(e: KeyboardEvent<HTMLDivElement>) => {
          // Arrow keys move between tabs; in RTL, the left arrow is "next".
          const i = TABS.findIndex((x) => x.v === tab);
          const rtl = t.dir === "rtl";
          const forward = e.key === (rtl ? "ArrowLeft" : "ArrowRight");
          const back = e.key === (rtl ? "ArrowRight" : "ArrowLeft");
          if (!forward && !back) return;
          const next = TABS[(i + (forward ? 1 : -1) + TABS.length) % TABS.length];
          setTab(next.v);
          document.getElementById(`tab-${next.v}`)?.focus();
        }}
      >
        {TABS.map((x) => (
          <button
            key={x.v}
            id={`tab-${x.v}`}
            role="tab"
            aria-selected={tab === x.v}
            aria-controls={`panel-${x.v}`}
            tabIndex={tab === x.v ? 0 : -1}
            onClick={() => setTab(x.v)}
            className={`flex flex-1 items-center justify-center gap-1.5 border-b-2 py-3 text-[0.8125rem] font-bold transition ${
              tab === x.v
                ? "border-[var(--color-brand-600)] text-[var(--accent-brand-strong)]"
                : "border-transparent text-[var(--muted)] hover:text-[var(--ink)]"
            }`}
          >
            {x.icon}
            {t(x.label)}
            {x.v === "tasks" && ws.actions.some((a) => a.status === "open") ? (
              <span className="rounded-full bg-[var(--tint-brand)] px-1.5 text-[0.6875rem]">
                <bdi>{ws.actions.filter((a) => a.status === "open").length}</bdi>
              </span>
            ) : null}
          </button>
        ))}
      </div>
      <div id={`panel-${tab}`} role="tabpanel" aria-labelledby={`tab-${tab}`} className="max-h-[40rem] overflow-y-auto scroll-thin p-4">
        {tab === "summary" && (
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
          <ActionItemsPanel
            ws={ws}
            onCite={cite}
            onChange={(actions) => mutate((w) => ({ ...w, actions }))}
            onError={setError}
          />
        )}
        {tab === "chat" && <ChatPanel sessionId={ws.id} enabled={hasTranscript} onCite={cite} />}
        {tab === "comments" && <CommentsPanel sessionId={ws.id} cursorMs={currentMs} onSeek={seek} />}
      </div>
    </div>
  );

  const transcript = (
    <TranscriptPane
      utterances={ws.utterances}
      participants={ws.participants}
      currentMs={currentMs}
      playing={playing}
      canWrite={ws.canWrite}
      onSeek={seek}
      onEdit={editUtterance}
      onRename={setRenaming}
      focus={focus}
      heightClass={ws.mediaKind === "video" ? "max-h-[36rem]" : "max-h-[32rem]"}
    />
  );

  const playerEl = (
    <MediaPlayer
      ref={player}
      sessionId={ws.id}
      src={detail.mediaUrl}
      kind={ws.mediaKind}
      durationMs={ws.durationSeconds * 1000}
      canDownload={ws.canDownload}
      onTime={setCurrentMs}
      onPlayingChange={setPlaying}
      onMediaError={detail.refreshMedia}
      className={ws.mediaKind === "video" ? "" : "border-t border-[var(--line)]"}
    />
  );

  return (
    <>
      <PageHeader title={ws.title || t("mtg.common.untitled")} backHref="/meetings" />

      <main id="main" className="mx-auto max-w-6xl px-6 py-6">
        {/* Header strip */}
        <div className="surface mb-5 flex flex-wrap items-center gap-x-5 gap-y-2 px-5 py-4 text-[0.8125rem] text-[var(--muted)]">
          {titleDraft !== null ? (
            <form
              className="flex basis-full items-center gap-2"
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
                className="field h-9 flex-1 text-[0.9375rem]"
              />
              <Button size="sm" type="submit">
                {t("common.save")}
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setTitleDraft(null)}>
                {t("common.cancel")}
              </Button>
            </form>
          ) : ws.canWrite ? (
            <button
              type="button"
              onClick={() => setTitleDraft(ws.title)}
              className="inline-flex items-center gap-1.5 text-[0.75rem] text-[var(--muted)] hover:text-[var(--ink)]"
            >
              <Pencil size={12} /> {t("mtg.workspace.editTitle")}
            </button>
          ) : null}
          <StatusBadge session={{ status, failureCode: ws.failureCode }} />
          <span>{formatDateTime(ws.startedAt, t.locale)}</span>
          {ws.durationSeconds > 0 ? <span>{formatDuration(ws.durationSeconds, t.locale)}</span> : null}
          <span>{sourceLabel(ws.source, t.locale)}</span>
          {/* The meeting's language; "English" reads the same in both interfaces. */}
          <span>{ws.language === "he" ? t("mtg.workspace.languageHe") : "English"}</span>
          {ws.participants.length > 0 ? (
            <span className="inline-flex items-center gap-1.5">
              <Users size={13} />
              <bdi>{ws.participants.map((p) => p.displayName).join(", ")}</bdi>
            </span>
          ) : null}

          <div className="ms-auto flex items-center gap-1.5">
            {ws.canWrite ? (
              <FolderSelect value={ws.folderId} folders={folders} onChange={(id) => void moveToFolder(id)} />
            ) : null}
            <FavoriteButton
              sessionId={ws.id}
              favorite={ws.favorite}
              onChange={(favorite) => mutate((w) => ({ ...w, favorite }))}
            />
            {ws.canWrite ? (
              <IconAction icon={<Share2 size={15} />} label={t("mtg.common.share")} onClick={() => setDialog("share")} />
            ) : null}
            <IconAction
              icon={<Download size={15} />}
              label={t("mtg.common.export")}
              onClick={() => setDialog("export")}
              disabled={!hasTranscript}
            />
            {ws.canWrite ? (
              <IconAction
                icon={<Clip size={15} />}
                label={t("mtg.share.titleClip")}
                onClick={() => setDialog("clip")}
                disabled={!hasTranscript}
              />
            ) : null}
            {ws.canWrite ? (
              <IconAction icon={<Trash2 size={15} />} label={t("mtg.common.delete")} danger onClick={() => setDialog("delete")} />
            ) : null}
          </div>
          {ws.canWrite ? (
            <div className="basis-full border-t border-[var(--line)] pt-2.5">
              <TagEditor
                sessionId={ws.id}
                tags={ws.tags}
                suggestions={tagRows.map((row) => row.tag)}
                onChange={(tags) => mutate((w) => ({ ...w, tags }))}
              />
            </div>
          ) : null}
        </div>

        {detail.refreshFailed ? (
          <div role="status" className="mb-4 flex items-center gap-3 rounded-xl bg-[var(--color-warn-soft)] px-4 py-2.5 text-[0.8125rem] text-[var(--ink-2)]">
            {t("mtg.workspace.refreshFailed")}
            <Button size="sm" variant="secondary" onClick={() => void detail.reload()}>
              {t("mtg.workspace.refresh")}
            </Button>
          </div>
        ) : null}

        {failed ? (
          <div className="surface mb-5">
            <EmptyState
              icon={<CircleX size={22} />}
              title={failureMessage(ws.failureCode, t.locale)}
              description={hasTranscript ? t("mtg.workspace.failedWithTranscript") : t("mtg.workspace.failedNoTranscript")}
              action={
                ws.canWrite ? (
                  <Button icon={<RotateCw size={15} />} variant="secondary" onClick={() => void retry()} disabled={busy}>
                    {busy ? t("mtg.workspace.retrying") : t("mtg.common.retry")}
                  </Button>
                ) : null
              }
            />
          </div>
        ) : null}

        {cancelled ? (
          <div className="surface">
            <EmptyState
              icon={<CircleX size={22} />}
              title={t("mtg.workspace.cancelledTitle")}
              description={t("mtg.workspace.cancelledBody")}
            />
          </div>
        ) : preTranscript && !failed ? (
          <StageProgress sessionId={ws.id} status={status} source={ws.source} scheduledAt={ws.scheduledAt} />
        ) : null}

        {/* NFR-010: a stage past its hard ceiling says so, instead of looking hung. */}
        {ws.delayedAt && !failed && !cancelled && status !== "ready" ? (
          <div role="status" className="mb-4 flex items-center gap-2 rounded-xl bg-[var(--color-warn-soft)] px-4 py-2.5 text-[0.8125rem] text-[var(--ink-2)]">
            <TriangleAlert size={14} className="shrink-0 text-[var(--color-warn)]" />
            {t("mtg.workspace.delayed")}
          </div>
        ) : null}

        {/* FR-ASR-011: an honest gap over a confident wrong attribution. */}
        {showWorkspace && ws.diarized === false ? (
          <div role="note" className="mb-4 rounded-xl bg-[var(--sunken)] px-4 py-2.5 text-[0.8125rem] leading-5 text-[var(--ink-2)]">
            {t("mtg.workspace.notDiarized")}
          </div>
        ) : null}

        {/* §8.2: no recording arrived from the meeting bot, so the bot's own live transcript is the record. */}
        {showWorkspace && ws.transcriptSource === "bot" ? (
          <div role="note" className="mb-4 rounded-xl bg-[var(--sunken)] px-4 py-2.5 text-[0.8125rem] leading-5 text-[var(--ink-2)]">
            {t("mtg.workspace.botTranscript")}
          </div>
        ) : null}

        {summarising && showWorkspace ? (
          <div role="status" className="mb-4 flex items-center gap-2 rounded-xl border border-[var(--color-brand-200)] bg-[var(--tint-brand)] px-4 py-2.5 text-[0.8125rem] text-[var(--ink-2)]">
            <Spinner size={13} />
            {t("mtg.workspace.summarising")}
          </div>
        ) : null}

        {showWorkspace ? (
          ws.mediaKind === "video" ? (
            // FR-MTG-010: the video, with the transcript rail beside it.
            <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_22rem]">
              <div className="min-w-0 space-y-5">
                <section className="surface overflow-hidden p-3" aria-label={t("mtg.workspace.video")}>
                  {playerEl}
                </section>
                {panels}
              </div>
              <section className="surface flex min-w-0 flex-col overflow-hidden lg:sticky lg:top-4 lg:self-start" aria-label={t("mtg.common.transcript")}>
                <h2 className="border-b border-[var(--line)] px-4 py-3 text-[0.875rem] font-bold text-[var(--ink)]">{t("mtg.common.transcript")}</h2>
                {transcript}
              </section>
            </div>
          ) : (
            <div className="flex flex-col gap-5 lg:flex-row">
              <section className="surface flex min-w-0 flex-1 flex-col overflow-hidden" aria-label={t("mtg.common.transcript")}>
                <h2 className="border-b border-[var(--line)] px-4 py-3 text-[0.875rem] font-bold text-[var(--ink)]">{t("mtg.common.transcript")}</h2>
                {transcript}
                {playerEl}
              </section>
              <aside className="lg:w-[24rem] lg:shrink-0">{panels}</aside>
            </div>
          )
        ) : null}

        {/* C20: who receives this meeting's summary — the per-meeting
            override, the exact addresses, and the one-time confirmation. */}
        {ws.canWrite && !cancelled ? (
          <div className="mt-5">
            <RecipientsPanel sessionId={ws.id} />
          </div>
        ) : null}
      </main>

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

      {error ? (
        <button
          type="button"
          role="alert"
          onClick={() => setError(null)}
          className="fixed inset-x-0 bottom-6 z-50 mx-auto w-fit max-w-[calc(100%-2rem)] rounded-xl bg-[var(--color-danger-solid)] px-4 py-2.5 text-[0.8125rem] text-white shadow-[var(--shadow-pop)]"
        >
          {error}
        </button>
      ) : null}
    </>
  );
}

function IconAction({
  icon,
  label,
  danger,
  onClick,
  disabled,
}: {
  icon: React.ReactNode;
  label: string;
  danger?: boolean;
  onClick: () => void;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      onClick={onClick}
      disabled={disabled}
      className={`grid size-8 place-items-center rounded-lg transition disabled:opacity-40 ${
        danger
          ? "text-[var(--muted)] hover:bg-[var(--color-danger-soft)] hover:text-[var(--color-danger)]"
          : "text-[var(--muted)] hover:bg-[var(--sunken)] hover:text-[var(--ink)]"
      }`}
    >
      {icon}
    </button>
  );
}
