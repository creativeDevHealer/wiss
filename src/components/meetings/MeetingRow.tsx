"use client";

import { Spinner } from "@/components/ui/Spinner";
import Link from "next/link";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  CircleCheck,
  CircleX,
  Clock,
  CloudUpload,
  MessageSquare,
  Mic,
  More,
  Trash2,
  Users,
  Video,
} from "@/components/icons";
import { Pill } from "@/components/ui/primitives";
import { FavoriteButton } from "@/components/meetings/Organise";
import { ShareDialog } from "@/components/meetings/MeetingActions";
import {
  failureMessage,
  formatDateTime,
  formatDuration,
  sourceLabel,
  statusLabel,
} from "@/lib/format";
import { useT } from "@/lib/i18n/client";
import { api, useStore } from "@/lib/store";
import type { MeetingSession } from "@/lib/types";
import { useViewerZone } from "@/lib/useViewerZone";

const sourceIcon = {
  bot: Video,
  browser: Mic,
  upload: CloudUpload,
} as const;

const IN_PROGRESS = new Set([
  "dispatching",
  "joining",
  "waiting_room",
  "capturing",
  "captured",
  "transcribing",
  "transcribed",
  "summarising",
]);

/**
 * A status as a badge, for every one of the thirteen states (C14). A status
 * this build does not recognise says so — it never shows as "ready".
 */
export function StatusBadge({ session }: { session: { status: string; failureCode?: string | null; savingRecording?: boolean } }) {
  const t = useT();
  const s = session.status;
  if (s === "ready")
    return (
      <Pill tone="ok">
        <CircleCheck size={12} />
        {statusLabel(s, t.locale)}
      </Pill>
    );
  if (s === "failed") {
    // Always "failed" ("נכשל"), as the existing app shows it and as a calendar
    // meeting's row reads before it is opened; the reason is the tooltip.
    const reason = session.failureCode ? failureMessage(session.failureCode, t.locale) : null;
    return (
      <span title={reason ?? undefined}>
        <Pill tone="danger">
          <CircleX size={12} />
          {statusLabel(s, t.locale)}
          {reason ? <span className="sr-only">, {reason}</span> : null}
        </Pill>
      </span>
    );
  }
  if (s === "cancelled" || s === "deleted")
    return (
      <Pill tone="neutral">
        <CircleX size={12} />
        {statusLabel(s, t.locale)}
      </Pill>
    );
  if (s === "scheduled")
    return (
      <Pill tone="neutral">
        <Clock size={12} />
        {statusLabel(s, t.locale)}
      </Pill>
    );
  if (s === "waiting_room")
    return (
      <Pill tone="warn">
        <Clock size={12} />
        {statusLabel(s, t.locale)}
      </Pill>
    );
  if (IN_PROGRESS.has(s))
    return (
      <Pill tone="brand">
        <Spinner size={12} />
        {s === "capturing" && session.savingRecording ? t("mtg.progress.saving") : statusLabel(s, t.locale)}
      </Pill>
    );
  return <Pill tone="neutral">{statusLabel(s, t.locale)}</Pill>;
}

/**
 * One archive row. The selection box, the favourite heart and the "⋯" menu
 * sit outside the link: a control nested inside an anchor is invalid HTML, and
 * a press on it would also navigate.
 */
