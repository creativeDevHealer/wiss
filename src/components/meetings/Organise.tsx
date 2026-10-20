"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  Close,
  Download,
  Folder,
  Heart,
  MessageSquare,
  Pencil,
  Plus,
  Tag,
  Trash2,
  Users,
} from "@/components/icons";
import { Button } from "@/components/ui/Button";
import { Modal } from "@/components/ui/Modal";
import { Spinner } from "@/components/ui/Spinner";
import { formatClock, formatDateTime } from "@/lib/format";
import { useT } from "@/lib/i18n/client";
import type { TKey } from "@/lib/i18n/translate";
import { ApiError, api } from "@/lib/store";

/**
 * Organising the archive. FR-MTG-005 (timestamped comments), FR-MTG-006
 * (folder, tag, favourite), FR-MTG-022 (bulk actions), FR-TEA-005 (shared
 * folders).
 *
 * Every write here goes to the endpoint that owns the row and applies locally
 * at once; a failed call reverts and says so, so nothing looks saved that is
 * not.
 */

export interface FolderRow {
  id: string;
  name: string;
  created_by: string;
  can_manage: boolean;
  session_count: number;
  shared: boolean;
  /** Admins only. */
  granted_membership_ids?: string[];
}

export interface TagRow {
  tag: string;
  sessions: number;
}

export type ArchiveView =
  | { kind: "all" }
  | { kind: "favorites" }
  | { kind: "unfiled" }
  | { kind: "folder"; id: string };

