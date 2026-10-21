"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { ListChecks, RotateCw } from "@/components/icons";
import { TasksRouteLoading } from "@/components/skeletons/routes";
import { PageHeader } from "@/components/shell/PageHeader";
import { Button } from "@/components/ui/Button";
import { Chip, EmptyState } from "@/components/ui/primitives";
import {
  ActionItemRow,
  ExportMenu,
  UndoToast,
  patchErrorKey,
  type Patch,
  type TaskItem,
} from "@/components/meetings/ActionItems";
import { useT } from "@/lib/i18n/client";
import { api } from "@/lib/store";

/**
 * Every action item assigned to me, across all meetings. FR-SUM-012–014.
 *
 * "Mine" is the server's definition (api/ask.ts): attributed to a participant
 * linked to my account — which the pipeline fills in from the meeting's
 * attendees (C15) — or, as a clearly labelled fallback, unowned on a meeting I
 * own. Items are edited in place, deleted with an undo, and exported as CSV,
 * iCalendar to-dos or a checklist.
 */

interface TaskRow {
  id: string;
  session_id: string;
  text: string;
  owner_participant_id: string | null;
  owner_name: string | null;
  due_date: string | null;
  status: "open" | "done" | "dismissed";
  source_utterance_id: string | null;
  session_title: string;
  session_started_at: string | null;
  mine_reason: "assigned" | "unassigned_on_my_meeting" | null;
}

function toTask(r: TaskRow): TaskItem {
  return {
    id: r.id,
    text: r.text,
    ownerParticipantId: r.owner_participant_id,
    ownerName: r.owner_name,
    dueDate: r.due_date,
    status: r.status,
    sourceUtteranceId: r.source_utterance_id,
    sessionId: r.session_id,
    sessionTitle: r.session_title,
    mineReason: r.mine_reason,
  };
}

type Status = "open" | "done" | "dismissed";

