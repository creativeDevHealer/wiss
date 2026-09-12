"use client";

import { useParams, useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { AuthAlert, AuthShell } from "@/components/auth/AuthShell";
import { VerifyEmailBanner } from "@/components/auth/VerifyEmailBanner";
import { Button, ButtonLink } from "@/components/ui/Button";
import { Spinner } from "@/components/ui/Spinner";
import { api, ApiError, useStore } from "@/lib/store";
import { useT } from "@/lib/i18n/client";

/**
 * Where the invitation email lands: /invite/{membership_id}. FR-TEA-003.
 *
 * An invitation may be to someone with no account yet. Signed out, this says
 * how to collect it — sign in or register with the invited address, which binds
 * the invitation once the address is proven. Signed in, it shows the
 * invitation and accepts or declines it here.
 */
interface Invitation {
  id: string;
  role: "admin" | "member" | "viewer";
  workspace_name: string;
  invited_by_name: string | null;
  expires_at: string;
}

export default function InvitePage() {
  const t = useT();
  const router = useRouter();
  const { id } = useParams<{ id: string }>();
  const { ready, signedIn, refresh, user } = useStore();
  const [invite, setInvite] = useState<Invitation | null | undefined>(undefined);
  const [verified, setVerified] = useState(true);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ tone: "ok" | "error"; text: string } | null>(null);

  useEffect(() => {
    if (!ready || !signedIn) return;
    let cancelled = false;
    Promise.all([
      api<{ data: Invitation[] }>("/workspace/invitations"),
      api<{ user: { email_verified?: boolean } }>("/me"),
    ])
      .then(([list, me]) => {
        if (cancelled) return;
        setInvite(list.data.find((i) => i.id === id) ?? null);
        setVerified(me.user.email_verified !== false);
      })
      .catch(() => !cancelled && setInvite(null));
    return () => {
      cancelled = true;
    };
  }, [ready, signedIn, id]);

  async function answer(accept: boolean) {
    if (!invite) return;
    setBusy(true);
    setMessage(null);
    try {
      await api(`/workspace/invitations/${invite.id}/${accept ? "accept" : "decline"}`, { method: "POST", json: {} });
      if (accept) {
        await refresh();
        router.push("/dashboard");
      } else {
        setInvite(null);
        setMessage({ tone: "ok", text: t("auth.invite.declined") });
      }
    } catch (err) {
      setMessage({
        tone: "error",
        text: err instanceof ApiError && err.code === "not_found" ? t("auth.invite.gone") : t("auth.invite.failed"),
      });
    } finally {
      setBusy(false);
    }
  }

  const here = `/invite/${encodeURIComponent(id)}`;

  return (
    <AuthShell heading={t("auth.invite.heading")} sub={t.rich("auth.invite.sub", {})}>
      {!ready ? (
        <p role="status" className="flex items-center justify-center gap-2 text-[0.875rem] text-[var(--muted)]">
          <Spinner size={16} label="" />
          {t("common.loading")}
        </p>
      ) : !signedIn ? (
        <div className="space-y-4 text-center">
          <p className="text-[0.875rem] leading-6 text-[var(--ink-2)]">{t("auth.invite.signedOutBody")}</p>
          <div className="flex flex-col gap-2">
            <ButtonLink href={`/login?next=${encodeURIComponent(here)}`} size="lg" block>
              {t("auth.invite.signIn")}
            </ButtonLink>
            <ButtonLink href={`/register?next=${encodeURIComponent(here)}`} size="lg" block variant="secondary">
              {t("auth.invite.register")}
            </ButtonLink>
          </div>
        </div>
      ) : invite === undefined ? (
        <p role="status" className="flex items-center justify-center gap-2 text-[0.875rem] text-[var(--muted)]">
          <Spinner size={16} label="" />
          {t("auth.invite.loading")}
        </p>
      ) : (
        <div className="space-y-4" aria-live="polite">
          {message ? <AuthAlert tone={message.tone === "ok" ? "ok" : "error"}>{message.text}</AuthAlert> : null}
          {invite ? (
            <>
              <div className="text-center">
                <p className="text-[1rem] font-bold text-[var(--ink)]">
                  {t.rich("auth.invite.invitedTo", {
                    workspace: <bdi>{invite.workspace_name}</bdi>,
                    role: t(`team.roles.${invite.role}`),
                  })}
                </p>
                <p className="mt-1 text-[0.8125rem] text-[var(--muted)]">
                  {invite.invited_by_name ? (
                    <>
                      {t.rich("auth.invite.from", { name: <bdi>{invite.invited_by_name}</bdi> })} ·{" "}
                    </>
                  ) : null}
                  {t("auth.invite.expires", { date: new Date(invite.expires_at).toLocaleDateString(t.intl) })}
                </p>
              </div>
              <div className="flex gap-2">
                <Button size="lg" block variant="secondary" disabled={busy} onClick={() => void answer(false)}>
                  {t("auth.invite.decline")}
                </Button>
                <Button size="lg" block disabled={busy} onClick={() => void answer(true)}>
                  {busy ? t("auth.invite.joining") : t("auth.invite.accept")}
                </Button>
              </div>
            </>
          ) : (
            <>
              {!verified ? (
                <>
                  <p className="text-center text-[0.875rem] leading-6 text-[var(--ink-2)]">{t("auth.invite.unverified")}</p>
                  <VerifyEmailBanner email={user.email} />
                </>
              ) : !message ? (
                <p className="text-center text-[0.875rem] leading-6 text-[var(--ink-2)]">{t("auth.invite.none")}</p>
              ) : null}
              <ButtonLink href="/dashboard" size="lg" block variant="secondary">
                {t("auth.invite.toDashboard")}
              </ButtonLink>
            </>
          )}
        </div>
      )}
    </AuthShell>
  );
}