/** Re-seeds a dialog's fields on its closed→open transition. */
function useReseed(open: boolean, seed: () => void) {
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) seed();
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The client's spelling of a tag — the server normalises the same way. */
export function normaliseTag(raw: string): string {
  return raw.normalize("NFC").replace(/^#+/, "").replace(/\s+/g, " ").trim().toLocaleLowerCase("en");
}

export function useFolders() {
  const [folders, setFolders] = useState<FolderRow[] | null>(null);
  const reload = useCallback(async () => {
    try {
      const r = await api<{ data: FolderRow[] }>("/folders");
      setFolders(r.data);
    } catch {
      setFolders((f) => f ?? []);
    }
  }, []);
  useEffect(() => {
    void reload();
  }, [reload]);
  return { folders: folders ?? [], loaded: folders !== null, reload };
}

export function useTags() {
  const [tags, setTags] = useState<TagRow[]>([]);
  const reload = useCallback(async () => {
    try {
      setTags((await api<{ data: TagRow[] }>("/tags")).data);
    } catch {
      /* suggestions only; the editor works without them */
    }
  }, []);
  useEffect(() => {
    void reload();
  }, [reload]);
  return { tags, reload };
}

/* ---------------------------------------------------------------------------
 * The folder strip over the archive
 * ------------------------------------------------------------------------- */

export function FolderStrip({
  view,
  onView,
  folders,
  isAdmin,
  onNew,
  onRename,
  onDelete,
  onAccess,
}: {
  view: ArchiveView;
  onView: (v: ArchiveView) => void;
  folders: FolderRow[];
  isAdmin: boolean;
  onNew: () => void;
  onRename: (f: FolderRow) => void;
  onDelete: (f: FolderRow) => void;
  onAccess: (f: FolderRow) => void;
}) {
  const t = useT();
  const current = view.kind === "folder" ? folders.find((f) => f.id === view.id) : undefined;
  const chip = (active: boolean) =>
    `inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full border px-3 text-[0.75rem] font-medium transition ${
      active
        ? "border-[var(--color-brand-400)] bg-[var(--tint-brand)] text-[var(--accent-brand-strong)]"
        : "border-[var(--line-strong)] bg-[var(--surface)] text-[var(--ink-2)] hover:border-[var(--color-brand-300)]"
    }`;

  return (
    <div className="mt-4">
      <div role="tablist" aria-label={t("mtg.folders.label")} className="flex flex-wrap items-center gap-1.5">
        <button type="button" role="tab" aria-selected={view.kind === "all"} className={chip(view.kind === "all")} onClick={() => onView({ kind: "all" })}>
          {t("mtg.folders.all")}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={view.kind === "favorites"}
          className={chip(view.kind === "favorites")}
          onClick={() => onView({ kind: "favorites" })}
        >
          <Heart size={13} variant="Bold" className="text-[#e11d48]" />
          {t("mtg.folders.favorites")}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={view.kind === "unfiled"}
          className={chip(view.kind === "unfiled")}
          onClick={() => onView({ kind: "unfiled" })}
        >
          {t("mtg.common.unfiled")}
        </button>
        {folders.map((f) => {
          const active = view.kind === "folder" && view.id === f.id;
          return (
            <button
              key={f.id}
              type="button"
              role="tab"
              aria-selected={active}
              className={chip(active)}
              onClick={() => onView({ kind: "folder", id: f.id })}
            >
              <Folder size={13} />
              <bdi>{f.name}</bdi>
              <span className="text-[var(--faint)]">
                <bdi>{f.session_count}</bdi>
              </span>
              {f.shared ? <Users size={12} aria-label={t("mtg.folders.shared")} /> : null}
            </button>
          );
        })}
        <button type="button" className={`${chip(false)} border-dashed`} onClick={onNew}>
          <Plus size={13} />
          {t("mtg.folders.newFolder")}
        </button>
      </div>

      {current?.can_manage ? (
        <div className="mt-2 flex flex-wrap items-center gap-3 text-[0.75rem]">
          <button type="button" onClick={() => onRename(current)} className="inline-flex items-center gap-1 text-[var(--ink-2)] hover:text-[var(--ink)]">
            <Pencil size={12} />
            {t("mtg.folders.rename")}
          </button>
          {isAdmin ? (
            <button type="button" onClick={() => onAccess(current)} className="inline-flex items-center gap-1 text-[var(--ink-2)] hover:text-[var(--ink)]">
              <Users size={12} />
              {current.shared ? t("mtg.folders.manageSharing") : t("mtg.folders.shareWithTeam")}
            </button>
          ) : null}
          <button type="button" onClick={() => onDelete(current)} className="inline-flex items-center gap-1 text-[var(--color-danger)] hover:underline">
            <Trash2 size={12} />
            {t("mtg.folders.deleteFolder")}
          </button>
        </div>
      ) : null}
    </div>
  );
}

/* ---------------------------------------------------------------------------
 * Create / rename a folder
 * ------------------------------------------------------------------------- */

export function FolderNameDialog({
  open,
  folder,
  onClose,
  onSaved,
}: {
  open: boolean;
  /** Renames this folder; creates a new one when absent. */
  folder?: FolderRow | null;
  onClose: () => void;
  onSaved: (f: { id: string; name: string }) => void;
}) {
  const t = useT();
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useReseed(open, () => {
    setName(folder?.name ?? "");
    setError(null);
    setBusy(false);
  });

  async function submit() {
    const n = name.trim();
    if (!n || busy) return;
    setBusy(true);
    setError(null);
    try {
      const saved = folder
        ? await api<{ id: string; name: string }>(`/folders/${folder.id}`, { method: "PATCH", json: { name: n } })
        : await api<{ id: string; name: string }>("/folders", { method: "POST", json: { name: n } });
      onSaved(saved);
      onClose();
    } catch (err) {
      setError(
        t(
          err instanceof ApiError && err.meta?.code === "folder_exists"
            ? "mtg.folderName.exists"
            : err instanceof ApiError && err.code === "forbidden"
              ? "mtg.folderName.forbidden"
              : "mtg.common.saveFailed",
        ),
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={folder ? t("mtg.folderName.renameTitle") : t("mtg.folders.newFolder")}
      width="sm"
      footer={
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button onClick={submit} disabled={!name.trim() || busy}>
            {busy ? t("mtg.common.saving") : folder ? t("common.save") : t("mtg.folderName.create")}
          </Button>
        </div>
      }
    >
      <input
        autoFocus
        value={name}
        maxLength={80}
        onChange={(e) => setName(e.target.value)}
        onKeyDown={(e) => e.key === "Enter" && submit()}
        className="field h-10 text-[0.875rem]"
        placeholder={t("mtg.folderName.placeholder")}
        aria-label={t("mtg.folderName.label")}
      />
      {error ? (
        <p role="alert" className="mt-2 text-[0.8125rem] text-[var(--color-danger)]">
          {error}
        </p>
      ) : null}
    </Modal>
  );
}

/* ---------------------------------------------------------------------------
 * Share a folder with members — FR-TEA-005
 * ------------------------------------------------------------------------- */

interface MemberRow {
  id: string;
  role: string;
  accepted_at: string | null;
  email: string | null;
  display_name: string | null;
}

export function FolderAccessDialog({
  folder,
  onClose,
  onSaved,
}: {
  folder: FolderRow | null;
  onClose: () => void;
  onSaved: () => void;
}) {
  const t = useT();
  const open = folder !== null;
  const [members, setMembers] = useState<MemberRow[] | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useReseed(open, () => {
    setPicked(new Set(folder?.granted_membership_ids ?? []));
    setError(null);
    setBusy(false);
  });

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    api<{ data: MemberRow[] }>("/workspace/members")
      .then((r) => !cancelled && setMembers(r.data.filter((m) => m.accepted_at)))
      .catch(() => !cancelled && setMembers([]));
    return () => {
      cancelled = true;
    };
  }, [open]);

  async function save() {
    if (!folder) return;
    setBusy(true);
    setError(null);
    try {
      await api(`/folders/${folder.id}/access`, { method: "PUT", json: { membership_ids: [...picked] } });
      onSaved();
      onClose();
    } catch {
      setError(t("mtg.common.saveFailed"));
    } finally {
      setBusy(false);
    }
  }

  const toggle = (id: string) =>
    setPicked((s) => {
      const next = new Set(s);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={t("mtg.folderAccess.title")}
      subtitle={folder?.name}
      footer={
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button onClick={save} disabled={busy || members === null}>
            {busy ? t("mtg.common.saving") : t("common.save")}
          </Button>
        </div>
      }
    >
      <p className="text-[0.8125rem] leading-6 text-[var(--ink-2)]">{t("mtg.folderAccess.body")}</p>
      {members === null ? (
        <div className="mt-4 flex justify-center">
          <Spinner />
        </div>
      ) : (
        <ul className="mt-3 max-h-72 space-y-1 overflow-y-auto scroll-thin">
          {members.map((m) => {
            const admin = m.role === "admin";
            return (
              <li key={m.id}>
                <label className="flex items-center gap-2.5 rounded-lg px-2 py-1.5 text-[0.875rem] hover:bg-[var(--sunken)]">
                  <input
                    type="checkbox"
                    checked={admin || picked.has(m.id)}
                    disabled={admin}
                    onChange={() => toggle(m.id)}
                    className="size-4 accent-[var(--color-brand-600)]"
                  />
                  <span className="min-w-0 flex-1 truncate">
                    <bdi>{m.display_name || m.email}</bdi>
                    {m.display_name && m.email ? (
                      <span className="ms-1.5 text-[0.75rem] text-[var(--muted)]">
                        <bdi>{m.email}</bdi>
                      </span>
                    ) : null}
                  </span>
                  {admin ? <span className="text-[0.6875rem] text-[var(--muted)]">{t("mtg.folderAccess.admin")}</span> : null}
                </label>
              </li>
            );
          })}
        </ul>
      )}
      {error ? (
        <p role="alert" className="mt-2 text-[0.8125rem] text-[var(--color-danger)]">
          {error}
        </p>
      ) : null}
    </Modal>
  );
}

/* ---------------------------------------------------------------------------
 * Favourite and tags on one meeting
 * ------------------------------------------------------------------------- */

export function FavoriteButton({
  sessionId,
  favorite,
  onChange,
  size = 16,
}: {
  sessionId: string;
  favorite: boolean;
  onChange: (next: boolean) => void;
  size?: number;
}) {
  const t = useT();
  const busy = useRef(false);
  async function toggle(e: React.MouseEvent) {
    // Rows are links; a heart press must not also navigate.
    e.preventDefault();
    e.stopPropagation();
    if (busy.current) return;
    const next = !favorite;
    busy.current = true;
    onChange(next);
    try {
      await api(`/sessions/${sessionId}/favorite`, next ? { method: "PUT", json: {} } : { method: "DELETE" });
    } catch {
      onChange(!next);
    } finally {
      busy.current = false;
    }
  }
  const label = favorite ? t("mtg.favorite.remove") : t("mtg.favorite.add");
  return (
    <button
      type="button"
      onClick={toggle}
      aria-pressed={favorite}
      aria-label={label}
      title={label}
      className={`grid size-8 shrink-0 place-items-center rounded-lg transition hover:bg-[var(--sunken)] ${
        favorite ? "text-[#e11d48]" : "text-[var(--faint)] hover:text-[var(--ink-2)]"
      }`}
    >
      <Heart size={size} variant={favorite ? "Bold" : "Linear"} />
    </button>
  );
}

export function TagEditor({
  sessionId,
  tags,
  suggestions,
  onChange,
}: {
  sessionId: string;
  tags: string[];
  suggestions: string[];
  onChange: (tags: string[]) => void;
}) {
  const t = useT();
  const [draft, setDraft] = useState("");
  const [error, setError] = useState<string | null>(null);

  async function save(next: string[]) {
    const before = tags;
    onChange(next);
    setError(null);
    try {
      const r = await api<{ tags: string[] }>(`/sessions/${sessionId}/tags`, { method: "PUT", json: { tags: next } });
      onChange(r.tags);
    } catch {
      onChange(before);
      setError(t("mtg.tags.saveFailed"));
    }
  }

  function add(raw: string) {
    const tag = normaliseTag(raw);
    setDraft("");
    if (!tag || tags.includes(tag)) return;
    void save([...tags, tag]);
  }

  const listId = `tag-suggestions-${sessionId}`;
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <Tag size={13} className="text-[var(--faint)]" aria-hidden />
      {tags.map((tag) => (
        <span
          key={tag}
          className="inline-flex items-center gap-1 rounded-full bg-[var(--sunken)] px-2 py-0.5 text-[0.75rem] text-[var(--ink-2)]"
        >
          <bdi>{tag}</bdi>
          <button
            type="button"
            onClick={() => save(tags.filter((x) => x !== tag))}
            aria-label={t("mtg.tags.remove", { tag })}
            className="text-[var(--faint)] hover:text-[var(--ink)]"
          >
            <Close size={10} />
          </button>
        </span>
      ))}
      <input
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === ",") {
            e.preventDefault();
            add(draft);
          }
        }}
        onBlur={() => draft.trim() && add(draft)}
        list={listId}
        maxLength={40}
        placeholder={t("mtg.tags.add")}
        aria-label={t("mtg.tags.add")}
        className="h-7 w-28 rounded-full border border-dashed border-[var(--line-strong)] bg-transparent px-2.5 text-[0.75rem] text-[var(--ink)] outline-none focus:border-[var(--color-brand-400)]"
      />
      <datalist id={listId}>
        {suggestions
          .filter((s) => !tags.includes(s))
          .map((s) => (
            <option key={s} value={s} />
          ))}
      </datalist>
      {error ? (
        <span role="alert" className="text-[0.75rem] text-[var(--color-danger)]">
          {error}
        </span>
      ) : null}
    </div>
  );
}

