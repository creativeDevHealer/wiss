"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { Globe, LogOut, Shield, UserPlus, Users, UsersRound } from "@/components/icons";
import { Avatar } from "@/components/shell/NavSidebar";
import { SettingsSkeleton } from "@/components/skeletons";
import { Modal } from "@/components/ui/Modal";
import { Button, ButtonLink } from "@/components/ui/Button";
import { Input, Pill } from "@/components/ui/primitives";
import { SaveStatus, useSaveState } from "@/components/ui/SaveStatus";
import { IconTile, PillButton, SettingsCard, SettingsSectionLabel } from "@/components/settings/ui";
import { api, ApiError, useStore } from "@/lib/store";
import { formatAgorot, hasFeature, usePlans, type LivePlan } from "@/lib/usePlans";
import { useT } from "@/lib/i18n/client";
import type { TKey } from "@/lib/i18n/translate";

/**
 * Members, invitations, seats, domain auto-join and the audit trail.
 * FR-TEA-002/003/004/007/008/009, FR-SET-002/004.
 *
 * One number for seats (FR-TEA-009): the limit is the workspace row the invite
 * endpoint enforces; what the plan includes and what an extra seat costs come
 * from app.plans through usePlans (C6). Expired and declined invitations hold
 * no seat. Extra seats are bought through POST /billing/seats (C7).
 *
 * The single-seat workspace is drawn as the reference (36): the section label,
 * then the upgrade card naming the first plan with team seats — its name and
 * seat count read from usePlans, never written here. The other cards follow it.
 */

type Role = "admin" | "member" | "viewer";

interface MemberRow {
  id: string;
  role: Role;
  invited_email: string | null;
  invited_at: string;
  accepted_at: string | null;
  expires_at: string | null;
  expired: boolean;
  user_id: string | null;
  email: string | null;
  display_name: string | null;
  avatar_url: string | null;
  is_owner: boolean;
  is_me: boolean;
  status: "active" | "pending" | "expired";
}

interface MembersPayload {
  data: MemberRow[];
  workspace_id: string;
  me_is_owner: boolean;
  workspace_name: string;
  seat_limit: number;
  seats_used: number;
  plan_code: string;
  domain_autojoin: string | null;
  me_role: Role;
  claimable_domain: string | null;
  invite_ttl_days: number;
}

interface AuditRow {
  id: string;
  action: string;
  created_at: string;
}

const AUDIT_KEYS = new Set([
  "member.invited",
  "member.role_changed",
  "member.revoked",
  "member.joined",
  "member.declined",
  "session.shared",
  "session.unshared",
  "session.deleted",
  "session.exported",
  "summary.edited",
  "transcript.edited",
  "integration.connected",
  "integration.disconnected",
  "settings.changed",
  "data.exported",
  "auth.password_changed",
  "auth.mfa_enabled",
  "auth.mfa_disabled",
  "auth.mfa_recovery_used",
  "auth.session_revoked",
  "account.deleted",
]);

const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

/** The cheapest plan (by the table's own order) that satisfies `test`. */
function firstPlan(plans: LivePlan[] | null, test: (p: LivePlan) => boolean): LivePlan | null {
  return plans?.find(test) ?? null;
}

