"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { Download, Plus } from "@/components/icons";
import { Button } from "@/components/ui/Button";
import { groupTasksByOwner } from "@/lib/task-groups";
import { formatClock, formatDate } from "@/lib/format";
import { useT, type Translator } from "@/lib/i18n/client";
import type { TKey } from "@/lib/i18n/translate";
import { ApiError, api } from "@/lib/store";
import type { Workspace, WsAction } from "./detail";

/**
 * Action items. FR-SUM-010–014.
 *
 * Readable checklist first; an explicit editor changes text, participant owner and the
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
  sourceStartMs?: number | null;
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
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(item.text);
  const [owner, setOwner] = useState(item.ownerParticipantId ?? "");
  const [dueDate, setDueDate] = useState(item.dueDate ?? "");
  const [pending, setPending] = useState(false);
  const menuRef = useRef<HTMLDetailsElement>(null);
  const editButton = useRef<HTMLButtonElement>(null);

  function openEditor() {
    setText(item.text);
    setOwner(item.ownerParticipantId ?? "");
    setDueDate(item.dueDate ?? "");
    setEditing(true);
    onNeedParticipants?.();
    if (menuRef.current) menuRef.current.open = false;
  }

  function closeEditor() {
    setEditing(false);
    window.setTimeout(() => editButton.current?.focus(), 0);
  }

  async function update(patch: Patch) {
    setPending(true);
    try {
      await onPatch(patch);
      return true;
    } catch {
      // The parent reports the error and restores the saved item. Keep drafts.
      return false;
    } finally {
      setPending(false);
    }
  }

  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (pending) return;
    const form = new FormData(e.currentTarget as HTMLFormElement);
    const nextText = String(form.get("text") ?? text).trim();
    const nextOwner = String(form.get("owner") ?? owner);
    const nextDueDate = String(form.get("dueDate") ?? dueDate);
    if (!nextText) return;
    const patch: Patch = {};
    if (nextText !== item.text) patch.text = nextText;
    if (nextOwner !== (item.ownerParticipantId ?? "")) patch.owner_participant_id = nextOwner || null;
    if (nextDueDate !== (item.dueDate ?? "")) patch.due_date = nextDueDate || null;
    if (!Object.keys(patch).length || await update(patch)) closeEditor();
  }

  const done = item.status === "done";
  const dismissed = item.status === "dismissed";
  const metaClass = "inline-flex min-h-9 items-center gap-1.5 rounded-lg px-2 text-[0.75rem] text-[var(--muted)] enabled:hover:bg-[var(--sunken)] enabled:hover:text-[var(--ink)]";

  return (
    <li className="flex min-w-0 items-start gap-3 border-b border-[var(--line)] py-3 last:border-b-0" aria-busy={pending}>
      <label className="grid min-h-11 w-8 shrink-0 place-items-center">
        <input
          type="checkbox"
          checked={done}
          disabled={!canWrite || pending || editing}
          onChange={() => void update({ status: done ? "open" : "done" })}
          aria-label={done ? t("mtg.actions.markOpen", { text: item.text }) : t("mtg.actions.markDone", { text: item.text })}
          className="size-4 accent-[var(--color-brand-600)]"
        />
      </label>
      <div className="min-w-0 flex-1">
        {editing ? (
          <form onSubmit={save} onKeyDown={(e) => {
            if (e.key === "Escape" && !pending) { e.preventDefault(); closeEditor(); }
          }} className="rounded-xl border border-[var(--line-strong)] bg-[var(--surface)] p-3">
            <label className="block text-sm font-medium">
              {t("mtg.actions.taskText")}
              <textarea name="text" autoFocus dir="auto" value={text} onChange={(e) => setText(e.target.value)}
                maxLength={1000} rows={3} required disabled={pending}
                className="field mt-2 w-full resize-y text-sm leading-6" />
            </label>
            <div className="mt-3 grid gap-3 sm:grid-cols-2">
              <label className="min-w-0 text-xs text-[var(--muted)]">
                {t("mtg.actions.owner")}
                <select name="owner" value={owner} onChange={(e) => setOwner(e.target.value)} disabled={pending || !participants}
                  className="field mt-1 w-full text-sm">
                  <option value="">{t("mtg.common.noOwner")}</option>
                  {owner && !participants?.some(p => p.id === owner) ? <option value={owner}>{item.ownerName}</option> : null}
                  {(participants ?? []).map(p => <option key={p.id} value={p.id}>{p.displayName}</option>)}
                </select>
                {!participants ? <button type="button" onClick={onNeedParticipants} className="mt-1 underline">{t("mtg.common.retry")}</button> : null}
              </label>
              <label className="min-w-0 text-xs text-[var(--muted)]">
                {t("mtg.actions.dueOptional")}
                <input name="dueDate" type="date" dir="ltr" value={dueDate} disabled={pending}
                  onChange={(e) => setDueDate(e.target.value)} className="field mt-1 w-full min-w-0 text-sm" />
              </label>
            </div>
            <div className="mt-3 flex flex-wrap gap-2">
              <Button type="submit" size="sm" disabled={pending || !text.trim()}>{t("mtg.actions.saveChanges")}</Button>
              <Button type="button" size="sm" variant="ghost" disabled={pending} onClick={closeEditor}>{t("common.cancel")}</Button>
            </div>
          </form>
        ) : (
          <>
            <button ref={editButton} type="button" disabled={!canWrite || pending} onClick={openEditor}
              title={canWrite ? t("mtg.actions.editTask") : undefined}
              className={`min-h-11 w-full rounded text-start text-[0.9375rem] leading-7 [overflow-wrap:anywhere] enabled:hover:text-[var(--accent-brand)] ${done || dismissed ? "text-[var(--faint)] line-through" : "text-[var(--ink)]"}`}>
              <bdi>{item.text}</bdi>
            </button>
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <button type="button" disabled={!canWrite || pending} onClick={openEditor} className={metaClass}
                aria-label={`${t("mtg.actions.owner")}: ${item.ownerName || t("mtg.common.noOwner")}`}>
                <span aria-hidden className="grid size-5 place-items-center rounded-full bg-[var(--sunken)] text-[0.625rem] font-bold">{item.ownerName?.trim().slice(0, 1) || "?"}</span>
                <bdi>{item.ownerName || t("mtg.common.noOwner")}</bdi>
              </button>
              {item.dueDate ? <button type="button" disabled={!canWrite || pending} onClick={openEditor} className={metaClass}>
                {t("mtg.common.due", { date: formatDate(item.dueDate, t.locale) })}
              </button> : null}
              {onCite && item.sourceUtteranceId ? <button type="button" onClick={onCite}
                title={t("mtg.actions.jumpToSource")} className="inline-flex min-h-9 items-center gap-1 rounded-lg px-2 text-xs font-medium text-[var(--accent-brand)] hover:bg-[var(--tint-brand)]">
                {t("mtg.actions.inMeeting")}{item.sourceStartMs != null ? <bdi className="tabular-nums">{formatClock(item.sourceStartMs)}</bdi> : null}
              </button> : null}
              {meetingHref ? <Link href={meetingHref} className="min-h-9 py-2 text-xs text-[var(--accent-brand)] hover:underline">{t("mtg.actions.jumpToSource")}</Link> : null}
              {item.mineReason === "unassigned_on_my_meeting" ? <span className="text-xs text-[var(--muted)]">{t("mtg.actions.unassignedMine")}</span> : null}
              {dismissed ? <span className="text-xs text-[var(--muted)]">{t("mtg.actions.dismissedNote")}</span> : null}
            </div>
          </>
        )}
      </div>
      {canWrite && !editing ? (
        <details ref={menuRef} className="relative shrink-0" onKeyDown={(e) => {
          if (e.key === "Escape" && menuRef.current) { menuRef.current.open = false; menuRef.current.querySelector("summary")?.focus(); }
        }}>
          <summary aria-label={t("mtg.actions.moreOptions")} title={t("mtg.actions.moreOptions")}
            className="grid size-11 cursor-pointer list-none place-items-center rounded-lg text-xl text-[var(--muted)] hover:bg-[var(--sunken)] [&::-webkit-details-marker]:hidden">⋯</summary>
          <div className="absolute end-0 top-11 z-20 w-44 rounded-xl border border-[var(--line)] bg-[var(--surface)] p-1 shadow-[var(--shadow-pop)]">
            <button type="button" disabled={pending} onClick={openEditor} className="min-h-11 w-full rounded-lg px-3 text-start text-sm hover:bg-[var(--sunken)]">{t("mtg.actions.editTask")}</button>
            <button type="button" disabled={pending} onClick={() => { if (menuRef.current) menuRef.current.open = false; void update({ status: dismissed ? "open" : "dismissed" }); }}
              className="min-h-11 w-full rounded-lg px-3 text-start text-sm hover:bg-[var(--sunken)]">{dismissed ? t("mtg.actions.restore") : t("mtg.actions.dismiss")}</button>
            <button type="button" disabled={pending} onClick={() => { if (menuRef.current) menuRef.current.open = false; onDelete(); }}
              className="min-h-11 w-full rounded-lg px-3 text-start text-sm text-[var(--color-danger)] hover:bg-[var(--color-danger-soft)]">{t("mtg.actions.deleteTask")}</button>
          </div>
        </details>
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
 * Ownership is selected explicitly from the meeting's participants. Leaving
 * the selection empty keeps the task unassigned; names never enter its text.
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
  const actionsRef = useRef(ws.actions);
  actionsRef.current = ws.actions;
  const participants = ws.participants.map((p) => ({ id: p.id, displayName: p.displayName }));
  const nameOf = (id: string | null) => ws.participants.find((p) => p.id === id)?.displayName ?? null;

  const sourceTimes = new Map(ws.utterances.map(u => [u.id, u.startMs]));

  const toTask = (a: WsAction): TaskItem => ({
    id: a.id,
    text: a.text,
    ownerParticipantId: a.ownerParticipantId,
    ownerName: nameOf(a.ownerParticipantId),
    dueDate: a.dueDate,
    status: a.status,
    sourceUtteranceId: a.sourceUtteranceId,
    sourceStartMs: a.sourceUtteranceId ? sourceTimes.get(a.sourceUtteranceId) : null,
  });

  async function patch(a: WsAction, p: Patch) {
    const next: WsAction = {
      ...a,
      ...(p.text !== undefined ? { text: p.text } : {}),
      ...(p.owner_participant_id !== undefined ? { ownerParticipantId: p.owner_participant_id } : {}),
      ...(p.due_date !== undefined ? { dueDate: p.due_date } : {}),
      ...(p.status ? { status: p.status } : {}),
    };
    try {
      await api(`/action-items/${a.id}`, { method: "PATCH", json: p });
      onChange(actionsRef.current.map((x) => (x.id === a.id ? next : x)));
    } catch (err) {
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
    const match = ws.participants.find(p => p.id === owner);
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
          text,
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

  return (
    <div dir={t.dir}>
      <p className="mb-4 text-sm leading-6 text-[var(--muted)]">{t("mtg.actions.howItWorks")}</p>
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
        <div className="space-y-5">
          {groupTasksByOwner(visible).map(group => (
            <section key={group.key} aria-label={nameOf(group.ownerParticipantId) || t("mtg.common.noOwner")}>
              <h3 className="flex items-center gap-2 border-b border-[var(--line)] pb-2 text-sm font-semibold">
                <bdi>{nameOf(group.ownerParticipantId) || t("mtg.common.noOwner")}</bdi>
                <span className="rounded-full bg-[var(--sunken)] px-2 py-0.5 text-xs font-normal text-[var(--muted)]">{group.items.length}</span>
              </h3>
              <ul>
                {group.items.map(a => <ActionItemRow key={a.id} item={toTask(a)} participants={participants}
                  canWrite={ws.canWrite} onPatch={p => patch(a, p)} onDelete={() => void remove(a)}
                  onCite={a.sourceUtteranceId ? () => onCite(a.sourceUtteranceId!) : undefined} />)}
              </ul>
            </section>
          ))}
        </div>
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
            <label className="mt-3 block text-xs text-[var(--muted)]">
              {t("mtg.actions.ownerPlaceholder")}
              <select value={owner} onChange={e => setOwner(e.target.value)} className="field mt-1 w-full text-sm">
                <option value="">{t("mtg.common.noOwner")}</option>
                {participants.map(p => <option key={p.id} value={p.id}>{p.displayName}</option>)}
              </select>
            </label>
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
