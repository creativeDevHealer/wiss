"use client";

import { useEffect, useState } from "react";
import { UserPlus } from "@/components/icons";
import { Button } from "@/components/ui/Button";
import { ApiError, api, useStore } from "@/lib/store";
import { useT } from "@/lib/i18n/client";

/**
 * Workspace invitations addressed to me. FR-TEA-003.
 *
 * Accepting joins the workspace and switches into it; the store then reloads,
 * because every screen's data is scoped to the workspace being acted in.
 */

interface Invitation {
  id: string;
  role: "admin" | "member" | "viewer";
  workspace_name: string;
  invited_by_name: string | null;
  expires_at: string;
}

export function InvitationsBanner() {
  const t = useT();
  const { refresh } = useStore();
  const [invites, setInvites] = useState<Invitation[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    api<{ data: Invitation[] }>("/workspace/invitations")
      .then((r) => !cancelled && setInvites(r.data))
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  async function answer(inv: Invitation, accept: boolean) {
    setBusy(inv.id);
    setError(null);
    try {
      await api(`/workspace/invitations/${inv.id}/${accept ? "accept" : "decline"}`, { method: "POST", json: {} });
      setInvites((xs) => xs.filter((x) => x.id !== inv.id));
      if (accept) await refresh();
    } catch (err) {
      setError(err instanceof ApiError && err.code === "not_found" ? t("auth.invite.gone") : t("auth.invite.failed"));
    } finally {
      setBusy(null);
    }
  }

  if (invites.length === 0) return null;

  return (
    <div className="px-5 pt-5">
      <div className="surface divide-y divide-[var(--line)]">
        {invites.map((inv) => (
          <div key={inv.id} className="flex flex-wrap items-center gap-3 px-5 py-3.5">
            <span className="grid size-9 shrink-0 place-items-center rounded-xl bg-[var(--tint-brand)] text-[var(--accent-brand)]">
              <UserPlus size={17} />
            </span>
            <div className="min-w-0 flex-1">
              <p className="text-[0.875rem] font-bold text-[var(--ink)]">
                {t.rich("auth.invite.invitedTo", {
                  workspace: <bdi>{inv.workspace_name}</bdi>,
                  role: t(`team.roles.${inv.role}`),
                })}
              </p>
              <p className="text-[0.75rem] text-[var(--muted)]">
                {inv.invited_by_name ? (
                  <>
                    {t.rich("auth.invite.from", { name: <bdi>{inv.invited_by_name}</bdi> })} ·{" "}
                  </>
                ) : null}
                {t("auth.invite.expires", { date: new Date(inv.expires_at).toLocaleDateString(t.intl) })}
              </p>
            </div>
            <div className="flex gap-2">
              <Button size="sm" variant="ghost" disabled={busy !== null} onClick={() => void answer(inv, false)}>
                {t("auth.invite.decline")}
              </Button>
              <Button size="sm" disabled={busy !== null} onClick={() => void answer(inv, true)}>
                {busy === inv.id ? t("auth.invite.joining") : t("auth.invite.accept")}
              </Button>
            </div>
          </div>
        ))}
        {error ? (
          <p role="alert" className="px-5 py-2.5 text-[0.8125rem] text-[var(--color-danger)]">
            {error}
          </p>
        ) : null}
      </div>
    </div>
  );
}