export function TeamTab() {
  const t = useT();
  const router = useRouter();
  const { refresh } = useStore();
  const { plans, byCode, error: plansError } = usePlans();

  const [data, setData] = useState<MembersPayload | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [message, setMessage] = useState<{ tone: "ok" | "error"; text: string } | null>(null);

  const [email, setEmail] = useState("");
  const [role, setRole] = useState<Role>("member");
  const [inviting, setInviting] = useState(false);

  const [removing, setRemoving] = useState<MemberRow | null>(null);
  const [disposition, setDisposition] = useState<"transfer" | "delete" | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const [audit, setAudit] = useState<AuditRow[] | null>(null);
  const [auditError, setAuditError] = useState(false);

  const load = useCallback(async () => {
    setLoadError(false);
    try {
      setData(await api<MembersPayload>("/workspace/members"));
    } catch {
      setLoadError(true);
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  if (loadError) {
    return (
      <div role="alert" className="surface flex flex-col items-center gap-3 rounded-2xl px-6 py-10 text-center">
        <p className="text-[0.875rem] text-[var(--color-danger)]">{t("team.members.loadFailed")}</p>
        <Button size="sm" onClick={() => void load()}>
          {t("common.retry")}
        </Button>
      </div>
    );
  }
  if (!data) return <SettingsSkeleton />;

  const isAdmin = data.me_role === "admin";
  const plan = byCode(data.plan_code);
  const full = data.seats_used >= data.seat_limit;
  // FR-TEA-009 / FR-SET-002: a single seat with none for sale is the upgrade state.
  const locked = isAdmin && data.seat_limit <= 1 && !(plan && plan.extra_seat_cents !== null);
  // The only member of a single-seat workspace is you; the list says nothing more then.
  const showMembers = !locked || data.data.some((m) => !m.is_me);

  async function invite(e: React.FormEvent) {
    e.preventDefault();
    const address = email.trim();
    if (!EMAIL.test(address)) {
      setMessage({ tone: "error", text: t("team.invite.invalid") });
      return;
    }
    setInviting(true);
    setMessage(null);
    try {
      await api("/workspace/members", { method: "POST", json: { email: address, role } });
      setMessage({ tone: "ok", text: t("team.invite.sent", { email: address }) });
      setEmail("");
      await load();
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
                : t("team.invite.failed"),
      });
    } finally {
      setInviting(false);
    }
  }

  async function changeRole(m: MemberRow, next: Role) {
    setMessage(null);
    setBusy(m.id);
    try {
      await api(`/workspace/members/${m.id}`, { method: "PATCH", json: { role: next } });
      await load();
    } catch (err) {
      const code = err instanceof ApiError ? (err.meta as { code?: string }).code : undefined;
      setMessage({ tone: "error", text: code === "last_admin" ? t("team.members.lastAdmin") : t("team.members.roleFailed") });
    } finally {
      setBusy(null);
    }
  }

  async function resend(m: MemberRow) {
    setMessage(null);
    setBusy(m.id);
    try {
      await api(`/workspace/members/${m.id}/resend`, { method: "POST", json: {} });
      setMessage({ tone: "ok", text: t("team.members.resent") });
      await load();
    } catch (err) {
      const code = err instanceof ApiError ? (err.meta as { code?: string }).code : undefined;
      setMessage({ tone: "error", text: code === "seat_limit_reached" ? t("team.invite.seatsFull") : t("team.invite.failed") });
    } finally {
      setBusy(null);
    }
  }

  async function remove() {
    if (!removing) return;
    const pending = !removing.accepted_at;
    if (!pending && !disposition) return;
    setBusy("remove");
    try {
      await api(`/workspace/members/${removing.id}`, {
        method: "DELETE",
        json: pending ? {} : { sessions: disposition },
      });
      setRemoving(null);
      setDisposition(null);
      await load();
    } catch {
      setMessage({ tone: "error", text: t("team.remove.failed") });
      setRemoving(null);
    } finally {
      setBusy(null);
    }
  }

  async function loadAudit() {
    setAuditError(false);
    try {
      setAudit((await api<{ data: AuditRow[] }>("/workspace/audit")).data);
    } catch {
      setAuditError(true);
    }
  }

  const soloPlan = firstPlan(plans, (p) => p.seats_included > 1);

  return (
    <>
      <SettingsSectionLabel icon={<UsersRound size={16} variant="Bold" />}>{t("team.section")}</SettingsSectionLabel>

      {locked ? <TeamUpsell plan={soloPlan} plansError={!!plansError} /> : null}

      {showMembers ? (
        <SettingsCard
          icon={<Users size={18} variant="Bold" />}
          title={t("team.members.title")}
          subtitle={t("team.members.seats", { used: data.seats_used, limit: data.seat_limit })}
        >
          <ul className="divide-y divide-[var(--line)]">
            {data.data.map((m) => {
              const pending = m.status !== "active";
              const label = m.display_name ?? m.invited_email ?? m.email ?? "?";
              return (
                <li key={m.id} className="flex flex-wrap items-center gap-3 py-3">
                  <Avatar name={label} url={m.avatar_url} size={30} />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5 truncate text-[0.875rem] font-bold text-[var(--ink)]">
                      <bdi>{label}</bdi>
                      {m.is_me ? <span className="font-normal text-[var(--muted)]">{t("team.members.you")}</span> : null}
                      {m.is_owner ? <Pill tone="neutral">{t("team.members.owner")}</Pill> : null}
                    </div>
                    <div className="truncate text-[0.75rem] text-[var(--muted)]">
                      {m.status === "pending" && m.expires_at ? (
                        t("team.members.pending", { date: new Date(m.expires_at).toLocaleDateString(t.intl) })
                      ) : m.status === "expired" ? (
                        <span className="text-[var(--color-warn)]">{t("team.members.expired")}</span>
                      ) : (
                        <bdi>{m.email}</bdi>
                      )}
                    </div>
                  </div>
                  {isAdmin && !m.is_me && !m.is_owner ? (
                    <>
                      <label className="sr-only" htmlFor={`role-${m.id}`}>
                        {t("team.members.roleLabel")}
                      </label>
                      <select
                        id={`role-${m.id}`}
                        value={m.role}
                        disabled={busy !== null}
                        onChange={(e) => void changeRole(m, e.target.value as Role)}
                        className="field h-8 w-32 py-0 text-[0.75rem]"
                      >
                        {(["admin", "member", "viewer"] as const).map((r) => (
                          <option key={r} value={r}>
                            {t(`team.roles.${r}`)}
                          </option>
                        ))}
                      </select>
                      {pending ? (
                        <Button size="sm" variant="ghost" disabled={busy !== null} onClick={() => void resend(m)}>
                          {busy === m.id ? t("team.members.resending") : t("team.members.resend")}
                        </Button>
                      ) : null}
                      <Button size="sm" variant="ghost" disabled={busy !== null} onClick={() => setRemoving(m)}>
                        {pending ? t("team.members.cancelInvite") : t("team.members.remove")}
                      </Button>
                    </>
                  ) : (
                    <Pill tone="neutral">{t(`team.roles.${m.role}`)}</Pill>
                  )}
                </li>
              );
            })}
          </ul>
        </SettingsCard>
      ) : null}

      <p
        role={message?.tone === "error" ? "alert" : "status"}
        aria-live="polite"
        className={`px-1 text-[0.8125rem] empty:hidden ${message?.tone === "error" ? "text-[var(--color-danger)]" : "text-[var(--color-ok)]"}`}
      >
        {message?.text ?? ""}
      </p>

      {isAdmin && data.seat_limit > 1 ? (
        <SettingsCard
          icon={<UserPlus size={18} variant="Bold" />}
          title={t("team.invite.title")}
          subtitle={t("team.invite.subtitle", { days: data.invite_ttl_days })}
        >
          <form onSubmit={invite} className="flex flex-wrap items-center gap-2 pt-4">
            <Input
              type="email"
              dir="ltr"
              aria-label={t("team.invite.emailLabel")}
              placeholder="name@company.com"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              className="min-w-[12rem] flex-1 py-2"
            />
            <label className="sr-only" htmlFor="invite-role">
              {t("team.invite.roleLabel")}
            </label>
            <select
              id="invite-role"
              value={role}
              onChange={(e) => setRole(e.target.value as Role)}
              className="field h-10 w-36 py-0 text-[0.8125rem]"
            >
              {(["member", "viewer", "admin"] as const).map((r) => (
                <option key={r} value={r}>
                  {t(`team.roles.${r}`)}
                </option>
              ))}
            </select>
            <Button type="submit" disabled={inviting || full || !EMAIL.test(email.trim())}>
              {inviting ? t("team.invite.sending") : t("team.invite.send")}
            </Button>
            {full ? <p className="w-full text-[0.8125rem] text-[var(--color-warn)]">{t("team.invite.seatsFull")}</p> : null}
          </form>
        </SettingsCard>
      ) : null}

      {isAdmin && !locked ? (
        <SeatsCard data={data} plan={plan} plans={plans} plansError={!!plansError} onChanged={load} />
      ) : null}

      {isAdmin ? <AutojoinCard data={data} plan={plan} plans={plans} onChanged={load} /> : null}

      {!data.me_is_owner ? (
        <LeaveCard
          workspaceId={data.workspace_id}
          workspaceName={data.workspace_name}
          onLeft={async () => {
            await refresh();
            router.push("/dashboard");
          }}
        />
      ) : null}

      {isAdmin ? (
        <SettingsCard
          icon={<Shield size={18} variant="Bold" />}
          title={t("team.audit.title")}
          subtitle={t("team.audit.subtitle")}
          action={audit ? null : <PillButton onClick={() => void loadAudit()}>{t("team.audit.show")}</PillButton>}
        >
          {auditError ? (
            <p role="alert" className="pt-3 text-[0.8125rem] text-[var(--color-danger)]">
              {t("team.audit.failed")}
            </p>
          ) : audit ? (
            <ul className="max-h-80 divide-y divide-[var(--line)] overflow-y-auto scroll-thin">
              {audit.length === 0 ? (
                <li className="py-4 text-[0.8125rem] text-[var(--muted)]">{t("team.audit.empty")}</li>
              ) : (
                audit.map((a) => (
                  <li key={a.id} className="flex items-center gap-3 py-2.5 text-[0.8125rem]">
                    <span className="min-w-0 flex-1 truncate text-[var(--ink-2)]">
                      {AUDIT_KEYS.has(a.action) ? t(`team.audit.labels.${a.action}` as TKey) : <bdi>{a.action}</bdi>}
                    </span>
                    <time dateTime={a.created_at} className="shrink-0 text-[0.75rem] text-[var(--muted)]">
                      {new Date(a.created_at).toLocaleString(t.intl, { timeZone: "Asia/Jerusalem" })}
                    </time>
                  </li>
                ))
              )}
            </ul>
          ) : null}
        </SettingsCard>
      ) : null}

      <Modal
        open={removing !== null}
        onClose={() => {
          setRemoving(null);
          setDisposition(null);
        }}
        title={removing && !removing.accepted_at ? t("team.remove.cancelTitle") : t("team.remove.title")}
        subtitle={removing?.display_name ?? removing?.invited_email ?? undefined}
        footer={
          <div className="flex w-full justify-end gap-2">
            <Button
              variant="ghost"
              onClick={() => {
                setRemoving(null);
                setDisposition(null);
              }}
            >
              {t("common.cancel")}
            </Button>
            <Button
              variant="danger"
              disabled={busy === "remove" || (!!removing?.accepted_at && !disposition)}
              onClick={() => void remove()}
            >
              {busy === "remove" ? t("team.remove.removing") : t("team.remove.confirm")}
            </Button>
          </div>
        }
      >
        {removing && !removing.accepted_at ? (
          <p className="text-[0.875rem] text-[var(--ink-2)]">{t("team.remove.cancelBody")}</p>
        ) : (
          <div className="space-y-3" role="radiogroup" aria-label={t("team.remove.body")}>
            {/* FR-TEA-007: access ends at once; their meetings need a decision. */}
            <p className="text-[0.875rem] leading-6 text-[var(--ink-2)]">{t("team.remove.body")}</p>
            {(
              [
                ["transfer", t("team.remove.transfer"), t("team.remove.transferHint")],
                ["delete", t("team.remove.delete"), t("team.remove.deleteHint")],
              ] as const
            ).map(([v, label, hint]) => (
              <button
                key={v}
                type="button"
                role="radio"
                aria-checked={disposition === v}
                onClick={() => setDisposition(v)}
                className={`w-full rounded-xl border p-3 text-start transition focus-visible:outline-2 focus-visible:outline-[var(--color-brand-500)] ${
                  disposition === v
                    ? "border-[var(--color-brand-400)] bg-[var(--tint-brand)]"
                    : "border-[var(--line-strong)] hover:border-[var(--color-brand-300)]"
                }`}
              >
                <div className="text-[0.875rem] font-bold text-[var(--ink)]">{label}</div>
                <p className="mt-0.5 text-[0.75rem] text-[var(--muted)]">{hint}</p>
              </button>
            ))}
          </div>
        )}
      </Modal>
    </>
  );
}

/* ------------------------------------------------------------------ */

/**
 * The reference's upgrade card (36). The plan named and its seat count come
 * from app.plans — the first plan, in the table's order, that has team seats —
 * and an extra seat's price is added when that plan sells them.
 */
function TeamUpsell({ plan, plansError }: { plan: LivePlan | null; plansError: boolean }) {
  const t = useT();
  const extra = plan && plan.extra_seat_cents !== null ? formatAgorot(plan.extra_seat_cents, t.locale) : null;
  return (
    <div className="flex flex-col items-center gap-2 rounded-2xl border border-[var(--color-brand-200)] bg-[linear-gradient(120deg,var(--surface),var(--tint-brand))] px-6 py-6 text-center">
      <IconTile size="lg">
        <UsersRound size={22} variant="Bold" />
      </IconTile>
      <h3 className="mt-2 text-[1rem] font-bold text-[var(--ink)]">
        {plan ? t.rich("team.solo.title", { plan: <bdi>{plan.display_name}</bdi> }) : t("team.solo.titleNoPlan")}
      </h3>
      <p className="max-w-md text-[0.875rem] leading-6 text-[var(--muted)]">
        {t("team.solo.body")}
        {plan ? (
          <>
            <br />
            {extra
              ? t.rich("team.solo.seatsExtra", { n: <bdi>{plan.seats_included}</bdi>, price: <bdi>{extra}</bdi> })
              : t.rich("team.solo.seats", { n: <bdi>{plan.seats_included}</bdi> })}
          </>
        ) : null}
      </p>
      {plansError ? (
        <p role="alert" className="text-[0.8125rem] text-[var(--color-danger)]">
          {t("team.seats.plansError")}
        </p>
      ) : null}
      <ButtonLink href="/pricing" className="mt-2">
        {plan ? t("team.solo.cta", { plan: plan.display_name }) : t("team.solo.ctaNoPlan")}
      </ButtonLink>
    </div>
  );
}

/* ------------------------------------------------------------------ */

function SeatsCard({
  data,
  plan,
  plans,
  plansError,
  onChanged,
}: {
  data: MembersPayload;
  plan: LivePlan | null;
  plans: LivePlan[] | null;
  plansError: boolean;
  onChanged: () => Promise<void>;
}) {
  const t = useT();
  const included = plan?.seats_included ?? null;
  const currentExtra = included !== null ? Math.max(0, data.seat_limit - included) : 0;
  const [extra, setExtra] = useState(String(currentExtra));
  const save = useSaveState(4000);
  const [note, setNote] = useState<string | null>(null);
  const sold = !!plan && plan.extra_seat_cents !== null;
  const upgrade = firstPlan(plans, (p) => p.seats_included > data.seat_limit && p.code !== plan?.code);

  useEffect(() => setExtra(String(currentExtra)), [currentExtra]);

  async function update(e: React.FormEvent) {
    e.preventDefault();
    const count = Number.parseInt(extra, 10);
    if (!Number.isFinite(count) || count < 0 || count === currentExtra) return;
    setNote(null);
    try {
      save.reset();
      const r = await api<{ seat_limit: number }>("/billing/seats", { method: "POST", json: { count } });
      setNote(t("team.seats.updated", { limit: r.seat_limit }));
      await onChanged();
    } catch (err) {
      const code = err instanceof ApiError ? ((err.meta as { code?: string }).code ?? err.code) : "network";
      save.fail(
        code === "subscription_required"
          ? t("team.seats.subscriptionRequired")
          : code === "seats_not_available"
            ? t("team.seats.notSold")
            : code === "seats_in_use"
              ? t("team.seats.seatsInUse")
              : code === "psp_price_missing"
                ? t("team.seats.priceMissing")
                : code === "not_configured" || code === "not_found"
                  ? t("team.seats.buyUnavailable")
                  : t("team.seats.buyFailed"),
      );
    }
  }

  return (
    <SettingsCard
      icon={<Users size={18} variant="Bold" />}
      title={t("team.seats.title")}
      subtitle={t("team.members.seats", { used: data.seats_used, limit: data.seat_limit })}
    >
      <div className="space-y-3 pt-4 text-[0.8125rem] text-[var(--ink-2)]">
        {plansError ? <p className="text-[var(--color-danger)]">{t("team.seats.plansError")}</p> : null}
        {plan ? (
          <p>{t.rich("team.seats.included", { plan: <bdi>{plan.display_name}</bdi>, n: <bdi>{plan.seats_included}</bdi> })}</p>
        ) : null}
        {sold ? (
          <>
            <p>
              <bdi>{t("team.seats.extraPrice", { price: formatAgorot(plan!.extra_seat_cents, t.locale) ?? "—" })}</bdi>
            </p>
            <form onSubmit={update} className="flex flex-wrap items-end gap-2">
              <div className="space-y-1">
                <label htmlFor="extra-seats" className="block font-medium">
                  {t("team.seats.buyCount")}
                </label>
                <Input
                  id="extra-seats"
                  type="number"
                  min={0}
                  max={490}
                  inputMode="numeric"
                  className="w-28 py-2"
                  value={extra}
                  onChange={(e) => setExtra(e.target.value)}
                />
              </div>
              <Button type="submit" disabled={save.state === "saving" || Number.parseInt(extra, 10) === currentExtra}>
                {save.state === "saving" ? t("team.seats.buying") : t("team.seats.buy")}
              </Button>
            </form>
            <p className="text-[0.75rem] text-[var(--muted)]">{t("team.seats.chargeNote")}</p>
          </>
        ) : plan ? (
          <p>{t("team.seats.notSold")}</p>
        ) : null}
        {upgrade ? (
          <p>
            {t.rich("team.seats.upgradeFor", { plan: <bdi>{upgrade.display_name}</bdi>, n: <bdi>{upgrade.seats_included}</bdi> })}{" "}
            <Link href="/pricing" className="font-medium text-[var(--accent-brand)] hover:underline">
              {t("team.seats.compare")}
            </Link>
          </p>
        ) : null}
        <SaveStatus state={save.state} message={save.message} />
        <p role="status" className="text-[var(--color-ok)] empty:hidden">
          {note ?? ""}
        </p>
      </div>
    </SettingsCard>
  );
}

/* ------------------------------------------------------------------ */

function AutojoinCard({
  data,
  plan,
  plans,
  onChanged,
}: {
  data: MembersPayload;
  plan: LivePlan | null;
  plans: LivePlan[] | null;
  onChanged: () => Promise<void>;
}) {
  const t = useT();
  const save = useSaveState();
  const allowed = hasFeature(plan, "workspace");
  const gatePlan = firstPlan(plans, (p) => hasFeature(p, "workspace"));

  async function setDomain(domain: string | null) {
    try {
      await api("/workspace", { method: "PATCH", json: { domain_autojoin: domain } });
      save.reset();
      await onChanged();
    } catch (err) {
      const code = err instanceof ApiError ? ((err.meta as { code?: string }).code ?? err.code) : "network";
      save.fail(
        code === "domain_taken"
          ? t("team.autojoin.taken")
          : code === "domain_not_verified" || code === "public_domain"
            ? t("team.autojoin.noDomain")
            : code === "plan_required"
              ? t("settings.gatedBy", { plan: gatePlan?.display_name ?? "" })
              : t("team.autojoin.failed"),
      );
    }
  }

  return (
    <SettingsCard icon={<Globe size={18} variant="Bold" />} title={t("team.autojoin.title")} subtitle={t("team.autojoin.subtitle")}>
      <div className="space-y-3 pt-4 text-[0.8125rem] text-[var(--ink-2)]">
        {!allowed ? (
          // FR-SET-002: disabled, with the plan that unlocks it and a link.
          <p>
            {gatePlan ? t.rich("settings.gatedBy", { plan: <bdi>{gatePlan.display_name}</bdi> }) : null}{" "}
            <Link href="/pricing" className="font-medium text-[var(--accent-brand)] hover:underline">
              {t("settings.seePlans")}
            </Link>
          </p>
        ) : data.domain_autojoin ? (
          <div className="flex flex-wrap items-center justify-between gap-3">
            <Pill tone="ok">{t.rich("team.autojoin.active", { domain: <bdi>{data.domain_autojoin}</bdi> })}</Pill>
            <PillButton disabled={save.state === "saving"} onClick={() => void setDomain(null)}>
              {t("team.autojoin.disable")}
            </PillButton>
          </div>
        ) : data.claimable_domain ? (
          <PillButton variant="primary" disabled={save.state === "saving"} onClick={() => void setDomain(data.claimable_domain)}>
            {t.rich("team.autojoin.enable", { domain: <bdi>{data.claimable_domain}</bdi> })}
          </PillButton>
        ) : (
          <p>{t("team.autojoin.noDomain")}</p>
        )}
        {allowed ? (
          <>
            <p className="text-[0.75rem] text-[var(--muted)]">{t("team.autojoin.disclosure")}</p>
            <p className="text-[0.75rem] text-[var(--muted)]">{t("team.autojoin.seatsNote")}</p>
          </>
        ) : null}
        <SaveStatus state={save.state} message={save.message} />
      </div>
    </SettingsCard>
  );
}

/* ------------------------------------------------------------------ */

function LeaveCard({
  workspaceId,
  workspaceName,
  onLeft,
}: {
  workspaceId: string;
  workspaceName: string;
  onLeft: () => Promise<void>;
}) {
  const t = useT();
  const [choice, setChoice] = useState<"transfer" | "delete" | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function leave() {
    if (!choice) return;
    setBusy(true);
    setError(null);
    try {
      await api(`/workspaces/${workspaceId}/leave`, { method: "POST", json: { sessions: choice } });
      await onLeft();
    } catch {
      setError(t("team.leave.failed"));
      setBusy(false);
    }
  }

  return (
    <SettingsCard icon={<LogOut size={18} variant="Bold" />} title={t("team.leave.title")} subtitle={workspaceName}>
      <div className="space-y-3 pt-4">
        <p className="text-[0.8125rem] text-[var(--ink-2)]">{t("team.leave.body")}</p>
        <div className="flex flex-wrap gap-2" role="radiogroup" aria-label={t("team.leave.body")}>
          {(
            [
              ["transfer", t("team.leave.transfer")],
              ["delete", t("team.leave.delete")],
            ] as const
          ).map(([v, label]) => (
            <button
              key={v}
              type="button"
              role="radio"
              aria-checked={choice === v}
              onClick={() => setChoice(v)}
              className={`rounded-xl border px-3 py-2 text-[0.8125rem] font-medium transition focus-visible:outline-2 focus-visible:outline-[var(--color-brand-500)] ${
                choice === v
                  ? "border-[var(--color-brand-400)] bg-[var(--tint-brand)] text-[var(--accent-brand-strong)]"
                  : "border-[var(--line-strong)] text-[var(--ink-2)] hover:border-[var(--color-brand-300)]"
              }`}
            >
              {label}
            </button>
          ))}
        </div>
        {error ? (
          <p role="alert" className="text-[0.8125rem] text-[var(--color-danger)]">
            {error}
          </p>
        ) : null}
        <PillButton variant="danger" disabled={!choice || busy} onClick={() => void leave()}>
          {busy ? t("team.leave.leaving") : t("team.leave.cta")}
        </PillButton>
      </div>
    </SettingsCard>
  );
}