export function MeetingRow({
  session,
  selectable = false,
  selected = false,
  onSelect,
  onFavorite,
  onDeleted,
  participantCount,
  participantNames,
  fixedHeight = false,
}: {
  session: MeetingSession;
  /** FR-MTG-022: bulk selection mode. */
  selectable?: boolean;
  selected?: boolean;
  onSelect?: (next: boolean) => void;
  /** FR-MTG-006. Without it the row shows no heart (the dashboard's compact list). */
  onFavorite?: (next: boolean) => void;
  /** After the row's menu deleted the meeting, for a list that keeps its own rows. */
  onDeleted?: () => void;
  /** FR-MTG-020: from the list endpoint, which does not ship the participants themselves. */
  participantCount?: number;
  participantNames?: string[];
  /** The windowed archive needs every row the same height (NFR-021). */
  fixedHeight?: boolean;
}) {
  const t = useT();
  // The row's date is read on the viewer's own clock, once this is their machine.
  const zone = useViewerZone();
  const Icon = sourceIcon[session.source] ?? Mic;
  const tags = session.tags ?? [];
  const people = participantCount ?? session.participants.length;
  const menu = !!(session.canManage || session.canShare);

  return (
    <li
      className={`flex items-center transition hover:bg-[var(--sunken)] ${
        selected ? "bg-[var(--tint-brand)]" : ""
      } ${onFavorite || menu ? "pe-3" : ""} ${fixedHeight ? "h-[76px] overflow-hidden" : ""}`}
    >
      {selectable ? (
        <span className="grid shrink-0 place-items-center ps-4">
          <input
            type="checkbox"
            checked={selected}
            onChange={(e) => onSelect?.(e.target.checked)}
            aria-label={t("mtg.row.select", { title: session.title })}
            className="size-4 accent-[var(--color-brand-600)]"
          />
        </span>
      ) : null}

      <Link
        href={`/meetings/${session.id}`}
        className={`flex min-w-0 flex-1 items-center gap-3.5 py-3.5 pe-5 ${selectable ? "ps-3" : "ps-5"}`}
      >
        <span className="grid size-9 shrink-0 place-items-center rounded-xl bg-[var(--tint-brand)] text-[var(--accent-brand)]">
          <Icon size={16} />
        </span>

        <span className="min-w-0 flex-1">
          <span className="block truncate text-[0.9rem] font-semibold text-[var(--ink)]">
            {session.title || t("mtg.common.untitled")}
          </span>
          <span className="mt-0.5 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[0.75rem] text-[var(--muted)]">
            <span>{formatDateTime(session.startedAt, t.locale, zone)}</span>
            {session.durationSeconds > 0 ? (
              <>
                <span aria-hidden>·</span>
                <span>{formatDuration(session.durationSeconds, t.locale)}</span>
              </>
            ) : null}
            {people > 0 ? (
              <>
                <span aria-hidden>·</span>
                <span
                  className="inline-flex items-center gap-1"
                  title={participantNames?.length ? participantNames.join(", ") : undefined}
                >
                  <Users size={11} />
                  <bdi>{people}</bdi>
                  <span className="sr-only">{t("mtg.row.participants")}</span>
                </span>
              </>
            ) : null}
            <span aria-hidden>·</span>
            <span>{sourceLabel(session.source, t.locale)}</span>
            {session.commentCount ? (
              <>
                <span aria-hidden>·</span>
                <span className="inline-flex items-center gap-1" title={t("mtg.common.comments")}>
                  <MessageSquare size={11} />
                  <bdi>{session.commentCount}</bdi>
                </span>
              </>
            ) : null}
          </span>
          {tags.length ? (
            <span className={`mt-1 flex gap-1 ${fixedHeight ? "overflow-hidden" : "flex-wrap"}`}>
              {tags.slice(0, 4).map((t) => (
                <span
                  key={t}
                  className="shrink-0 rounded-full bg-[var(--sunken)] px-1.5 text-[0.6875rem] leading-5 text-[var(--muted)]"
                >
                  <bdi>{t}</bdi>
                </span>
              ))}
              {tags.length > 4 ? (
                <span className="text-[0.6875rem] leading-5 text-[var(--faint)]">+{tags.length - 4}</span>
              ) : null}
            </span>
          ) : null}
        </span>

        <span className="shrink-0">
          <StatusBadge session={session} />
        </span>
      </Link>

      {onFavorite ? (
        <FavoriteButton sessionId={session.id} favorite={!!session.favorite} onChange={onFavorite} size={15} />
      ) : null}
      {menu ? <SessionMenu session={session} onDeleted={onDeleted} /> : null}
    </li>
  );
}

