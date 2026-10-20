"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { Close, Download, Plus, Trash2 } from "@/components/icons";
import { Button } from "@/components/ui/Button";
import { formatDate } from "@/lib/format";
import { useT, type Translator } from "@/lib/i18n/client";
import type { TKey } from "@/lib/i18n/translate";
import { ApiError, api } from "@/lib/store";
import type { Workspace, WsAction } from "./detail";

/**
 * Action items. FR-SUM-010–014.
 *
 * Editable in place — the text, the owner (a participant of the meeting), the
 * due date — completable, dismissable, and deletable with an undo. Exported to
 * task systems as CSV or iCalendar to-dos, or copied as a checklist. The same
 * row serves the meeting and the cross-meeting tasks page.
 */

export interface TaskItem {
  id: string;
  text: string;
  ownerParticipantId: string | null;
  ownerName: string | null;
  dueDate: string | null;
  status: "open" | "done" | "dismissed";
  sourceUtteranceId: string | null;
  sessionId?: string;
  sessionTitle?: string;
  /** Tasks page: why an item counts as mine (FR-SUM-013). */
  mineReason?: "assigned" | "unassigned_on_my_meeting" | null;
}

export interface Patch {
  text?: string;
  owner_participant_id?: string | null;
  due_date?: string | null;
  status?: TaskItem["status"];
}

/** The server's reason for a refusal, as a dictionary key (C22). */
export function patchErrorKey(err: unknown): TKey {
  if (err instanceof ApiError) {
    if (err.status === 403 || err.status === 404) return "mtg.actions.forbidden";
    if (err.status === 422) return "mtg.actions.invalid";
  }
  return "mtg.actions.updateFailed";
}

/** A markdown checklist, which every task tool and chat app pastes cleanly. */
export function checklistText(items: TaskItem[], t: Translator): string {
  return items
    .map((a) => {
      const meta = [a.ownerName, a.dueDate ? t("mtg.common.due", { date: a.dueDate }) : null, a.sessionTitle]
        .filter(Boolean)
        .join(" · ");
      return `- [${a.status === "done" ? "x" : " "}] ${a.text}${meta ? ` (${meta})` : ""}`;
    })
    .join("\n");
}

export function ExportMenu({ csvHref, icsHref, items }: { csvHref: string; icsHref: string; items: TaskItem[] }) {
  const t = useT();
  const [copied, setCopied] = useState<"idle" | "done" | "failed">("idle");
  async function copy() {
    try {
      await navigator.clipboard.writeText(checklistText(items, t));
      setCopied("done");
    } catch {
      setCopied("failed");
    }
    window.setTimeout(() => setCopied("idle"), 2500);
  }
  const link =
    "inline-flex h-8 items-center gap-1.5 rounded-lg border border-[var(--line-strong)] px-2.5 text-[0.75rem] text-[var(--ink-2)] transition hover:border-[var(--color-brand-300)]";
  return (
    <div className="flex flex-wrap items-center gap-1.5" aria-label={t("mtg.actions.exportLabel")}>
      <a href={csvHref} download className={link}>
        <Download size={13} /> CSV
      </a>
      <a href={icsHref} download className={link} title={t("mtg.actions.icsTitle")}>
        <Download size={13} /> iCalendar
      </a>
      <button type="button" onClick={() => void copy()} disabled={!items.length} className={`${link} disabled:opacity-50`}>
        {t("mtg.actions.copyList")}
      </button>
      <span aria-live="polite" className="text-[0.6875rem] text-[var(--muted)]">
        {copied === "done" ? t("mtg.common.copied") : copied === "failed" ? t("mtg.actions.copyBlocked") : ""}
      </span>
    </div>
  );
}