/** Files one meeting. `value` null is "no folder". */
export function FolderSelect({
  value,
  folders,
  onChange,
  disabled,
}: {
  value: string | null;
  folders: FolderRow[];
  onChange: (folderId: string | null) => void;
  disabled?: boolean;
}) {
  const t = useT();
  return (
    <label className="inline-flex items-center gap-1.5 text-[0.8125rem] text-[var(--muted)]">
      <Folder size={14} aria-hidden />
      <span className="sr-only">{t("mtg.folders.select")}</span>
      <select
        value={value ?? ""}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value || null)}
        className="h-8 rounded-lg border border-[var(--line-strong)] bg-[var(--surface)] px-2 text-[0.8125rem] text-[var(--ink-2)]"
      >
        <option value="">{t("mtg.common.unfiled")}</option>
        {folders.map((f) => (
          <option key={f.id} value={f.id}>
            {f.name}
          </option>
        ))}
      </select>
    </label>
  );
}

/* ---------------------------------------------------------------------------
 * Bulk actions — FR-MTG-022
 * ------------------------------------------------------------------------- */

type BulkResult = { done: string[]; skipped: string[] };

/** "Done in N meetings", naming the ones skipped for want of permission. */
export function bulkResultKey(r: BulkResult): TKey {
  return r.skipped.length ? "mtg.bulk.doneSkipped" : "mtg.bulk.done";
}

