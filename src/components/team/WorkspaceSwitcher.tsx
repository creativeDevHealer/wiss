"use client";

import { useEffect, useState } from "react";
import { api, useStore } from "@/lib/store";
import { useT } from "@/lib/i18n/client";

/**
 * Which workspace I am acting in. FR-TEA-001.
 *
 * Shown only to someone who belongs to more than one — for everyone else it
 * is noise. Switching reloads the store: sessions, quota, calendar and the
 * rest are all scoped to the active workspace.
 */

interface Workspace {
  id: string;
  name: string;
  role: "admin" | "member" | "viewer";
  is_owner: boolean;
  active: boolean;
}

export function WorkspaceSwitcher() {
  const t = useT();
  const { refresh, ready } = useStore();
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [switching, setSwitching] = useState(false);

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

  if (workspaces.length < 2) return null;
  const active = workspaces.find((w) => w.active) ?? workspaces[0];

  async function choose(id: string) {
    if (id === active.id) return;
    setSwitching(true);
    try {
      await api(`/workspaces/${id}/activate`, { method: "POST", json: {} });
      setWorkspaces((ws) => ws.map((w) => ({ ...w, active: w.id === id })));
      await refresh();
    } finally {
      setSwitching(false);
    }
  }

  return (
    <div className="px-3 pb-3">
      <label className="block">
        <span className="sr-only">{t("team.switcher.label")}</span>
        <select
          value={active.id}
          disabled={switching}
          onChange={(e) => void choose(e.target.value)}
          className="field h-9 w-full text-[0.8125rem]"
        >
          {workspaces.map((w) => (
            <option key={w.id} value={w.id}>
              {w.is_owner ? t("team.switcher.mine", { name: w.name }) : w.name}
            </option>
          ))}
        </select>
      </label>
    </div>
  );
}
