"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { CircleX } from "@/components/icons";
import { MeetingPlatformIcon } from "@/components/meetings/MeetingPlatformIcon";
import { Pill } from "@/components/ui/primitives";
import { Spinner } from "@/components/ui/Spinner";
import { RowMenu } from "@/components/meetings/MeetingRow";
import { meetingEnded, type PastCalendarMeeting } from "@/components/meetings/recentMeetings";
import { formatDateTime, statusLabel } from "@/lib/format";
import { useT } from "@/lib/i18n/client";
import { api, useStore } from "@/lib/store";
import { useViewerZone } from "@/lib/useViewerZone";

/**
 * A past calendar meeting the bot never joined, in the dashboard's recent list
 * and in My Meetings. It reads as a failed meeting row — the same icon, title
 * and time, and the "failed" badge ("נכשל", as the existing app shows it) with
 * its reason.
 *
 * Once the meeting is over, pressing the row opens it like any other meeting:
 * POST /calendar/events/:id/session creates (or, pressed again, returns) a
 * failed session for it — "this meeting wasn't recorded" — and the meeting
 * page opens on it. From then on the lists show that session, and this row
 * goes. A meeting still running stays a plain row: the bot may yet join it.
 *
 * Its menu's one action is delete: DELETE /calendar/events/:id hides the
 * meeting in Wiss and never touches the calendar itself (FR-INT-002).
 */
export function CalendarMeetingRow({
  meeting,
  onDeleted,
  fixedHeight = false,
}: {
  meeting: PastCalendarMeeting;
  onDeleted?: (id: string) => void;
  /** The windowed archive needs every row a height it can count on (NFR-021), as MeetingRow does. */
  fixedHeight?: boolean;
}) {
  const t = useT();
  // The row's date is read on the viewer's own clock, once this is their machine.
  const zone = useViewerZone();
  const router = useRouter();
  const { refreshSessions } = useStore();
  const [opening, setOpening] = useState(false);
  const [failed, setFailed] = useState(false);
  const title = meeting.title || t("mtg.common.untitled");
  const reason = t("mtg.dashboard.botNotJoined");
  const openable = meetingEnded(meeting);

  async function open() {
    if (opening) return;
    setOpening(true);
    setFailed(false);
    try {
      const res = await api<{ session_id: string }>(`/calendar/events/${meeting.id}/session`, {
        method: "POST",
        json: {},
      });
      // The lists read the new session from now on; this row leaves them.
      void refreshSessions();
      router.push(`/meetings/${res.session_id}`);
    } catch {
      setFailed(true);
      setOpening(false);
    }
  }

  const body = (
    <>
      <span className="icon-surface grid size-9 shrink-0 place-items-center rounded-[10px]">
        {opening ? <Spinner size={18} /> : <MeetingPlatformIcon platform={meeting.platform} />}
      </span>

      <span className="min-w-0 flex-1">
        <span className="block truncate text-[0.9rem] font-semibold text-[var(--ink)]">{title}</span>
        <span className="mt-0.5 block truncate text-[0.75rem] text-[var(--muted)]">
          {failed ? (
            <span role="alert" className="text-[var(--color-danger)]">
              {t("mtg.row.openFailed")}
            </span>
          ) : (
            formatDateTime(meeting.startsAt, t.locale, zone)
          )}
        </span>
      </span>

      <span className="shrink-0" title={reason}>
        <Pill tone="danger">
          <CircleX size={12} />
          {statusLabel("failed", t.locale)}
          <span className="sr-only">, {reason}</span>
        </Pill>
      </span>
    </>
  );
  const layout = "flex min-w-0 flex-1 items-center gap-3.5 py-3.5 pe-5 ps-5 text-start";

  return (
    <li className={`flex items-center pe-3 transition hover:bg-[var(--sunken)] ${fixedHeight ? "h-[76px] overflow-hidden" : ""}`}>
      {openable ? (
        <button
          type="button"
          onClick={() => void open()}
          aria-busy={opening || undefined}
          className={`${layout} cursor-pointer`}
        >
          {body}
        </button>
      ) : (
        <div className={layout}>{body}</div>
      )}

      <RowMenu
        title={title}
        onDelete={() => api(`/calendar/events/${meeting.id}`, { method: "DELETE" })}
        onDeleted={() => onDeleted?.(meeting.id)}
      />
    </li>
  );
}