export default function TasksPage() {
  const t = useT();
  const [status, setStatus] = useState<Status>("open");
  const [scope, setScope] = useState<"me" | "all">("me");
  const [rows, setRows] = useState<TaskItem[] | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [failed, setFailed] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [nonce, setNonce] = useState(0);
  const [undo, setUndo] = useState<TaskItem | null>(null);
  const [participants, setParticipants] = useState<Record<string, { id: string; displayName: string }[]>>({});

  const query = useCallback(
    (after?: string) => {
      const qs = new URLSearchParams({ status, limit: "50" });
      if (scope === "me") qs.set("owner", "me");
      if (after) qs.set("cursor", after);
      return qs;
    },
    [status, scope],
  );

  useEffect(() => {
    let cancelled = false;
    setRows(null);
    setFailed(false);
    api<{ data: TaskRow[]; next_cursor: string | null }>(`/action-items?${query()}`)
      .then((page) => {
        if (cancelled) return;
        setRows(page.data.map(toTask));
        setCursor(page.next_cursor);
      })
      .catch(() => !cancelled && setFailed(true));
    return () => {
      cancelled = true;
    };
  }, [query, nonce]);

  async function loadMore() {
    if (!cursor) return;
    setLoadingMore(true);
    try {
      const page = await api<{ data: TaskRow[]; next_cursor: string | null }>(`/action-items?${query(cursor)}`);
      setRows((r) => [...(r ?? []), ...page.data.map(toTask)]);
      setCursor(page.next_cursor);
    } catch {
      setError(t("mtg.tasks.loadMoreFailed"));
    } finally {
      setLoadingMore(false);
    }
  }

  /** The owner picker needs the meeting's participants; loaded once per meeting. */
  async function needParticipants(sessionId: string) {
    if (participants[sessionId]) return;
    try {
      const r = await api<{ data: { id: string; display_name: string }[] }>(`/sessions/${sessionId}/participants`);
      setParticipants((p) => ({ ...p, [sessionId]: r.data.map((x) => ({ id: x.id, displayName: x.display_name })) }));
    } catch {
      setError(t("mtg.tasks.participantsFailed"));
    }
  }

  async function patch(task: TaskItem, p: Patch) {
    const ownerName =
      p.owner_participant_id !== undefined
        ? (participants[task.sessionId ?? ""]?.find((x) => x.id === p.owner_participant_id)?.displayName ?? null)
        : task.ownerName;
    const next: TaskItem = {
      ...task,
      ...(p.text !== undefined ? { text: p.text } : {}),
      ...(p.owner_participant_id !== undefined ? { ownerParticipantId: p.owner_participant_id, ownerName } : {}),
      ...(p.due_date !== undefined ? { dueDate: p.due_date } : {}),
      ...(p.status ? { status: p.status } : {}),
    };
    try {
      await api(`/action-items/${task.id}`, { method: "PATCH", json: p });
      // Move between groups only after confirmation; a failed save keeps its editor.
      setRows((r) => r && (next.status !== status ? r.filter((x) => x.id !== task.id) : r.map((x) => (x.id === task.id ? next : x))));
    } catch (err) {
      setError(t(patchErrorKey(err)));
      throw err;
    }
  }

  async function remove(task: TaskItem) {
    const before = rows;
    setRows((r) => r && r.filter((x) => x.id !== task.id));
    try {
      await api(`/action-items/${task.id}`, { method: "PATCH", json: { deleted: true } });
      setUndo(task);
    } catch (err) {
      setRows(before);
      setError(t(patchErrorKey(err)));
    }
  }

  async function restore(task: TaskItem) {
    setUndo(null);
    try {
      await api(`/action-items/${task.id}`, { method: "PATCH", json: { deleted: false } });
      setRows((r) => (r ? [task, ...r] : r));
    } catch (err) {
      setError(t(patchErrorKey(err)));
    }
  }

  if (rows === null && !failed) return <TasksRouteLoading />;

  const exportQuery = `status=${status}${scope === "me" ? "&owner=me" : ""}`;

  const meetingGroups = new Map<string, TaskItem[]>();
  for (const task of rows ?? []) {
    const key = task.sessionId ?? task.id;
    const group = meetingGroups.get(key);
    if (group) group.push(task);
    else meetingGroups.set(key, [task]);
  }

  return (
    <>
      <PageHeader title={t("mtg.tasks.title")} subtitle={t("mtg.tasks.subtitle")} />
      <main id="main" className="mx-auto max-w-4xl px-6 py-8">
        <div className="mb-4 flex flex-wrap items-center gap-2">
          <Chip selected={status === "open"} onClick={() => setStatus("open")}>
            {t("mtg.tasks.open")}
          </Chip>
          <Chip selected={status === "done"} onClick={() => setStatus("done")}>
            {t("mtg.tasks.done")}
          </Chip>
          <Chip selected={status === "dismissed"} onClick={() => setStatus("dismissed")}>
            {t("mtg.tasks.dismissed")}
          </Chip>
          <span className="mx-1 h-5 w-px bg-[var(--line-strong)]" aria-hidden />
          <Chip selected={scope === "me"} onClick={() => setScope("me")}>
            {t("mtg.tasks.mine")}
          </Chip>
          <Chip selected={scope === "all"} onClick={() => setScope("all")}>
            {t("mtg.tasks.all")}
          </Chip>
          <div className="ms-auto">
            <ExportMenu
              csvHref={`/api/v1/action-items/export?format=csv&${exportQuery}`}
              icsHref={`/api/v1/action-items/export?format=ics&${exportQuery}`}
              items={rows ?? []}
            />
          </div>
        </div>
        {scope === "me" ? (
          <p className="mb-3 text-[0.75rem] leading-5 text-[var(--muted)]">{t("mtg.tasks.mineNote")}</p>
        ) : null}

        {error ? (
          <p role="alert" className="mb-3 text-[0.8125rem] text-[var(--color-danger)]">
            {error}
          </p>
        ) : null}

        <section className="surface p-4">
          {failed ? (
            <EmptyState
              icon={<RotateCw size={22} />}
              title={t("mtg.tasks.failedTitle")}
              description={t("mtg.tasks.failedBody")}
              action={
                <Button variant="secondary" icon={<RotateCw size={15} />} onClick={() => setNonce((n) => n + 1)}>
                  {t("mtg.common.retry")}
                </Button>
              }
            />
          ) : !rows || rows.length === 0 ? (
            <EmptyState
              icon={<ListChecks size={22} />}
              title={
                status === "open"
                  ? t("mtg.tasks.emptyOpen")
                  : status === "done"
                    ? t("mtg.tasks.emptyDone")
                    : t("mtg.tasks.emptyDismissed")
              }
              description={status === "open" ? t("mtg.tasks.emptyOpenBody") : t("mtg.tasks.emptyOtherBody")}
            />
          ) : (
            <div className="space-y-6">
              {[...meetingGroups].map(([sessionId, tasks]) => (
                <section key={sessionId} aria-label={tasks[0].sessionTitle || t("mtg.common.meeting")}>
                  <h2 className="border-b border-[var(--line)] pb-2 text-sm font-semibold">
                    <Link href={`/meetings/${sessionId}`} className="text-[var(--accent-brand)] hover:underline">
                      <bdi>{tasks[0].sessionTitle || t("mtg.common.meeting")}</bdi>
                    </Link>
                  </h2>
                  <ul>
                    {tasks.map(task => <ActionItemRow key={task.id} item={task}
                      participants={task.sessionId ? (participants[task.sessionId] ?? null) : null}
                      onNeedParticipants={() => task.sessionId && void needParticipants(task.sessionId)}
                      canWrite onPatch={p => patch(task, p)} onDelete={() => void remove(task)}
                      meetingHref={task.sourceUtteranceId ? `/meetings/${task.sessionId}?u=${task.sourceUtteranceId}` : undefined} />)}
                  </ul>
                </section>
              ))}
            </div>
          )}
          {cursor ? (
            <div className="mt-3 border-t border-[var(--line)] pt-3 text-center">
              <Button variant="ghost" size="sm" onClick={() => void loadMore()} disabled={loadingMore}>
                {loadingMore ? t("mtg.common.loading") : t("mtg.tasks.loadMore")}
              </Button>
            </div>
          ) : null}
        </section>
      </main>
      {undo ? (
        <UndoToast message={t("mtg.actions.deleted")} onUndo={() => void restore(undo)} onDone={() => setUndo(null)} />
      ) : null}
    </>
  );
}
