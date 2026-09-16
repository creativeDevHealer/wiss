"use client";

import { useEffect, useId, useRef, useState } from "react";
import { CalendarEdit, Close, Link2, Pencil, Plus, TimeOfDay, Trash2, Video } from "@/components/icons";
import { MeetMark, TeamsMark, ZoomMark } from "@/components/icons/brands";
import { Modal } from "@/components/ui/Modal";
import { Button } from "@/components/ui/Button";
import {
  dayDate,
  platformName,
  timeOfDay,
  validateMeetingForm,
  zonedToUtc,
  type MeetingFormErrors,
} from "@/lib/calendar";
import { formatDayHeading } from "@/lib/format";
import { useT } from "@/lib/i18n/client";
import type { TKey } from "@/lib/i18n/translate";
import { api, ApiError } from "@/lib/store";
import { viewerTimeZone } from "@/lib/useViewerZone";

/**
 * The rail calendar's day: its meetings, and adding, editing or deleting one.
 * FR-CAP-001, FR-INT-002
 *
 * Everything here changes Wiss only — never Google or Zoom. A meeting added
 * with "+" is a manual calendar event the bot joins like any other (with a
 * link, on a plan with auto-join); an edit to a synced meeting is kept over the
 * provider's copy by every later sync; deleting a synced meeting hides it here
 * and calls its bot off.
 *
 * Times are 24-hour, on the viewer's own clock — the day the panel was opened
 * on is one of the viewer's days (UtilityRail.tsx), so the day and the time
 * typed in the editor are read back in that same zone and a meeting saved
 * untouched keeps the instant it already had (lib/calendar.ts).
 */

/** A meeting as GET /calendar/events lists it — the fields the panel reads. */
export interface DayEvent {
  id: string;
  title: string | null;
  starts_at: string;
  ends_at: string | null;
  platform: string | null;
  conference_url: string | null;
  /** "google_calendar", "zoom", or "manual". */
  source: string;
  /** False for an all-day event: it has no time to edit. */
  editable: boolean;
}

function PlatformTag({ platform }: { platform: string | null }) {
  const t = useT();
  const name = platformName(platform);
  if (!platform) return null;
  const mark =
    platform === "meet" ? (
      <MeetMark size={13} />
    ) : platform === "zoom" ? (
      <ZoomMark size={12} />
    ) : platform === "teams" ? (
      <TeamsMark size={13} />
    ) : (
      <Link2 size={12} />
    );
  return (
    <span className="inline-flex min-w-0 items-center gap-1">
      {mark}
      <span className="truncate">{name ?? t("cap.rail.day.otherLink")}</span>
    </span>
  );
}