/**
 * A session row's "⋯" menu: share with the team, and delete — each only where
 * the server says the caller may (canShare, canManage). Delete is the meeting
 * page's own soft delete (DELETE /sessions/:id, the content purged 24 hours
 * later).
 *
 * "Share with the team" opens the share dialog with workspace access offered
 * first — one click gives the whole workspace access (§5.1 A5) — next to
 * sharing with chosen people (A4).
 */
function SessionMenu({ session, onDeleted }: { session: MeetingSession; onDeleted?: () => void }) {
  const t = useT();
  const { refreshSessions } = useStore();
  return (
    <RowMenu
      title={session.title || t("mtg.common.untitled")}
      shareSessionId={session.canShare ? session.id : undefined}
      onDelete={session.canManage ? () => api(`/sessions/${session.id}`, { method: "DELETE" }) : undefined}
      onDeleted={() => {
        onDeleted?.();
        void refreshSessions();
      }}
    />
  );
}

/**
 * A row's "⋯" menu, its delete confirmed in place. The caller decides what
 * delete removes — a session, or on the dashboard a calendar meeting the bot
 * never joined — and whether the menu shares.
 *
 * The menu is portalled with fixed positioning because the archive's rows are
 * a fixed height with their overflow clipped (NFR-021); an in-row popover
 * would be cut off. It closes on scroll rather than drifting from its row.
 */
