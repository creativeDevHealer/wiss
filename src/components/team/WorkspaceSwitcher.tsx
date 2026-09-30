"use client";

import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { Check, ChevronDown } from "@/components/icons";
import { SPEAKER_COLOURS } from "@/components/meetings/detail";
import { Spinner } from "@/components/ui/Spinner";
import { api, useStore } from "@/lib/store";
import { useT } from "@/lib/i18n/client";
import { planName } from "@/lib/plans";

/**
 * Which workspace I am acting in. FR-TEA-001.
 *
 * Shown only to someone who belongs to more than one — for everyone else it
 * is noise. Switching reloads the store: sessions, quota, calendar and the
 * rest are all scoped to the active workspace.
 *
 * Each workspace is shown as what tells them apart at a glance: its initials
 * on a colour of its own, its name, and my place in it (mine, or my role) with
 * its plan. A list, not a native select, so all of that fits in every row.
 */

interface Workspace {
  id: string;
  name: string;
  plan_code: string | null;
  role: "admin" | "member" | "viewer";
  is_owner: boolean;
  active: boolean;
}

/** One colour per workspace, stable across sessions: a hash of its id. */
function colourOf(id: string): string {
  let h = 0;
  for (const c of id) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return SPEAKER_COLOURS[h % SPEAKER_COLOURS.length];
}

/** "Aiden Lee's workspace" → "AL"; one word → its first letter. */
function initialsOf(name: string): string {
  const words = name.replace(/['’]s\b/gi, "").split(/\s+/).filter((w) => /\p{L}/u.test(w));
  return (words.slice(0, 2).map((w) => [...w][0]).join("") || "W").toUpperCase();
}

function Badge({ workspace }: { workspace: Workspace }) {
  const colour = colourOf(workspace.id);
  return (
    <span
      aria-hidden
      className="grid size-8 shrink-0 place-items-center rounded-lg text-[0.75rem] font-bold"
      style={{ color: colour, background: `color-mix(in srgb, ${colour} 14%, var(--surface))` }}
    >
      {initialsOf(workspace.name)}
    </span>
  );
}

export function WorkspaceSwitcher() {
  const t = useT();
  const { refresh, ready } = useStore();
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [switching, setSwitching] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!ready) return;
    let cancelled = false;
    api<{ data: Workspace[] }>("/workspaces")
      .then((r) => !cancelled && setWorkspaces(r.data))
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [ready]);

  // Opened: focus the current workspace; a click anywhere else closes.
  useEffect(() => {
    if (!open) return;
    const options = list.current?.querySelectorAll<HTMLButtonElement>("[role=option]");
    const current = [...(options ?? [])].find((o) => o.getAttribute("aria-selected") === "true");
    (current ?? options?.[0])?.focus();
    const away = (e: MouseEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", away);
    return () => document.removeEventListener("mousedown", away);
  }, [open]);

  if (workspaces.length < 2) return null;
  const active = workspaces.find((w) => w.active) ?? workspaces[0];
  // A name keeps its own direction, so an English name in the Hebrew interface
  // is cut at its end ("Aiden Lee's worksp…"), not its start; the row's side
  // stays the interface's.
  const nameAlign = t.dir === "rtl" ? "text-right" : "text-left";

  const detail = (w: Workspace) => {
    const place = w.is_owner ? t("team.switcher.yours") : t(`team.roles.${w.role}`);
    const plan = planName(w.plan_code, null, t.locale);
    return plan ? `${place} · ${plan}` : place;
  };

  async function choose(id: string) {
    setOpen(false);
    trigger.current?.focus();
    if (id === active.id) return;
    setSwitching(id);
    try {
      await api(`/workspaces/${id}/activate`, { method: "POST", json: {} });
      setWorkspaces((ws) => ws.map((w) => ({ ...w, active: w.id === id })));
      await refresh();
    } finally {
      setSwitching(null);
    }
  }

  function onListKey(e: KeyboardEvent<HTMLDivElement>) {
    const options = [...(list.current?.querySelectorAll<HTMLButtonElement>("[role=option]") ?? [])];
    const at = options.indexOf(document.activeElement as HTMLButtonElement);
    const move = (to: number) => {
      e.preventDefault();
      options[(to + options.length) % options.length]?.focus();
    };
    if (e.key === "ArrowDown") move(at + 1);
    else if (e.key === "ArrowUp") move(at - 1);
    else if (e.key === "Home") move(0);
    else if (e.key === "End") move(options.length - 1);
    else if (e.key === "Escape") {
      e.preventDefault();
      setOpen(false);
      trigger.current?.focus();
    } else if (e.key === "Tab") setOpen(false);
  }

  return (
    <div ref={root} className="relative px-3 pb-3">
      <button
        ref={trigger}
        type="button"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={`${t("team.switcher.label")}: ${active.name}`}
        disabled={!!switching}
        onClick={() => setOpen((o) => !o)}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown" && !open) {
            e.preventDefault();
            setOpen(true);
          }
        }}
        className={`flex w-full items-center gap-2.5 rounded-xl border bg-[var(--surface)] px-2.5 py-2 text-start shadow-[var(--shadow-card)] transition focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--color-brand-500)] ${
          open ? "border-[var(--color-brand-300)]" : "border-[var(--line)] hover:border-[var(--color-brand-300)]"
        }`}
      >
        <Badge workspace={active} />
        <span className="min-w-0 flex-1">
          <span dir="auto" className={`block truncate text-[0.8125rem] font-bold leading-5 text-[var(--ink)] ${nameAlign}`}>
            {active.name}
          </span>
          <span className="block truncate text-[0.6875rem] leading-4 text-[var(--muted)]">{detail(active)}</span>
        </span>
        {switching ? (
          <Spinner size={12} />
        ) : (
          <ChevronDown size={14} className={`shrink-0 text-[var(--muted)] transition-transform ${open ? "rotate-180" : ""}`} />
        )}
      </button>

      {open ? (
        <div
          ref={list}
          role="listbox"
          aria-label={t("team.switcher.label")}
          onKeyDown={onListKey}
          className="absolute inset-x-3 top-full z-40 mt-1 max-h-[18rem] overflow-y-auto rounded-xl border border-[var(--line)] bg-[var(--surface)] p-1 shadow-[var(--shadow-pop)] scroll-thin"
        >
          <p className="px-2 pb-1 pt-1.5 text-[0.6875rem] font-medium text-[var(--muted)]">{t("team.switcher.heading")}</p>
          {workspaces.map((w) => (
            <button
              key={w.id}
              type="button"
              role="option"
              aria-selected={w.active}
              onClick={() => void choose(w.id)}
              className={`flex w-full items-center gap-2.5 rounded-lg px-2 py-2 text-start outline-none transition focus-visible:bg-[var(--sunken)] ${
                w.active ? "bg-[var(--tint-brand)]" : "hover:bg-[var(--sunken)]"
              }`}
            >
              <Badge workspace={w} />
              <span className="min-w-0 flex-1">
                <span dir="auto" className={`block truncate text-[0.8125rem] font-medium leading-5 text-[var(--ink)] ${nameAlign}`}>
                  {w.name}
                </span>
                <span className="block truncate text-[0.6875rem] leading-4 text-[var(--muted)]">{detail(w)}</span>
              </span>
              {w.active ? <Check size={16} className="shrink-0 text-[var(--accent-brand)]" /> : null}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}