/** "Deleted — undo" for a few seconds. */
export function UndoToast({ message, onUndo, onDone }: { message: string; onUndo: () => void; onDone: () => void }) {
  const t = useT();
  useEffect(() => {
    const timer = window.setTimeout(onDone, 7000);
    return () => window.clearTimeout(timer);
  }, [onDone]);
  return (
    <div
      role="status"
      className="mobile-bottom-clearance fixed inset-x-0 bottom-6 z-50 mx-auto flex w-fit max-w-[calc(100%-2rem)] items-center gap-3 rounded-xl bg-[var(--ink)] px-4 py-2.5 text-[0.8125rem] text-[var(--surface)] shadow-[var(--shadow-pop)]"
    >
      {message}
      <button type="button" onClick={onUndo} className="font-bold underline underline-offset-2">
        {t("mtg.actions.undo")}
      </button>
    </div>
  );
}

export function ActionItemRow({
  item,
  participants,
  onNeedParticipants,
  canWrite,
  onPatch,
  onDelete,
  onCite,
  meetingHref,
}: {
  item: TaskItem;
  /** Null until loaded (the tasks page loads a meeting's participants on demand). */
  participants: { id: string; displayName: string }[] | null;
  onNeedParticipants?: () => void;
  canWrite: boolean;
  onPatch: (patch: Patch) => Promise<void>;
  onDelete: () => void;
  onCite?: () => void;
  meetingHref?: string;
}) {
  const t = useT();
  const [editingText, setEditingText] = useState(false);
  const [text, setText] = useState(item.text);
  const [ownerOpen, setOwnerOpen] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => setText(item.text), [item.text]);

  async function commitText() {
    const next = text.trim();
    setEditingText(false);
    if (!next || next === item.text) return setText(item.text);
    await onPatch({ text: next }).catch(() => setText(item.text));
  }

  const done = item.status === "done";
  const dismissed = item.status === "dismissed";

  return (
    <li className="flex items-start gap-2.5 rounded-xl border border-[var(--line)] p-3">
      <input
        type="checkbox"
        checked={done}
        disabled={!canWrite}
        onChange={() => void onPatch({ status: done ? "open" : "done" })}
        aria-label={done ? t("mtg.actions.markOpen", { text: item.text }) : t("mtg.actions.markDone", { text: item.text })}
        className="mt-1 size-4 shrink-0 accent-[var(--color-brand-600)]"
      />
      <div className="min-w-0 flex-1">
        {editingText ? (
          <input
            ref={inputRef}
            autoFocus
            dir="auto"
            value={text}
            onChange={(e) => setText(e.target.value)}
            onBlur={() => void commitText()}
            onKeyDown={(e) => {
              if (e.key === "Enter") void commitText();
              if (e.key === "Escape") {
                setText(item.text);
                setEditingText(false);
              }
            }}
            aria-label={t("mtg.actions.taskText")}
            className="field h-9 text-[0.875rem]"
          />
        ) : (
          <button
            type="button"
            disabled={!canWrite}
            onClick={() => setEditingText(true)}
            title={canWrite ? t("mtg.actions.editTask") : undefined}
            className={`w-full rounded text-start text-[0.875rem] leading-6 enabled:hover:bg-[var(--sunken)] ${
              done || dismissed ? "text-[var(--faint)] line-through" : "text-[var(--ink)]"
            }`}
          >
            <span dir="auto">{item.text}</span>
          </button>
        )}

        <div className="mt-1.5 flex flex-wrap items-center gap-2 text-[0.75rem]">
          {/* FR-SUM-011: no owner beats a wrong owner — and it is one choice away. */}
          {canWrite && (participants || ownerOpen) ? (
            <label className="inline-flex items-center gap-1 text-[var(--muted)]">
              <span className="sr-only">{t("mtg.actions.owner")}</span>
              <select
                value={item.ownerParticipantId ?? ""}
                onChange={(e) => void onPatch({ owner_participant_id: e.target.value || null })}
                className="h-7 max-w-[11rem] rounded-md border border-[var(--line-strong)] bg-[var(--surface)] px-1.5 text-[0.75rem] text-[var(--ink-2)]"
              >
                <option value="">{t("mtg.common.noOwner")}</option>
                {(participants ?? []).map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.displayName}
                  </option>
                ))}
              </select>
            </label>
          ) : item.ownerName ? (
            <span className="text-[var(--muted)]">
              <bdi>{item.ownerName}</bdi>
            </span>
          ) : canWrite ? (
            <button
              type="button"
              onClick={() => {
                setOwnerOpen(true);
                onNeedParticipants?.();
              }}
              className="text-[var(--color-warn)] hover:underline"
            >
              {t("mtg.actions.assign")}
            </button>
          ) : (
            <span className="text-[var(--color-warn)]">{t("mtg.common.noOwner")}</span>
          )}

          {canWrite ? (
            <label className="inline-flex items-center gap-1 text-[var(--muted)]">
              <span>{t("mtg.actions.dueLabel")}</span>
              <input
                type="date"
                value={item.dueDate ?? ""}
                onChange={(e) => void onPatch({ due_date: e.target.value || null })}
                aria-label={t("mtg.actions.dueDate")}
                className="h-7 rounded-md border border-[var(--line-strong)] bg-[var(--surface)] px-1 text-[0.75rem] text-[var(--ink-2)]"
              />
            </label>
          ) : item.dueDate ? (
            <span className="text-[var(--muted)]">{t("mtg.common.due", { date: formatDate(item.dueDate, t.locale) })}</span>
          ) : null}

          {item.mineReason === "unassigned_on_my_meeting" ? (
            <span className="rounded bg-[var(--sunken)] px-1.5 text-[var(--muted)]" title={t("mtg.actions.unassignedMineTitle")}>
              {t("mtg.actions.unassignedMine")}
            </span>
          ) : null}
          {dismissed ? <span className="text-[var(--muted)]">{t("mtg.actions.dismissedNote")}</span> : null}

          {onCite && item.sourceUtteranceId ? (
            <button
              type="button"
              onClick={onCite}
              className="rounded bg-[var(--tint-brand)] px-1.5 py-0.5 font-bold text-[var(--accent-brand-strong)]"
            >
              {t("mtg.common.source")}
            </button>
          ) : null}
          {meetingHref ? (
            <Link href={meetingHref} className="font-medium text-[var(--accent-brand)] hover:underline">
              <bdi>{item.sessionTitle || t("mtg.common.meeting")}</bdi>
            </Link>
          ) : null}
        </div>
      </div>

      {canWrite ? (
        <div className="flex shrink-0 items-center gap-0.5">
          {!dismissed ? (
            <button
              type="button"
              onClick={() => void onPatch({ status: "dismissed" })}
              aria-label={t("mtg.actions.dismiss")}
              title={t("mtg.actions.dismissTitle")}
              className="grid size-7 place-items-center rounded-lg text-[var(--faint)] transition hover:bg-[var(--sunken)] hover:text-[var(--ink)]"
            >
              <Close size={14} />
            </button>
          ) : (
            <button
              type="button"
              onClick={() => void onPatch({ status: "open" })}
              className="rounded-lg px-1.5 text-[0.6875rem] text-[var(--muted)] hover:bg-[var(--sunken)]"
            >
              {t("mtg.actions.restore")}
            </button>
          )}
          <button
            type="button"
            onClick={onDelete}
            aria-label={t("mtg.actions.deleteTask")}
            className="grid size-7 place-items-center rounded-lg text-[var(--faint)] transition hover:bg-[var(--color-danger-soft)] hover:text-[var(--color-danger)]"
          >
            <Trash2 size={14} />
          </button>
        </div>
      ) : null}
    </li>
  );
}

