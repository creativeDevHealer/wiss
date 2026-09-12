"use client";

import { Spinner } from "@/components/ui/Spinner";
import Link from "next/link";
import {
  CircleCheck,
  CircleX,
  Clock,
  CloudUpload,
  MessageSquare,
  Mic,
  Users,
  Video,
} from "@/components/icons";
import { Pill } from "@/components/ui/primitives";
import { FavoriteButton } from "@/components/meetings/Organise";
import {
  failureMessage,
  formatDateTime,
  formatDuration,
  sourceLabel,
  statusLabel,
} from "@/lib/format";
import { useT } from "@/lib/i18n/client";
import type { MeetingSession } from "@/lib/types";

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
export function StatusBadge({ session }: { session: { status: string; failureCode?: string | null } }) {
  const t = useT();
  const s = session.status;
  if (s === "ready")
    return (
      <Pill tone="ok">
        <CircleCheck size={12} />
        {statusLabel(s, t.locale)}
      </Pill>
    );
  if (s === "failed")
    return (
      <Pill tone="danger">
        <CircleX size={12} />
        {session.failureCode ? failureMessage(session.failureCode, t.locale) : statusLabel(s, t.locale)}
      </Pill>
    );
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
        {statusLabel(s, t.locale)}
      </Pill>
    );
  return <Pill tone="neutral">{statusLabel(s, t.locale)}</Pill>;
}

/**
 * One archive row. The selection box and the favourite heart sit outside the
 * link: a control nested inside an anchor is invalid HTML, and a press on it
 * would also navigate.
 */
export function MeetingRow({
  session,
  selectable = false,
  selected = false,
  onSelect,
  onFavorite,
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
  /** FR-MTG-020: from the list endpoint, which does not ship the participants themselves. */
  participantCount?: number;
  participantNames?: string[];
  /** The windowed archive needs every row the same height (NFR-021). */
  fixedHeight?: boolean;
}) {
  const t = useT();
  const Icon = sourceIcon[session.source] ?? Mic;
  const tags = session.tags ?? [];
  const people = participantCount ?? session.participants.length;

  return (
    <li
      className={`flex items-center transition hover:bg-[var(--sunken)] ${
        selected ? "bg-[var(--tint-brand)]" : ""
      } ${onFavorite ? "pe-3" : ""} ${fixedHeight ? "h-[76px] overflow-hidden" : ""}`}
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
            <span>{formatDateTime(session.startedAt, t.locale)}</span>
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
    </li>
  );
}