export function DayPanel({
  day,
  events,
  loading,
  suspended,
  onClose,
  onAdd,
  onEdit,
  onChanged,
}: {
  /** "2026-09-07", a Jerusalem day. */
  day: string;
  events: DayEvent[];
  loading: boolean;
  /** A dialog opened from the panel is on top: Escape and outside presses are its own. */
  suspended: boolean;
  /** `restore`: focus goes back to the day that opened the panel (Escape, ×). */
  onClose: (restore: boolean) => void;
  onAdd: () => void;
  onEdit: (event: DayEvent) => void;
  onChanged: () => void;
}) {
  const t = useT();
  // The panel exists only once a day has been pressed, so the zone can be read
  // straight from the browser: there is no server render for it to agree with.
  const zone = viewerTimeZone();
  const panel = useRef<HTMLDivElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Deleted here, and gone from the list before the month is read again.
  const [gone, setGone] = useState<ReadonlySet<string>>(new Set());
  // The day is already one of the viewer's: named in UTC from its own noon, so
  // no zone can move the date this heading reads.
  const heading = formatDayHeading(dayDate(day), t.locale, "UTC");
  const visible = events
    .filter((e) => !gone.has(e.id))
    .sort((a, b) => a.starts_at.localeCompare(b.starts_at));

  // Read by the document listeners, which are attached once.
  const latest = useRef({ onClose, confirming, suspended });
  latest.current = { onClose, confirming, suspended };

  useEffect(() => {
    panel.current?.focus({ preventScroll: true });
  }, []);

  useEffect(() => {
    if (confirming) cancelRef.current?.focus({ preventScroll: true });
  }, [confirming]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const now = latest.current;
      if (now.suspended || e.key !== "Escape") return;
      e.preventDefault();
      if (now.confirming) setConfirming(null);
      else now.onClose(true);
    };
    const onDown = (e: MouseEvent) => {
      const now = latest.current;
      const target = e.target as Element | null;
      // A press on another day switches the panel to it; the grid handles that.
      if (now.suspended || !target || panel.current?.contains(target) || target.closest?.("[data-calendar-day]")) return;
      now.onClose(false);
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("mousedown", onDown);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("mousedown", onDown);
    };
  }, []);

  async function remove(event: DayEvent) {
    setBusy(true);
    setError(null);
    try {
      await api(`/calendar/events/${event.id}`, { method: "DELETE" });
      setGone((prev) => new Set(prev).add(event.id));
      setConfirming(null);
      panel.current?.focus({ preventScroll: true });
      onChanged();
    } catch {
      setError(t("cap.rail.day.deleteFailed"));
    } finally {
      setBusy(false);
    }
  }

  const iconButton =
    "grid size-7 shrink-0 place-items-center rounded-lg text-[var(--faint)] transition hover:bg-[var(--surface)] hover:text-[var(--ink)]";

  return (
    <div
      ref={panel}
      role="dialog"
      aria-label={heading}
      tabIndex={-1}
      className="absolute inset-x-0 top-9 z-30 overflow-hidden rounded-2xl border border-[var(--line)] bg-[var(--surface)] shadow-[var(--shadow-pop)] outline-none animate-pop-in"
    >
      <div className="flex items-center gap-1 border-b border-[var(--line)] py-2 pe-2 ps-3">
        <h3 className="min-w-0 flex-1 truncate text-[0.8125rem] font-bold text-[var(--ink)]">{heading}</h3>
        <button
          type="button"
          onClick={onAdd}
          aria-label={t("cap.rail.day.add")}
          className="grid size-7 shrink-0 place-items-center rounded-lg text-[var(--accent-brand)] transition hover:bg-[var(--tint-brand)]"
        >
          <Plus size={17} />
        </button>
        <button
          type="button"
          onClick={() => onClose(true)}
          aria-label={t("common.close")}
          className="grid size-7 shrink-0 place-items-center rounded-lg text-[var(--faint)] transition hover:bg-[var(--sunken)] hover:text-[var(--ink)]"
        >
          <Close size={15} />
        </button>
      </div>

      {error ? (
        <p role="alert" className="px-3 pt-2 text-[0.75rem] text-[var(--color-danger)]">
          {error}
        </p>
      ) : null}

      {loading && visible.length === 0 ? (
        <p role="status" className="px-3 py-3 text-[0.75rem] text-[var(--muted)]">
          {t("cap.rail.day.loading")}
        </p>
      ) : visible.length === 0 ? (
        <p className="px-3 py-3 text-[0.75rem] text-[var(--muted)]">{t("cap.rail.day.empty")}</p>
      ) : (
        <ul aria-label={t("cap.rail.day.listAria", { date: heading })} className="max-h-72 space-y-0.5 overflow-y-auto p-1.5 scroll-thin">
          {visible.map((e) => {
            const title = e.title || t("cap.rail.untitled");
            return (
              <li
                key={e.id}
                className="group relative rounded-lg py-2 pe-1.5 ps-3.5 transition hover:bg-[var(--sunken)] focus-within:bg-[var(--sunken)]"
              >
                <span aria-hidden className="absolute inset-y-2 start-1 w-[3px] rounded-full bg-[var(--color-brand-500)]" />
                {confirming === e.id ? (
                  <div role="alertdialog" aria-label={t("cap.rail.day.confirm")} className="flex items-center gap-2">
                    <span className="min-w-0 flex-1 text-[0.8125rem] font-bold text-[var(--ink)]">
                      {t("cap.rail.day.confirm")}
                    </span>
                    <button
                      type="button"
                      onClick={() => void remove(e)}
                      disabled={busy}
                      className="inline-flex h-7 shrink-0 items-center rounded-lg bg-[var(--color-danger-solid)] px-3 text-[0.75rem] font-bold text-white transition hover:opacity-90 disabled:opacity-60"
                    >
                      {busy ? t("cap.rail.day.deleting") : t("cap.rail.day.confirmDelete")}
                    </button>
                    <button
                      ref={cancelRef}
                      type="button"
                      onClick={() => {
                        setConfirming(null);
                        panel.current?.focus({ preventScroll: true });
                      }}
                      className="inline-flex h-7 shrink-0 items-center rounded-lg px-2.5 text-[0.75rem] font-medium text-[var(--ink-2)] transition hover:bg-[var(--surface)]"
                    >
                      {t("common.cancel")}
                    </button>
                  </div>
                ) : (
                  <div className="flex items-start gap-1.5">
                    <div className="min-w-0 flex-1">
                      {/* dir="auto": a Latin title is cut at its own end, not its start. */}
                      <div dir="auto" className="truncate text-[0.8125rem] font-bold text-[var(--ink)]">
                        {title}
                      </div>
                      <div className="mt-0.5 flex min-w-0 items-center gap-2 text-[0.6875rem] text-[var(--muted)]">
                        <bdi dir="ltr" className="shrink-0">
                          {timeOfDay(e.starts_at, zone)}
                        </bdi>
                        <PlatformTag platform={e.platform} />
                      </div>
                    </div>
                    {/* Revealed on hover or focus; always shown where there is no hover. */}
                    <div className="flex shrink-0 items-center opacity-0 transition group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100">
                      {e.editable ? (
                        <button
                          type="button"
                          onClick={() => onEdit(e)}
                          aria-label={t("cap.rail.day.edit", { title })}
                          className={iconButton}
                        >
                          <Pencil size={14} />
                        </button>
                      ) : null}
                      <button
                        type="button"
                        onClick={() => {
                          setError(null);
                          setConfirming(e.id);
                        }}
                        aria-label={t("cap.rail.day.delete", { title })}
                        className={`${iconButton} hover:text-[var(--color-danger)]`}
                      >
                        <Trash2 size={14} />
                      </button>
                    </div>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

const LINK_ERROR: Record<NonNullable<MeetingFormErrors["link"]>, TKey> = {
  invalid_join_url: "cap.rail.editor.errLinkInvalid",
  platform_unsupported: "cap.rail.editor.errLinkUnsupported",
};

/**
 * Adds a meeting on the panel's day, or edits one: its name, its time and its
 * link. Mounted per opening, so every field starts from the meeting (or empty).
 * The link is checked with the server's own rules (meetingLinks.ts).
 */
export function MeetingDialog({
  day,
  event,
  onClose,
  onSaved,
}: {
  day: string;
  /** null: a new meeting. */
  event: DayEvent | null;
  onClose: () => void;
  onSaved: () => void;
}) {
  const t = useT();
  // As in the panel that opens it: a dialog is never rendered on the server.
  const zone = viewerTimeZone();
  const ids = useId();
  const [title, setTitle] = useState(event?.title ?? "");
  // The clock the panel showed. Mounted per opening, so the zone is settled by now.
  const [time, setTime] = useState(event ? timeOfDay(event.starts_at, zone) : "");
  const [link, setLink] = useState(event?.conference_url ?? "");
  const [errors, setErrors] = useState<MeetingFormErrors>({});
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);

  async function save() {
    const form = validateMeetingForm({ title, time, link });
    if (!form.ok) {
      setErrors(form.errors);
      return;
    }
    // The day and the time are both the viewer's, so they name the instant the
    // user read: an untouched time comes back as the meeting's own start below.
    const startsAt = zonedToUtc(day, form.time, zone);
    if (!startsAt) {
      setErrors({ time: "invalid" });
      return;
    }
    setErrors({});
    setFailed(null);
    setBusy(true);
    try {
      if (event) {
        // Only what changed: an untouched field on a synced meeting stays the provider's.
        const body: Record<string, unknown> = {};
        if (form.title !== (event.title ?? "")) body.title = form.title;
        if (Date.parse(startsAt) !== Date.parse(event.starts_at)) body.starts_at = startsAt;
        if (link.trim() !== (event.conference_url ?? "")) body.conference_url = form.link;
        if (Object.keys(body).length > 0) {
          await api(`/calendar/events/${event.id}`, { method: "PATCH", json: body });
        }
      } else {
        await api("/calendar/events", {
          method: "POST",
          json: { title: form.title, starts_at: startsAt, conference_url: form.link },
        });
      }
      onSaved();
    } catch (err) {
      if (err instanceof ApiError && err.status === 422 && err.meta?.field === "conference_url") {
        setErrors({ link: err.meta?.code === "invalid_join_url" ? "invalid_join_url" : "platform_unsupported" });
      } else {
        setFailed(t("cap.rail.editor.saveFailed"));
      }
    } finally {
      setBusy(false);
    }
  }

  const label = "mb-1 block text-[0.8125rem] font-medium text-[var(--ink-2)]";
  const hint = "mt-1 text-[0.75rem] text-[var(--color-danger)]";
  const box =
    "flex h-10 items-center gap-2 rounded-xl border border-[var(--line-strong)] bg-[var(--surface)] px-3 transition focus-within:border-[var(--color-brand-400)]";

  return (
    <Modal
      open
      onClose={onClose}
      title={event ? t("cap.rail.editor.titleEdit") : t("cap.rail.editor.titleNew")}
      subtitle={formatDayHeading(dayDate(day), t.locale, "UTC")}
      icon={<CalendarEdit size={18} />}
      width="sm"
      footer={
        <div className="flex w-full justify-end gap-2">
          <Button variant="secondary" onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button onClick={() => void save()} disabled={busy}>
            {busy ? t("cap.rail.editor.saving") : t("common.save")}
          </Button>
        </div>
      }
    >
      <form
        noValidate
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <div>
          <label htmlFor={`${ids}-title`} className={label}>
            {t("cap.rail.editor.name")}
          </label>
          <input
            id={`${ids}-title`}
            autoFocus
            dir="auto"
            value={title}
            maxLength={200}
            onChange={(e) => setTitle(e.target.value)}
            placeholder={t("cap.rail.editor.namePlaceholder")}
            aria-invalid={!!errors.title}
            aria-describedby={errors.title ? `${ids}-title-error` : undefined}
            className="field h-10 w-full text-[0.875rem]"
          />
          {errors.title ? (
            <p id={`${ids}-title-error`} className={hint}>
              {errors.title === "too_long" ? t("cap.rail.editor.errNameLong") : t("cap.rail.editor.errName")}
            </p>
          ) : null}
        </div>

        <div>
          <label htmlFor={`${ids}-time`} className={label}>
            {t("cap.rail.editor.time")}
          </label>
          <div className={box}>
            <TimeOfDay size={16} className="shrink-0 text-[var(--faint)]" />
            <input
              id={`${ids}-time`}
              type="time"
              dir="ltr"
              value={time}
              onChange={(e) => setTime(e.target.value)}
              aria-invalid={!!errors.time}
              aria-describedby={errors.time ? `${ids}-time-error` : undefined}
              className="h-full min-w-0 flex-1 bg-transparent text-[0.875rem] text-[var(--ink)] outline-none"
            />
          </div>
          {errors.time ? (
            <p id={`${ids}-time-error`} className={hint}>
              {t("cap.rail.editor.errTime")}
            </p>
          ) : null}
        </div>

        <div>
          <label htmlFor={`${ids}-link`} className={label}>
            {t("cap.rail.editor.link")}
          </label>
          <div className={box}>
            <Video size={16} className="shrink-0 text-[var(--faint)]" />
            <input
              id={`${ids}-link`}
              type="url"
              dir="ltr"
              inputMode="url"
              value={link}
              onChange={(e) => setLink(e.target.value)}
              placeholder={t("cap.rail.editor.linkPlaceholder")}
              aria-invalid={!!errors.link}
              aria-describedby={errors.link ? `${ids}-link-error` : undefined}
              className="h-full min-w-0 flex-1 bg-transparent text-[0.875rem] text-[var(--ink)] outline-none"
            />
          </div>
          {errors.link ? (
            <p id={`${ids}-link-error`} className={hint}>
              {t(LINK_ERROR[errors.link])}
            </p>
          ) : null}
        </div>

        {event && event.source !== "manual" ? (
          <p className="text-[0.75rem] leading-5 text-[var(--muted)]">{t("cap.rail.editor.localOnly")}</p>
        ) : null}
        {failed ? (
          <p role="alert" className="text-[0.8125rem] text-[var(--color-danger)]">
            {failed}
          </p>
        ) : null}
        {/* Enter in any field saves. */}
        <button type="submit" className="hidden" tabIndex={-1} aria-hidden />
      </form>
    </Modal>
  );
}