/**
 * The meeting's own tab, as the existing app lays it out: "no action items"
 * centred and, under it at the inline start, "+ Add task", which opens an
 * inline card — what needs doing, then optionally who owns it, then add or
 * cancel. The list, its export and the "show completed" switch sit above it
 * once there are items.
 *
 * The owner is typed freely. A name that matches one of the meeting's
 * participants becomes the task's owner (FR-SUM-011); any other name is kept
 * with the task's text, because only a participant can own a task.
 */
export function ActionItemsPanel({
  ws,
  onCite,
  onChange,
  onError,
  hideEmpty = false,
}: {
  ws: Workspace;
  onCite: (uid: string) => void;
  onChange: (actions: WsAction[]) => void;
  onError: (message: string) => void;
  hideEmpty?: boolean;
}) {
  const t = useT();
  const [showAll, setShowAll] = useState(false);
  const [composing, setComposing] = useState(false);
  const [draft, setDraft] = useState("");
  const [owner, setOwner] = useState("");
  const [adding, setAdding] = useState(false);
  const [undo, setUndo] = useState<WsAction | null>(null);
  const addLink = useRef<HTMLButtonElement>(null);
  const participants = ws.participants.map((p) => ({ id: p.id, displayName: p.displayName }));
  const nameOf = (id: string | null) => ws.participants.find((p) => p.id === id)?.displayName ?? null;

  const toTask = (a: WsAction): TaskItem => ({
    id: a.id,
    text: a.text,
    ownerParticipantId: a.ownerParticipantId,
    ownerName: nameOf(a.ownerParticipantId),
    dueDate: a.dueDate,
    status: a.status,
    sourceUtteranceId: a.sourceUtteranceId,
  });

  async function patch(a: WsAction, p: Patch) {
    const before = ws.actions;
    const next: WsAction = {
      ...a,
      ...(p.text !== undefined ? { text: p.text } : {}),
      ...(p.owner_participant_id !== undefined ? { ownerParticipantId: p.owner_participant_id } : {}),
      ...(p.due_date !== undefined ? { dueDate: p.due_date } : {}),
      ...(p.status ? { status: p.status } : {}),
    };
    onChange(before.map((x) => (x.id === a.id ? next : x)));
    try {
      await api(`/action-items/${a.id}`, { method: "PATCH", json: p });
    } catch (err) {
      onChange(before);
      onError(t(patchErrorKey(err)));
      throw err;
    }
  }

  async function remove(a: WsAction) {
    const before = ws.actions;
    onChange(before.filter((x) => x.id !== a.id));
    try {
      await api(`/action-items/${a.id}`, { method: "PATCH", json: { deleted: true } });
      setUndo(a);
    } catch (err) {
      onChange(before);
      onError(t(patchErrorKey(err)));
    }
  }

  async function restore(a: WsAction) {
    setUndo(null);
    try {
      await api(`/action-items/${a.id}`, { method: "PATCH", json: { deleted: false } });
      onChange([...ws.actions.filter((x) => x.id !== a.id), a]);
    } catch (err) {
      onError(t(patchErrorKey(err)));
    }
  }

  function closeComposer() {
    setComposing(false);
    setDraft("");
    setOwner("");
    // Back to the link that opened the card, once it is on screen again.
    window.setTimeout(() => addLink.current?.focus(), 0);
  }

  async function add(e: React.FormEvent) {
    e.preventDefault();
    const text = draft.trim();
    if (!text) return;
    const name = owner.trim();
    const match = name
      ? ws.participants.find((p) => p.displayName.trim().toLocaleLowerCase() === name.toLocaleLowerCase())
      : undefined;
    setAdding(true);
    try {
      const row = await api<{
        id: string;
        text: string;
        owner_participant_id: string | null;
        due_date: string | null;
        status: WsAction["status"];
        source_utterance_id: string | null;
      }>(`/sessions/${ws.id}/action-items`, {
        method: "POST",
        json: {
          text: match || !name ? text : `${text} (${name})`,
          ...(match ? { owner_participant_id: match.id } : {}),
        },
      });
      onChange([
        ...ws.actions,
        {
          id: row.id,
          text: row.text,
          ownerParticipantId: row.owner_participant_id,
          dueDate: row.due_date,
          status: row.status,
          sourceUtteranceId: row.source_utterance_id,
          manual: true,
        },
      ]);
      closeComposer();
    } catch (err) {
      onError(t(patchErrorKey(err)));
    } finally {
      setAdding(false);
    }
  }

  const visible = ws.actions.filter((a) => showAll || a.status === "open");
  const hidden = ws.actions.length - visible.length;
  const ownersId = `task-owners-${ws.id}`;

  return (
    <div>
      {/* Export and the completed switch: secondary, and only once there is a list. */}
      {ws.actions.length ? (
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <ExportMenu
            csvHref={`/api/v1/sessions/${ws.id}/action-items/export?format=csv`}
            icsHref={`/api/v1/sessions/${ws.id}/action-items/export?format=ics`}
            items={ws.actions.map(toTask)}
          />
          <label className="inline-flex items-center gap-1.5 text-[0.75rem] text-[var(--muted)]">
            <input
              type="checkbox"
              checked={showAll}
              onChange={(e) => setShowAll(e.target.checked)}
              className="size-3.5 accent-[var(--color-brand-600)]"
            />
            {t("mtg.actions.showDone")}
            {hidden && !showAll ? ` (${hidden})` : ""}
          </label>
        </div>
      ) : null}

      {visible.length === 0 ? hideEmpty && !ws.actions.length ? null : (
        <p className="py-10 text-center text-[0.875rem] text-[var(--muted)]">
          {ws.actions.length ? t("mtg.actions.allHandled") : t("mtg.actions.emptyNeeded")}
        </p>
      ) : (
        <ul className="space-y-2.5">
          {visible.map((a) => (
            <ActionItemRow
              key={a.id}
              item={toTask(a)}
              participants={participants}
              canWrite={ws.canWrite}
              onPatch={(p) => patch(a, p)}
              onDelete={() => void remove(a)}
              onCite={a.sourceUtteranceId ? () => onCite(a.sourceUtteranceId!) : undefined}
            />
          ))}
        </ul>
      )}

      {ws.canWrite ? (
        composing ? (
          <form
            onSubmit={add}
            onKeyDown={(e) => {
              if (e.key === "Escape") closeComposer();
            }}
            className="mt-4 rounded-xl border border-[var(--color-brand-200)] bg-[var(--surface)] p-3.5 transition focus-within:border-[var(--color-brand-400)]"
          >
            <input
              autoFocus
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              placeholder={t("mtg.actions.whatPlaceholder")}
              aria-label={t("mtg.actions.newLabel")}
              dir="auto"
              maxLength={1000}
              className="w-full bg-transparent text-[0.9375rem] text-[var(--ink)] outline-none placeholder:text-[var(--faint)]"
            />
            <input
              value={owner}
              onChange={(e) => setOwner(e.target.value)}
              list={ownersId}
              placeholder={t("mtg.actions.ownerPlaceholder")}
              aria-label={t("mtg.actions.owner")}
              dir="auto"
              maxLength={200}
              className="mt-2 w-full bg-transparent text-[0.8125rem] text-[var(--muted)] outline-none placeholder:text-[var(--faint)]"
            />
            <datalist id={ownersId}>
              {ws.participants.map((p) => (
                <option key={p.id} value={p.displayName} />
              ))}
            </datalist>
            <div className="mt-3 flex items-center gap-2">
              <Button size="sm" type="submit" disabled={adding || !draft.trim()}>
                <span aria-hidden>✓</span>
                {t("mtg.actions.addConfirm")}
              </Button>
              <Button size="sm" type="button" variant="ghost" onClick={closeComposer}>
                {t("common.cancel")}
              </Button>
            </div>
          </form>
        ) : (
          <button
            ref={addLink}
            type="button"
            onClick={() => setComposing(true)}
            className="mt-2 inline-flex items-center gap-1 text-[0.875rem] font-medium text-[var(--accent-brand)] hover:underline"
          >
            <Plus size={14} />
            {t("mtg.actions.addTask")}
          </button>
        )
      ) : null}

      {undo ? (
        <UndoToast message={t("mtg.actions.deleted")} onUndo={() => void restore(undo)} onDone={() => setUndo(null)} />
      ) : null}
    </div>
  );
}