export function BulkBar({
  items,
  folders,
  tagSuggestions,
  onClear,
  onDone,
}: {
  items: { id: string; title: string }[];
  folders: FolderRow[];
  tagSuggestions: string[];
  onClear: () => void;
  /** After a change the server made; the page reloads what it shows. */
  onDone: (action: string, result: BulkResult) => void;
}) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [tagging, setTagging] = useState(false);
  const [tag, setTag] = useState("");
  const [exporting, setExporting] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const ids = items.map((i) => i.id);

  async function run(action: string, extra: Record<string, unknown> = {}) {
    setBusy(true);
    setMessage(null);
    try {
      const r = await api<BulkResult>("/sessions/bulk", { method: "POST", json: { ids, action, ...extra } });
      // Honest about partial results: what was skipped, and why it can be.
      setMessage(t(bulkResultKey(r), { done: r.done.length, skipped: r.skipped.length }));
      onDone(action, r);
    } catch {
      setMessage(t("mtg.common.actionFailed"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <div
        role="toolbar"
        aria-label={t("mtg.bulk.toolbar")}
        className="mobile-bottom-clearance fixed inset-x-0 bottom-6 z-40 mx-auto flex w-fit max-w-[calc(100%-2rem)] flex-wrap items-center gap-2 rounded-2xl border border-[var(--line)] bg-[var(--surface)] px-3 py-2 shadow-[var(--shadow-pop)] animate-fade-up"
      >
        <span className="px-1 text-[0.8125rem] font-bold text-[var(--ink)]">
          {t.rich("mtg.bulk.selected", { count: <bdi>{items.length}</bdi> })}
        </span>
        <Button size="sm" variant="ghost" icon={<Heart size={14} />} disabled={busy} onClick={() => run("favorite")}>
          {t("mtg.bulk.favorite")}
        </Button>
        <label className="inline-flex items-center">
          <span className="sr-only">{t("mtg.bulk.move")}</span>
          <select
            value=""
            disabled={busy}
            onChange={(e) => {
              const v = e.target.value;
              if (v) void run("move", { folder_id: v === "__none" ? null : v });
            }}
            className="h-8 rounded-lg border border-[var(--line-strong)] bg-[var(--surface)] px-2 text-[0.8125rem] text-[var(--ink-2)]"
          >
            <option value="">{t("mtg.bulk.movePlaceholder")}</option>
            <option value="__none">{t("mtg.common.unfiled")}</option>
            {folders.map((f) => (
              <option key={f.id} value={f.id}>
                {f.name}
              </option>
            ))}
          </select>
        </label>
        {tagging ? (
          <form
            className="inline-flex items-center gap-1"
            onSubmit={(e) => {
              e.preventDefault();
              const normalised = normaliseTag(tag);
              if (!normalised) return;
              setTagging(false);
              setTag("");
              void run("tag", { tag: normalised });
            }}
          >
            <input
              autoFocus
              value={tag}
              onChange={(e) => setTag(e.target.value)}
              list="bulk-tag-suggestions"
              maxLength={40}
              placeholder={t("mtg.common.tag")}
              aria-label={t("mtg.bulk.tagLabel")}
              className="h-8 w-28 rounded-lg border border-[var(--line-strong)] bg-[var(--surface)] px-2 text-[0.8125rem]"
            />
            <datalist id="bulk-tag-suggestions">
              {tagSuggestions.map((s) => (
                <option key={s} value={s} />
              ))}
            </datalist>
            <Button size="sm" type="submit" disabled={!tag.trim()}>
              {t("mtg.common.add")}
            </Button>
          </form>
        ) : (
          <Button size="sm" variant="ghost" icon={<Tag size={14} />} disabled={busy} onClick={() => setTagging(true)}>
            {t("mtg.common.tag")}
          </Button>
        )}
        <Button size="sm" variant="ghost" icon={<Download size={14} />} disabled={busy} onClick={() => setExporting(true)}>
          {t("mtg.common.export")}
        </Button>
        <Button size="sm" variant="ghost" icon={<Trash2 size={14} />} disabled={busy} onClick={() => setConfirmDelete(true)}>
          {t("mtg.common.delete")}
        </Button>
        {busy ? <Spinner size={14} /> : null}
        <button
          type="button"
          onClick={onClear}
          aria-label={t("mtg.bulk.clear")}
          className="grid size-8 place-items-center rounded-lg text-[var(--muted)] hover:bg-[var(--sunken)]"
        >
          <Close size={14} />
        </button>
        {message ? (
          <p aria-live="polite" className="basis-full px-1 text-[0.75rem] text-[var(--muted)]">
            {message}
          </p>
        ) : null}
      </div>

      <BulkExportDialog open={exporting} onClose={() => setExporting(false)} items={items} />

      <Modal
        open={confirmDelete}
        onClose={() => setConfirmDelete(false)}
        title={t("mtg.bulk.deleteTitle", { count: items.length })}
        footer={
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={() => setConfirmDelete(false)}>
              {t("common.cancel")}
            </Button>
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                setConfirmDelete(false);
                void run("delete");
              }}
              className="inline-flex h-10 items-center rounded-xl bg-[var(--color-danger-solid)] px-4 text-[0.875rem] font-bold text-white transition hover:opacity-90 disabled:opacity-60"
            >
              {t("mtg.common.deletePermanently")}
            </button>
          </div>
        }
      >
        {/* FR-MTG-004 / NFR-046, per meeting: the same promise as a single delete. */}
        <p className="text-[0.875rem] leading-6 text-[var(--ink-2)]">{t("mtg.bulk.deleteBody")}</p>
      </Modal>
    </>
  );
}