export function RowMenu({
  title,
  shareSessionId,
  onDelete,
  onDeleted,
}: {
  /** The row's title, for the menu's label and the share dialog. */
  title: string;
  /** The session "Share with the team" shares; without it there is no share. */
  shareSessionId?: string;
  /** The delete request; without it there is no delete. */
  onDelete?: () => Promise<unknown>;
  /** After the delete succeeded. */
  onDeleted?: () => void;
}) {
  const t = useT();
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sharing, setSharing] = useState(false);
  const [pos, setPos] = useState<{ top: number; end: number } | null>(null);

  const close = useCallback((restoreFocus: boolean) => {
    setOpen(false);
    setConfirming(false);
    setError(null);
    if (restoreFocus) trigger.current?.focus({ preventScroll: true });
  }, []);

  function openMenu() {
    const r = trigger.current?.getBoundingClientRect();
    if (!r) return;
    // The menu's end edge meets the button's end edge, in either direction.
    const end = t.dir === "rtl" ? r.left : document.documentElement.clientWidth - r.right;
    setPos({ top: r.bottom + 4, end });
    setOpen(true);
  }

  // Opens upward when there is no room below the row.
  useLayoutEffect(() => {
    if (!open || !panel.current || !trigger.current) return;
    const height = panel.current.offsetHeight;
    const r = trigger.current.getBoundingClientRect();
    if (r.bottom + 4 + height > window.innerHeight - 8 && r.top - 4 - height > 8) {
      setPos((p) => (p ? { ...p, top: r.top - 4 - height } : p));
    }
  }, [open, confirming]);

  // Focus moves into the menu: its first item, or "cancel" when confirming.
  useEffect(() => {
    if (!open) return;
    panel.current
      ?.querySelector<HTMLElement>(confirming ? "[data-autofocus]" : '[role="menuitem"]')
      ?.focus({ preventScroll: true });
  }, [open, confirming]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (panel.current?.contains(target) || trigger.current?.contains(target)) return;
      close(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      close(true);
    };
    const onMove = () => close(false);
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    window.addEventListener("resize", onMove);
    window.addEventListener("scroll", onMove, true);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", onMove);
      window.removeEventListener("scroll", onMove, true);
    };
  }, [open, close]);

  /** Arrow keys move between items (WAI-ARIA menu pattern); Tab leaves and closes. */
  function onMenuKey(e: React.KeyboardEvent) {
    if (e.key === "Tab") {
      close(false);
      return;
    }
    const items = Array.from(panel.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? []);
    if (items.length === 0) return;
    const at = items.indexOf(document.activeElement as HTMLElement);
    const next =
      e.key === "ArrowDown"
        ? (at + 1) % items.length
        : e.key === "ArrowUp"
          ? (at - 1 + items.length) % items.length
          : e.key === "Home"
            ? 0
            : e.key === "End"
              ? items.length - 1
              : -1;
    if (next < 0) return;
    e.preventDefault();
    items[next].focus();
  }

  async function remove() {
    if (!onDelete) return;
    setBusy(true);
    setError(null);
    try {
      await onDelete();
      close(false);
      onDeleted?.();
    } catch {
      setError(t("mtg.row.deleteFailed"));
    } finally {
      setBusy(false);
    }
  }

  const item =
    "flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-start text-[0.8125rem] font-medium outline-none transition hover:bg-[var(--sunken)] focus-visible:bg-[var(--sunken)]";

  return (
    <>
      <button
        ref={trigger}
        type="button"
        onClick={() => (open ? close(false) : openMenu())}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={t("mtg.row.menu", { title })}
        className="grid size-8 shrink-0 place-items-center rounded-lg text-[var(--faint)] transition hover:bg-[var(--line)] hover:text-[var(--ink)]"
      >
        <More size={16} />
      </button>

      {open && pos
        ? createPortal(
            <div
              ref={panel}
              style={{ top: pos.top, insetInlineEnd: pos.end }}
              className="fixed z-50 min-w-44 rounded-xl border border-[var(--line)] bg-[var(--surface)] p-1 shadow-[var(--shadow-pop)] animate-pop-in"
            >
              {confirming ? (
                <div role="alertdialog" aria-label={t("mtg.row.confirm")} className="px-2 py-1.5">
                  <p className="text-[0.8125rem] font-bold text-[var(--ink)]">{t("mtg.row.confirm")}</p>
                  <div className="mt-2 flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => void remove()}
                      disabled={busy}
                      className="inline-flex h-8 items-center rounded-lg bg-[var(--color-danger-solid)] px-3 text-[0.75rem] font-bold text-white transition hover:opacity-90 disabled:opacity-60"
                    >
                      {busy ? t("mtg.row.deleting") : t("mtg.row.confirmDelete")}
                    </button>
                    <button
                      type="button"
                      data-autofocus
                      onClick={() => close(true)}
                      className="inline-flex h-8 items-center rounded-lg px-3 text-[0.75rem] font-medium text-[var(--ink-2)] transition hover:bg-[var(--sunken)]"
                    >
                      {t("common.cancel")}
                    </button>
                  </div>
                  {error ? (
                    <p role="alert" className="mt-1.5 text-[0.75rem] text-[var(--color-danger)]">
                      {error}
                    </p>
                  ) : null}
                </div>
              ) : (
                <div role="menu" aria-label={t("mtg.row.menu", { title })} onKeyDown={onMenuKey}>
                  {shareSessionId ? (
                    <button
                      type="button"
                      role="menuitem"
                      tabIndex={-1}
                      onClick={() => {
                        // Focus back on "⋯" first: the dialog returns it there on close.
                        close(true);
                        setSharing(true);
                      }}
                      className={`${item} text-[var(--ink)]`}
                    >
                      <Users size={15} className="text-[var(--faint)]" />
                      {t("mtg.row.shareTeam")}
                    </button>
                  ) : null}
                  {onDelete ? (
                    <button
                      type="button"
                      role="menuitem"
                      tabIndex={-1}
                      onClick={() => setConfirming(true)}
                      className={`${item} text-[var(--color-danger)]`}
                    >
                      <Trash2 size={15} />
                      {t("mtg.row.delete")}
                    </button>
                  ) : null}
                </div>
              )}
            </div>,
            document.body,
          )
        : null}

      {sharing && shareSessionId
        ? createPortal(
            <ShareDialog
              open
              onClose={() => setSharing(false)}
              sessionId={shareSessionId}
              sessionTitle={title}
              clip={false}
              utterances={[]}
              preset="workspace"
            />,
            document.body,
          )
        : null}
    </>
  );
}
