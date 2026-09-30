"use client";

import Link from "next/link";
import { useEffect, useId, useState } from "react";
import { CircleCheck, UserPlus } from "@/components/icons";
import { Button } from "@/components/ui/Button";
import { Modal } from "@/components/ui/Modal";
import { Field, Input } from "@/components/ui/primitives";
import { Spinner } from "@/components/ui/Spinner";
import { useT } from "@/lib/i18n/client";
import { api, ApiError } from "@/lib/store";

/**
 * Invite a teammate without leaving the page. FR-TEA-003
 *
 * Opened from the rail's "Invite teammates" card on a plan with seats to share.
 * The same invitation as Settings → Team (POST /workspace/members): an email
 * and a role; the seat count is read first, so a full workspace or a member who
 * is not an admin is told before typing, not after sending.
 */

type Role = "admin" | "member" | "viewer";
const ROLES: Role[] = ["member", "admin", "viewer"];
const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

interface Members {
  me_role: Role;
  seat_limit: number;
  seats_used: number;
  invite_ttl_days: number;
}

export function InviteTeammatesModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const t = useT();
  const id = useId();
  const [team, setTeam] = useState<Members | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<Role>("member");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ tone: "ok" | "error"; text: string } | null>(null);

  // Every opening starts fresh, with the seat count as it is now.
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setEmail("");
    setRole("member");
    setMessage(null);
    setLoadFailed(false);
    setTeam(null);
    api<Members>("/workspace/members")
      .then((r) => !cancelled && setTeam(r))
      .catch(() => !cancelled && setLoadFailed(true));
    return () => {
      cancelled = true;
    };
  }, [open]);

  const isAdmin = team?.me_role === "admin";
  const full = !!team && team.seats_used >= team.seat_limit;
  const ready = !!team && isAdmin && !full;

  async function send() {
    const address = email.trim();
    if (!EMAIL.test(address)) {
      setMessage({ tone: "error", text: t("team.invite.invalid") });
      return;
    }
    setBusy(true);
    setMessage(null);
    try {
      await api("/workspace/members", { method: "POST", json: { email: address, role } });
      setMessage({ tone: "ok", text: t("team.invite.sent", { email: address }) });
      setEmail("");
      setTeam((current) => (current ? { ...current, seats_used: current.seats_used + 1 } : current));
    } catch (err) {
      const code = err instanceof ApiError ? (err.meta as { code?: string }).code : undefined;
      setMessage({
        tone: "error",
        text:
          code === "seat_limit_reached"
            ? t("team.invite.seatsFull")
            : code === "already_member"
              ? t("team.invite.alreadyMember")
              : err instanceof ApiError && err.meta.field === "email"
                ? t("team.invite.invalid")
                : err instanceof ApiError && err.status === 403
                  ? t("team.invite.adminsOnly")
                  : t("team.invite.failed"),
      });
    } finally {
      setBusy(false);
    }
  }

  const manage = (
    <Link href="/settings?tab=team" onClick={onClose} className="font-medium text-[var(--accent-brand)] hover:underline">
      {t("team.invite.manage")}
    </Link>
  );

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={t("team.invite.title")}
      subtitle={team ? t("team.invite.subtitle", { days: team.invite_ttl_days }) : undefined}
      icon={<UserPlus size={18} />}
      footer={
        ready ? (
          <>
            <Button size="lg" className="flex-1" onClick={() => void send()} disabled={busy || !email.trim()}>
              {busy ? t("team.invite.sending") : t("team.invite.send")}
            </Button>
            <Button size="lg" variant="secondary" onClick={onClose}>
              {t("common.close")}
            </Button>
          </>
        ) : (
          <Button size="lg" variant="secondary" className="flex-1" onClick={onClose}>
            {t("common.close")}
          </Button>
        )
      }
    >
      {!team && !loadFailed ? (
        <p role="status" className="flex items-center gap-2 py-6 text-[0.8125rem] text-[var(--muted)]">
          <Spinner size={14} /> {t("team.invite.loading")}
        </p>
      ) : loadFailed ? (
        <p role="alert" className="py-4 text-[0.8125rem] text-[var(--color-danger)]">
          {t("team.invite.failed")}
        </p>
      ) : !isAdmin ? (
        <p className="py-2 text-[0.875rem] leading-6 text-[var(--ink-2)]">{t("team.invite.adminsOnly")}</p>
      ) : (
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (ready) void send();
          }}
        >
          <p className="text-[0.75rem] text-[var(--muted)]">
            {t("team.members.seats", { used: team!.seats_used, limit: team!.seat_limit })}
          </p>

          {full ? (
            <p role="alert" className="rounded-xl bg-[var(--color-warn-soft)] px-3 py-2.5 text-[0.8125rem] leading-5 text-[var(--ink)]">
              {t("team.invite.seatsFull")} {manage}
            </p>
          ) : (
            <>
              <Field label={t("team.invite.emailLabel")} id={`${id}-email`}>
                <Input
                  id={`${id}-email`}
                  type="email"
                  dir="ltr"
                  autoComplete="off"
                  autoFocus
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="name@company.com"
                />
              </Field>

              <fieldset>
                <legend className="mb-1.5 block text-[0.8125rem] font-medium text-[var(--ink-2)]">{t("team.invite.roleLabel")}</legend>
                <div className="grid gap-2 sm:grid-cols-3">
                  {ROLES.map((r) => (
                    <label
                      key={r}
                      className={`flex cursor-pointer flex-col gap-0.5 rounded-xl border px-3 py-2.5 transition ${
                        role === r
                          ? "border-[var(--accent-brand)] bg-[var(--tint-brand)]"
                          : "border-[var(--line)] hover:border-[var(--color-brand-300)]"
                      }`}
                    >
                      <span className="flex items-center gap-2 text-[0.8125rem] font-bold text-[var(--ink)]">
                        <input
                          type="radio"
                          name={`${id}-role`}
                          value={r}
                          checked={role === r}
                          onChange={() => setRole(r)}
                          className="accent-[var(--color-brand-600)]"
                        />
                        {t(`team.roles.${r}`)}
                      </span>
                      <span className="text-[0.6875rem] leading-4 text-[var(--muted)]">{t(`team.roleHints.${r}`)}</span>
                    </label>
                  ))}
                </div>
              </fieldset>
            </>
          )}

          {message ? (
            <p
              role={message.tone === "error" ? "alert" : "status"}
              className={`flex items-start gap-1.5 text-[0.8125rem] ${message.tone === "error" ? "text-[var(--color-danger)]" : "text-[var(--color-ok)]"}`}
            >
              {message.tone === "ok" ? <CircleCheck size={15} className="mt-0.5 shrink-0" /> : null}
              {message.text}
            </p>
          ) : null}

          <p className="text-[0.75rem] text-[var(--muted)]">{manage}</p>
        </form>
      )}
    </Modal>
  );
}
