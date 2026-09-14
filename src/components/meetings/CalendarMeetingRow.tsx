"use client";

import { CircleX, Video } from "@/components/icons";
import { Pill } from "@/components/ui/primitives";
import { RowMenu } from "@/components/meetings/MeetingRow";
import type { PastCalendarMeeting } from "@/components/meetings/recentMeetings";
import { formatDateTime, statusLabel } from "@/lib/format";
import { useT } from "@/lib/i18n/client";
import { api } from "@/lib/store";

/**
 * A past calendar meeting the bot never joined, in the dashboard's recent
 * list. It reads as a failed meeting row — the same icon, title and time, and
 * the "failed" badge with its reason — but there is no meeting page behind it,
 * so it is not a link. Its one action is delete: DELETE /calendar/events/:id
 * hides the meeting in Wiss and never touches the calendar itself (FR-INT-002).
 */
export function CalendarMeetingRow({
  meeting,
  onDeleted,
}: {
  meeting: PastCalendarMeeting;
  onDeleted?: (id: string) => void;
}) {
  const t = useT();
  const title = meeting.title || t("mtg.common.untitled");
  const reason = t("mtg.dashboard.botNotJoined");

  return (
    <li className="flex items-center pe-3 transition hover:bg-[var(--sunken)]">
      <div className="flex min-w-0 flex-1 items-center gap-3.5 py-3.5 pe-5 ps-5">
        <span className="grid size-9 shrink-0 place-items-center rounded-xl bg-[var(--tint-brand)] text-[var(--accent-brand)]">
          <Video size={16} />
        </span>

        <span className="min-w-0 flex-1">
          <span className="block truncate text-[0.9rem] font-semibold text-[var(--ink)]">{title}</span>
          <span className="mt-0.5 block text-[0.75rem] text-[var(--muted)]">
            {formatDateTime(meeting.startsAt, t.locale)}
          </span>
        </span>

        <span className="shrink-0" title={reason}>
          <Pill tone="danger">
            <CircleX size={12} />
            {statusLabel("failed", t.locale)}
            <span className="sr-only">, {reason}</span>
          </Pill>
        </span>
      </div>

      <RowMenu
        title={title}
        onDelete={() => api(`/calendar/events/${meeting.id}`, { method: "DELETE" })}
        onDeleted={() => onDeleted?.(meeting.id)}
      />
    </li>
  );
}