type BulkFormat = "docx" | "txt" | "srt" | "vtt";

/** Latin-only format names are shown as they are; the rest are translated. */
const BULK_FORMATS: { v: BulkFormat; label: TKey | null; text?: string }[] = [
  { v: "docx", label: null, text: "Word (DOCX)" },
  { v: "txt", label: "mtg.exportDialog.txt" },
  { v: "srt", label: "mtg.exportDialog.srt" },
  { v: "vtt", label: "mtg.exportDialog.vtt" },
];

type ExportRow = { id: string; title: string; status: "queued" | "ready" | "failed"; url?: string };

/**
 * Bulk export is N ordinary exports, three at a time so a large selection
 * stays inside the rate limit, each ending in its own download link. PDF is
 * not offered: it is laid out by the browser from each meeting's print view.
 */
export function BulkExportDialog({
  open,
  onClose,
  items,
}: {
  open: boolean;
  onClose: () => void;
  items: { id: string; title: string }[];
}) {
  const t = useT();
  const [format, setFormat] = useState<BulkFormat>("docx");
  const [rows, setRows] = useState<ExportRow[] | null>(null);
  const cancelled = useRef(false);

  useReseed(open, () => {
    setRows(null);
    cancelled.current = false;
  });
  useEffect(() => {
    if (!open) cancelled.current = true;
  }, [open]);

  async function run() {
    const queue = items.map((i) => ({ ...i, status: "queued" as const }));
    setRows(queue);
    const update = (id: string, patch: Partial<ExportRow>) =>
      setRows((rs) => rs?.map((r) => (r.id === id ? { ...r, ...patch } : r)) ?? rs);

    const one = async (item: { id: string }) => {
      try {
        const job = await api<{ export_id: string }>(`/sessions/${item.id}/export`, { method: "POST", json: { format } });
        for (let i = 0; i < 60 && !cancelled.current; i++) {
          await sleep(2000);
          const s = await api<{ status: string; url: string | null }>(`/exports/${job.export_id}`);
          if (s.status === "ready" && s.url) return update(item.id, { status: "ready", url: s.url });
          if (s.status === "failed") break;
        }
        update(item.id, { status: "failed" });
      } catch {
        update(item.id, { status: "failed" });
      }
    };

    let next = 0;
    const worker = async () => {
      while (next < items.length && !cancelled.current) await one(items[next++]);
    };
    await Promise.all([worker(), worker(), worker()]);
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={t("mtg.bulkExport.title", { count: items.length })}
      subtitle={t("mtg.bulkExport.subtitle")}
      width="lg"
    >
      {rows === null ? (
        <div className="space-y-4">
          <div role="radiogroup" aria-label={t("mtg.bulkExport.format")} className="flex flex-wrap gap-2">
            {BULK_FORMATS.map((f) => (
              <button
                key={f.v}
                type="button"
                role="radio"
                aria-checked={format === f.v}
                onClick={() => setFormat(f.v)}
                className={`rounded-xl border px-3 py-2 text-[0.8125rem] font-medium transition ${
                  format === f.v
                    ? "border-[var(--color-brand-400)] bg-[var(--tint-brand)] text-[var(--accent-brand-strong)]"
                    : "border-[var(--line-strong)] text-[var(--ink-2)]"
                }`}
              >
                {f.label ? t(f.label) : f.text}
              </button>
            ))}
          </div>
          <div className="flex justify-end">
            <Button icon={<Download size={15} />} onClick={() => void run()}>
              {t("mtg.bulkExport.start")}
            </Button>
          </div>
        </div>
      ) : (
        <ul className="max-h-80 space-y-1.5 overflow-y-auto scroll-thin">
          {rows.map((r) => (
            <li key={r.id} className="flex items-center gap-2 text-[0.8125rem]">
              <span className="min-w-0 flex-1 truncate text-[var(--ink-2)]">
                <bdi>{r.title}</bdi>
              </span>
              {r.status === "ready" && r.url ? (
                <a href={r.url} target="_blank" rel="noopener noreferrer" className="font-bold text-[var(--accent-brand-strong)] hover:underline">
                  {t("mtg.bulkExport.download")}
                </a>
              ) : r.status === "failed" ? (
                <span className="text-[var(--color-danger)]">{t("mtg.bulkExport.failed")}</span>
              ) : (
                <Spinner size={14} />
              )}
            </li>
          ))}
        </ul>
      )}
    </Modal>
  );
}

/* ---------------------------------------------------------------------------
 * Comments anchored to a moment — FR-MTG-005
 * ------------------------------------------------------------------------- */

interface CommentRow {
  id: string;
  at_ms: number;
  body: string;
  author_name: string;
  created_at: string;
  edited_at: string | null;
  mine: boolean;
  can_delete: boolean;
}

export function CommentsPanel({
  sessionId,
  cursorMs,
  onSeek,
  onCount,
}: {
  sessionId: string;
  /** The player's position: where a new comment is anchored by default. */
  cursorMs: number;
  onSeek: (ms: number) => void;
  onCount?: (n: number) => void;
}) {
  const t = useT();
  const [comments, setComments] = useState<CommentRow[] | null>(null);
  const [draft, setDraft] = useState("");
  // Pinned when the writer starts typing, so the anchor does not drift while
  // the recording keeps playing.
  const [at, setAt] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    api<{ data: CommentRow[] }>(`/sessions/${sessionId}/comments`)
      .then((r) => !cancelled && setComments(r.data))
      .catch(() => !cancelled && setComments([]));
    return () => {
      cancelled = true;
    };
  }, [sessionId]);

  useEffect(() => {
    if (comments) onCount?.(comments.length);
  }, [comments, onCount]);

  const anchor = at ?? cursorMs;

  async function submit() {
    const body = draft.trim();
    if (!body || busy) return;
    setBusy(true);
    setError(null);
    try {
      const c = await api<CommentRow>(`/sessions/${sessionId}/comments`, {
        method: "POST",
        json: { at_ms: Math.max(0, Math.round(anchor)), body },
      });
      setComments((cs) => [...(cs ?? []), c].sort((a, b) => a.at_ms - b.at_ms || a.created_at.localeCompare(b.created_at)));
      setDraft("");
      setAt(null);
    } catch {
      setError(t("mtg.comments.failed"));
    } finally {
      setBusy(false);
    }
  }

  async function remove(id: string) {
    const before = comments;
    setComments((cs) => cs?.filter((c) => c.id !== id) ?? cs);
    try {
      await api(`/comments/${id}`, { method: "DELETE" });
    } catch {
      setComments(before);
      setError(t("mtg.comments.deleteFailed"));
    }
  }

  return (
    <div className="space-y-3">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
        className="rounded-xl border border-[var(--line)] p-2.5"
      >
        <div className="mb-1.5 flex items-center gap-2 text-[0.75rem] text-[var(--muted)]">
          {t("mtg.comments.at")}
          <button
            type="button"
            onClick={() => onSeek(anchor)}
            className="font-bold text-[var(--accent-brand)] hover:underline"
            title={t("mtg.comments.seek")}
          >
            <bdi dir="ltr">{formatClock(anchor)}</bdi>
          </button>
          {at !== null ? (
            <button type="button" onClick={() => setAt(cursorMs)} className="hover:text-[var(--ink)]">
              {t("mtg.comments.updateAnchor")}
            </button>
          ) : null}
        </div>
        <textarea
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onFocus={() => at === null && setAt(cursorMs)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) void submit();
          }}
          maxLength={2000}
          placeholder={t("mtg.comments.placeholder")}
          aria-label={t("mtg.comments.label")}
          className="field min-h-[4rem] text-[0.875rem]"
        />
        <div className="mt-1.5 flex justify-end">
          <Button size="sm" type="submit" disabled={!draft.trim() || busy}>
            {busy ? t("mtg.common.saving") : t("mtg.comments.add")}
          </Button>
        </div>
      </form>

      {error ? (
        <p role="alert" className="text-[0.8125rem] text-[var(--color-danger)]">
          {error}
        </p>
      ) : null}

      {comments === null ? (
        <div className="flex justify-center py-4">
          <Spinner />
        </div>
      ) : comments.length === 0 ? (
        <p className="flex items-center gap-2 py-3 text-[0.8125rem] text-[var(--muted)]">
          <MessageSquare size={14} />
          {t("mtg.comments.empty")}
        </p>
      ) : (
        <ol className="space-y-2">
          {comments.map((c) => (
            <li key={c.id} className="rounded-xl bg-[var(--sunken)] px-3 py-2">
              <div className="flex items-center gap-2 text-[0.75rem]">
                <button
                  type="button"
                  onClick={() => onSeek(c.at_ms)}
                  className="font-bold text-[var(--accent-brand)] hover:underline"
                  title={t("mtg.comments.seek")}
                >
                  <bdi dir="ltr">{formatClock(c.at_ms)}</bdi>
                </button>
                <span className="font-bold text-[var(--ink-2)]">
                  <bdi>{c.author_name || t("mtg.comments.user")}</bdi>
                </span>
                <span className="text-[var(--faint)]">{formatDateTime(c.created_at, t.locale)}</span>
                {c.can_delete ? (
                  <button
                    type="button"
                    onClick={() => remove(c.id)}
                    aria-label={t("mtg.comments.deleteComment")}
                    className="ms-auto text-[var(--faint)] hover:text-[var(--color-danger)]"
                  >
                    <Trash2 size={12} />
                  </button>
                ) : null}
              </div>
              <p className="mt-1 whitespace-pre-wrap text-[0.8125rem] leading-6 text-[var(--ink)]" dir="auto">
                {c.body}
              </p>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}
