"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Download, Monitor, Shield, Trash2 } from "@/components/icons";
import { MfaEnrollment, RecoveryCodes } from "@/components/auth/MfaEnrollment";
import { ReauthDialog, type ReauthMode } from "@/components/auth/ReauthDialog";
import { SettingsSkeleton } from "@/components/skeletons";
import { RetentionSetting } from "@/components/settings/RetentionSetting";
import { Button } from "@/components/ui/Button";
import { Input, Pill, SectionCard, SettingRow } from "@/components/ui/primitives";
import { api, ApiError, useStore } from "@/lib/store";
import { formatBytes } from "@/lib/format";
import { useT, type Translator } from "@/lib/i18n/client";

/**
 * Settings → Security. §20, §21, FR-AUTH-004/005/007/008, FR-SET-005.
 *
 *   Password           re-proves the current one; signs every session out
 *   Two-step           TOTP enrolment, ten recovery codes shown once, regenerate
 *   Active sessions    every Supabase session for the account; sign one out, or
 *                      all others — each needs a sign-in from the last minutes
 *   Your data          the asynchronous archive (§21.3), downloadable for 24 h
 *   Delete account     30-day grace (NFR-042), typed confirmation, an explicit
 *                      choice for meetings in shared workspaces (FR-TEA-007)
 */

interface MfaState {
  enabled: boolean;
  factors: { id: string }[];
  recovery_codes_remaining: number;
  reenroll_required: boolean;
}

interface DeletionInfo {
  email: string;
  has_password: boolean;
  providers: string[];
  recent_auth: boolean;
  grace_days: number;
  shared_workspaces: { workspace_id: string; name: string; sessions: number }[];
  owned_team_workspaces: { id: string; name: string; members: number; successor_name: string | null; transferable: boolean }[];
}

function when(iso: string | null, t: Translator): string {
  if (!iso) return "—";
  return new Date(iso).toLocaleString(t.intl, { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Jerusalem" });
}

export function SecurityTab() {
  const t = useT();
  const { user } = useStore();
  const [mfa, setMfa] = useState<MfaState | null>(null);
  const [deletion, setDeletion] = useState<DeletionInfo | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [reauth, setReauth] = useState<{ then: () => void } | null>(null);

  const loadMfa = useCallback(async () => {
    try {
      setMfa(await api<MfaState>("/auth/mfa"));
    } catch {
      setMfa({ enabled: false, factors: [], recovery_codes_remaining: 0, reenroll_required: false });
    }
  }, []);

  const loadDeletion = useCallback(async () => {
    try {
      setDeletion(await api<DeletionInfo>("/account/deletion"));
    } catch {
      setLoadError(true);
    }
  }, []);

  useEffect(() => {
    void loadMfa();
    void loadDeletion();
  }, [loadMfa, loadDeletion]);

  const reauthMode: ReauthMode = mfa?.enabled ? "code" : deletion?.has_password ? "password" : "google";

  if (!mfa || (!deletion && !loadError)) return <SettingsSkeleton />;

  return (
    <>
      <SectionCard icon={<Shield size={17} />} title={t("security.card.title")} subtitle={t("security.card.subtitle")}>
        <div className="border-t border-[var(--line)]">
          <PasswordSetting hasPassword={deletion?.has_password ?? true} mfaEnabled={mfa.enabled} />
          <MfaSetting state={mfa} email={user.email} onChange={loadMfa} />
        </div>
      </SectionCard>

      <SessionsCard onNeedReauth={(then) => setReauth({ then })} />

      <DataExportCard />

      {/* C11 (ops): workspace media auto-delete, NFR-047. */}
      <RetentionSetting />

      {deletion ? (
        <DeleteAccountCard info={deletion} />
      ) : (
        <p role="alert" className="text-[0.8125rem] text-[var(--color-danger)]">
          {t("security.delete.loadFailed")}
        </p>
      )}

      <ReauthDialog
        open={reauth !== null}
        mode={reauthMode}
        returnTo="/settings?tab=security"
        onClose={() => setReauth(null)}
        onDone={() => {
          const next = reauth?.then;
          setReauth(null);
          void loadDeletion();
          next?.();
        }}
      />
    </>
  );
}

/* ------------------------------------------------------------------ */

function PasswordSetting({ hasPassword, mfaEnabled }: { hasPassword: boolean; mfaEnabled: boolean }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api("/password", {
        method: "POST",
        json: { current_password: current, new_password: next, ...(mfaEnabled ? { code } : {}) },
      });
      setDone(true);
      // Every session, this one included, was signed out with the old password.
      window.setTimeout(() => (window.location.href = "/login"), 1600);
    } catch (err) {
      const meta = err instanceof ApiError ? (err.meta as { code?: string; field?: string }) : {};
      setError(
        meta.field === "current_password"
          ? t("security.password.wrongCurrent")
          : meta.code === "invalid_code"
            ? t("security.mfa.invalidCode")
            : meta.code === "same_password"
              ? t("auth.resetConfirm.sameAsOld")
              : err instanceof ApiError && err.code === "rate_limited"
                ? t("errors.rate_limited")
                : t("security.password.failed"),
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <SettingRow
        title={t("security.password.title")}
        description={hasPassword ? t("security.password.hint") : t("security.password.noPassword")}
        control={
          hasPassword ? (
            <Button size="sm" variant="secondary" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
              {open ? t("security.password.close") : t("security.password.change")}
            </Button>
          ) : null
        }
      />
      {open && hasPassword ? (
        done ? (
          <p role="status" className="border-b border-[var(--line)] px-6 py-4 text-[0.875rem] text-[var(--color-ok)]">
            {t("security.password.done")}
          </p>
        ) : (
          <form onSubmit={submit} className="space-y-3 border-b border-[var(--line)] px-6 py-4">
            <Input
              type="password"
              autoComplete="current-password"
              aria-label={t("security.password.current")}
              placeholder={t("security.password.current")}
              value={current}
              onChange={(e) => setCurrent(e.target.value)}
            />
            <Input
              type="password"
              autoComplete="new-password"
              aria-label={t("security.password.new")}
              placeholder={t("security.password.new")}
              value={next}
              onChange={(e) => setNext(e.target.value)}
            />
            {mfaEnabled ? (
              <Input
                inputMode="numeric"
                autoComplete="one-time-code"
                maxLength={6}
                dir="ltr"
                aria-label={t("security.password.code")}
                placeholder={t("security.password.code")}
                value={code}
                onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))}
              />
            ) : null}
            {error ? (
              <p role="alert" className="text-[0.8125rem] text-[var(--color-danger)]">
                {error}
              </p>
            ) : null}
            <div className="flex gap-2">
              <Button
                size="sm"
                type="submit"
                disabled={busy || !current || next.length < 10 || (mfaEnabled && code.length !== 6)}
              >
                {busy ? t("security.password.saving") : t("security.password.submit")}
              </Button>
              <Button size="sm" variant="ghost" type="button" onClick={() => setOpen(false)}>
                {t("common.cancel")}
              </Button>
            </div>
          </form>
        )
      ) : null}
    </>
  );
}

/* ------------------------------------------------------------------ */

function MfaSetting({ state, email, onChange }: { state: MfaState; email: string; onChange: () => Promise<void> }) {
  const t = useT();
  const [enrolling, setEnrolling] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fresh, setFresh] = useState<string[] | null>(null);

  async function disable() {
    const factor = state.factors[0];
    if (!factor || !window.confirm(t("security.mfa.disableConfirm"))) return;
    setBusy(true);
    setError(null);
    try {
      await api(`/auth/mfa/${factor.id}`, { method: "DELETE" });
      await onChange();
    } catch {
      setError(t("security.mfa.disableFailed"));
    } finally {
      setBusy(false);
    }
  }

  async function regenerate() {
    if (!window.confirm(t("security.recovery.regenerateConfirm"))) return;
    setBusy(true);
    setError(null);
    try {
      const r = await api<{ recovery_codes: string[] }>("/auth/mfa/recovery-codes", { method: "POST", json: {} });
      setFresh(r.recovery_codes);
    } catch {
      setError(t("security.recovery.failed"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      {state.reenroll_required && !state.enabled ? (
        <p role="status" className="border-b border-[var(--line)] bg-[var(--color-warn-soft)] px-6 py-3 text-[0.8125rem] leading-5 text-[var(--ink)]">
          {t("security.mfa.reenroll")}
        </p>
      ) : null}
      <SettingRow
        last={!state.enabled && !enrolling && !error}
        title={t("security.mfa.title")}
        description={state.enabled ? t("security.mfa.on") : t("security.mfa.off")}
        control={
          state.enabled ? (
            <div className="flex items-center gap-2">
              <Pill tone="ok">{t("security.mfa.active")}</Pill>
              <Button size="sm" variant="secondary" onClick={() => void disable()} disabled={busy}>
                {t("security.mfa.disable")}
              </Button>
            </div>
          ) : enrolling ? null : (
            <Button size="sm" onClick={() => setEnrolling(true)}>
              {t("security.mfa.enable")}
            </Button>
          )
        }
      />
      {enrolling ? (
        <div className="border-b border-[var(--line)] px-6 py-4">
          <MfaEnrollment
            email={email}
            autoStart
            onCancel={() => setEnrolling(false)}
            onEnrolled={() => {
              setEnrolling(false);
              void onChange();
            }}
          />
        </div>
      ) : null}
      {state.enabled ? (
        <SettingRow
          last={!fresh && !error}
          title={t("security.recovery.title")}
          description={
            state.recovery_codes_remaining <= 3
              ? `${t("security.recovery.remaining", { n: state.recovery_codes_remaining })} · ${t("security.recovery.low")}`
              : `${t("security.recovery.subtitle")} ${t("security.recovery.remaining", { n: state.recovery_codes_remaining })}`
          }
          control={
            <Button size="sm" variant="secondary" onClick={() => void regenerate()} disabled={busy}>
              {t("security.recovery.regenerate")}
            </Button>
          }
        />
      ) : null}
      {fresh ? (
        <div className="px-6 py-4">
          <RecoveryCodes
            codes={fresh}
            email={email}
            onDone={() => {
              setFresh(null);
              void onChange();
            }}
          />
        </div>
      ) : null}
      {error ? (
        <p role="alert" className="px-6 py-3 text-[0.8125rem] text-[var(--color-danger)]">
          {error}
        </p>
      ) : null}
    </>
  );
}

/* ------------------------------------------------------------------ */

interface AuthSession {
  id: string;
  created_at: string | null;
  last_active_at: string | null;
  user_agent: string | null;
  ip: string | null;
  current: boolean;
}

function describeAgent(ua: string | null, t: Translator): string {
  if (!ua) return t("security.sessions.unknownDevice");
  const browser = /Edg\//.test(ua)
    ? "Edge"
    : /OPR\//.test(ua)
      ? "Opera"
      : /Firefox\//.test(ua)
        ? "Firefox"
        : /Chrome\//.test(ua)
          ? "Chrome"
          : /Safari\//.test(ua)
            ? "Safari"
            : null;
  const os = /Windows/.test(ua)
    ? "Windows"
    : /Android/.test(ua)
      ? "Android"
      : /(iPhone|iPad|iPod)/.test(ua)
        ? "iOS"
        : /Mac OS X/.test(ua)
          ? "macOS"
          : /Linux/.test(ua)
            ? "Linux"
            : null;
  if (browser && os) return t("security.sessions.browserOn", { browser, os });
  return browser ?? os ?? t("security.sessions.unknownDevice");
}

function SessionsCard({ onNeedReauth }: { onNeedReauth: (then: () => void) => void }) {
  const t = useT();
  const [data, setData] = useState<{ data: AuthSession[]; recent_auth: boolean } | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<{ tone: "ok" | "error"; text: string } | null>(null);

  const load = useCallback(async () => {
    setLoadError(false);
    try {
      setData(await api<{ data: AuthSession[]; recent_auth: boolean }>("/account/sessions"));
    } catch {
      setLoadError(true);
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  function guarded(action: () => Promise<void>) {
    const run = async () => {
      try {
        await action();
      } catch (err) {
        if (err instanceof ApiError && err.code === "reauth_required") onNeedReauth(() => void run());
        else throw err;
      }
    };
    if (data && !data.recent_auth) onNeedReauth(() => void run());
    else void run().catch(() => {});
  }

  function revoke(id: string) {
    guarded(async () => {
      setBusy(id);
      setMessage(null);
      try {
        await api(`/account/sessions/${id}`, { method: "DELETE" });
        setMessage({ tone: "ok", text: t("security.sessions.revoked") });
        await load();
      } catch (err) {
        if (err instanceof ApiError && err.code === "reauth_required") throw err;
        setMessage({
          tone: "error",
          text:
            err instanceof ApiError && err.code === "not_configured"
              ? t("security.sessions.notConfigured")
              : t("security.sessions.revokeFailed"),
        });
      } finally {
        setBusy(null);
      }
    });
  }

  function revokeOthers() {
    guarded(async () => {
      setBusy("others");
      setMessage(null);
      try {
        await api("/account/sessions/revoke-others", { method: "POST", json: {} });
        setMessage({ tone: "ok", text: t("security.sessions.othersRevoked") });
        await load();
      } catch (err) {
        if (err instanceof ApiError && err.code === "reauth_required") throw err;
        setMessage({ tone: "error", text: t("security.sessions.revokeFailed") });
      } finally {
        setBusy(null);
      }
    });
  }

  const others = data?.data.filter((s) => !s.current) ?? [];

  return (
    <SectionCard
      icon={<Monitor size={17} />}
      title={t("security.sessions.title")}
      subtitle={t("security.sessions.subtitle")}
      action={
        others.length > 0 ? (
          <Button size="sm" variant="secondary" onClick={revokeOthers} disabled={busy !== null}>
            {busy === "others" ? t("security.sessions.revoking") : t("security.sessions.revokeOthers")}
          </Button>
        ) : undefined
      }
    >
      {loadError ? (
        <div role="alert" className="flex items-center gap-3 border-t border-[var(--line)] px-6 py-4 text-[0.8125rem] text-[var(--color-danger)]">
          {t("security.sessions.loadFailed")}
          <Button size="sm" variant="ghost" onClick={() => void load()}>
            {t("common.retry")}
          </Button>
        </div>
      ) : !data ? (
        <p role="status" className="border-t border-[var(--line)] px-6 py-4 text-[0.8125rem] text-[var(--muted)]">
          {t("common.loading")}
        </p>
      ) : (
        <ul className="divide-y divide-[var(--line)] border-t border-[var(--line)]">
          {data.data.map((s) => (
            <li key={s.id} className="flex flex-wrap items-center gap-3 px-6 py-3">
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2 text-[0.875rem] font-semibold text-[var(--ink)]">
                  <bdi>{describeAgent(s.user_agent, t)}</bdi>
                  {s.current ? <Pill tone="ok">{t("security.sessions.current")}</Pill> : null}
                </div>
                <div className="text-[0.75rem] text-[var(--muted)]">
                  {t("security.sessions.lastActive", { when: when(s.last_active_at, t) })}
                  {s.ip ? (
                    <>
                      {" · "}
                      <bdi dir="ltr">{s.ip}</bdi>
                    </>
                  ) : null}
                </div>
              </div>
              {!s.current ? (
                <Button size="sm" variant="ghost" onClick={() => revoke(s.id)} disabled={busy !== null}>
                  {busy === s.id ? t("security.sessions.revoking") : t("security.sessions.revoke")}
                </Button>
              ) : null}
            </li>
          ))}
          {others.length === 0 ? (
            <li className="px-6 py-3 text-[0.8125rem] text-[var(--muted)]">{t("security.sessions.empty")}</li>
          ) : null}
        </ul>
      )}
      <p
        role={message?.tone === "error" ? "alert" : "status"}
        className={`px-6 pb-3 text-[0.8125rem] empty:hidden ${message?.tone === "error" ? "text-[var(--color-danger)]" : "text-[var(--color-ok)]"}`}
      >
        {message?.text ?? ""}
      </p>
    </SectionCard>
  );
}

/* ------------------------------------------------------------------ */

interface ExportInfo {
  id: string;
  status: "queued" | "running" | "ready" | "failed" | "expired";
  bytes: number | null;
  counts: { sessions?: number; action_items?: number } | null;
  error_code: string | null;
  expires_at: string | null;
  download_url: string | null;
}

function DataExportCard() {
  const t = useT();
  const [info, setInfo] = useState<ExportInfo | null | undefined>(undefined);
  const [loadError, setLoadError] = useState(false);
  const [requesting, setRequesting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const timer = useRef<number | null>(null);

  const load = useCallback(async () => {
    try {
      const r = await api<{ export: ExportInfo | null }>("/account/export");
      setInfo(r.export);
      setLoadError(false);
    } catch {
      setLoadError(true);
      setInfo((prev) => (prev === undefined ? null : prev));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // While the archive is being built, look again every few seconds.
  useEffect(() => {
    if (info && (info.status === "queued" || info.status === "running")) {
      timer.current = window.setTimeout(() => void load(), 5000);
      return () => {
        if (timer.current) window.clearTimeout(timer.current);
      };
    }
  }, [info, load]);

  async function request() {
    setRequesting(true);
    setError(null);
    try {
      await api("/account/export", { method: "POST", json: {} });
      await load();
    } catch (err) {
      setError(err instanceof ApiError && err.code === "not_configured" ? t("security.data.notConfigured") : t("security.data.requestFailed"));
    } finally {
      setRequesting(false);
    }
  }

  const busy = info?.status === "queued" || info?.status === "running";
  const canRequest = !busy && !requesting;

  return (
    <SectionCard
      icon={<Download size={17} />}
      title={t("security.data.title")}
      subtitle={t("security.data.subtitle")}
      action={
        info?.status !== "ready" ? (
          <Button size="sm" variant="secondary" onClick={() => void request()} disabled={!canRequest || info === undefined}>
            {requesting ? t("security.data.requesting") : info && info.status !== "queued" && info.status !== "running" ? t("security.data.again") : t("security.data.request")}
          </Button>
        ) : undefined
      }
    >
      <div aria-live="polite" className="border-t border-[var(--line)] px-6 py-4 text-[0.8125rem] empty:hidden">
        {loadError ? <p className="text-[var(--color-danger)]">{t("security.data.loadFailed")}</p> : null}
        {info?.status === "queued" || info?.status === "running" ? (
          <div className="space-y-1">
            <p className="font-semibold text-[var(--ink)]">
              {info.status === "queued" ? t("security.data.queued") : t("security.data.running")}
            </p>
            <p className="text-[var(--muted)]">{t("security.data.notifyNote")}</p>
          </div>
        ) : info?.status === "ready" && info.download_url ? (
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <p className="font-semibold text-[var(--ink)]">{t("security.data.ready")}</p>
              <p className="text-[var(--muted)]">
                {t("security.data.readyUntil", {
                  when: info.expires_at
                    ? new Date(info.expires_at).toLocaleString(t.intl, { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Jerusalem" })
                    : "—",
                })}
              </p>
              <p className="text-[var(--muted)]">
                <bdi>
                  {t("security.data.counts", {
                    sessions: info.counts?.sessions ?? 0,
                    actions: info.counts?.action_items ?? 0,
                    size: formatBytes(info.bytes ?? 0),
                  })}
                </bdi>
              </p>
            </div>
            <a
              href={info.download_url}
              className="inline-flex h-9 items-center gap-2 rounded-xl bg-[var(--color-brand-600)] px-4 text-[0.8125rem] font-bold text-white transition hover:bg-[var(--color-brand-700)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-brand-500)]"
            >
              <Download size={15} />
              {t("security.data.download")}
            </a>
          </div>
        ) : info?.status === "failed" ? (
          <p className="text-[var(--color-danger)]">
            {info.error_code === "not_configured" ? t("security.data.notConfigured") : t("security.data.failed")}
          </p>
        ) : info?.status === "expired" ? (
          <p className="text-[var(--muted)]">{t("security.data.expired")}</p>
        ) : null}
        {error ? (
          <p role="alert" className="mt-2 text-[var(--color-danger)]">
            {error}
          </p>
        ) : null}
      </div>
    </SectionCard>
  );
}

/* ------------------------------------------------------------------ */

function DeleteAccountCard({ info }: { info: DeletionInfo }) {
  const t = useT();
  const [confirm, setConfirm] = useState("");
  const [password, setPassword] = useState("");
  const [shared, setShared] = useState<"transfer" | "delete" | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const sharedCount = info.shared_workspaces.reduce((n, w) => n + w.sessions, 0);
  const blocked = info.owned_team_workspaces.filter((w) => !w.transferable);
  const transferring = info.owned_team_workspaces.filter((w) => w.transferable);
  const needsGoogle = !info.has_password && !info.recent_auth;
  const confirmOk = confirm.trim().toLowerCase() === info.email.toLowerCase();

  const ready =
    !busy &&
    confirmOk &&
    blocked.length === 0 &&
    (sharedCount === 0 || shared !== null) &&
    (info.has_password ? password.length > 0 : info.recent_auth);

  async function remove() {
    if (!ready) return;
    setBusy(true);
    setError(null);
    try {
      await api("/account", {
        method: "DELETE",
        json: {
          confirm_email: confirm.trim(),
          ...(info.has_password ? { password } : {}),
          ...(sharedCount > 0 && shared ? { shared_sessions: shared } : {}),
        },
      });
      window.location.href = "/login?deleted=1";
    } catch (err) {
      const meta = err instanceof ApiError ? (err.meta as { code?: string }) : {};
      setError(
        meta.code === "invalid_credentials" || (err instanceof ApiError && err.meta.field === "password")
          ? t("security.delete.wrongPassword")
          : meta.code === "confirmation_mismatch"
            ? t("security.delete.mismatch")
            : err instanceof ApiError && err.code === "reauth_required"
              ? t("security.delete.googleNeeded")
              : meta.code === "ownership_transfer_required"
                ? t("security.delete.ownershipBlocked", {
                    list: ((err as ApiError).meta.workspaces as string[] | undefined)?.join(", ") ?? "",
                  })
                : t("security.delete.failed"),
      );
      setBusy(false);
    }
  }

  return (
    <SectionCard tone="danger" icon={<Trash2 size={17} />} title={t("security.delete.title")} subtitle={t("security.delete.subtitle")}>
      <div className="space-y-4 border-t border-[color-mix(in_oklab,var(--color-danger)_20%,transparent)] px-6 py-5">
        {/* FR-AUTH-008: it says plainly what is destroyed, and when. */}
        <ul className="list-disc space-y-1 ps-5 text-[0.8125rem] leading-5 text-[var(--ink-2)]">
          <li>{t("security.delete.explainNow")}</li>
          <li>{t("security.delete.explainLater", { days: info.grace_days })}</li>
          <li>{t("security.delete.explainKept")}</li>
        </ul>

        {blocked.length ? (
          <p role="alert" className="rounded-lg bg-[var(--color-danger-soft)] px-3 py-2 text-[0.8125rem] text-[var(--color-danger)]">
            {t.rich("security.delete.ownershipBlocked", { list: <bdi>{blocked.map((w) => w.name).join(", ")}</bdi> })}
          </p>
        ) : null}
        {transferring.length ? (
          <p className="text-[0.8125rem] text-[var(--ink-2)]">
            {t.rich("security.delete.ownedTeams", {
              list: (
                <bdi>
                  {transferring.map((w) => (w.successor_name ? `${w.name} → ${w.successor_name}` : w.name)).join(", ")}
                </bdi>
              ),
            })}
          </p>
        ) : null}

        {sharedCount > 0 ? (
          <fieldset className="space-y-2">
            <legend className="text-[0.875rem] font-bold text-[var(--ink)]">{t("security.delete.sharedTitle")}</legend>
            <p className="text-[0.8125rem] text-[var(--ink-2)]">
              {t.rich("security.delete.sharedHint", {
                count: <bdi>{sharedCount}</bdi>,
                workspaces: <bdi>{info.shared_workspaces.map((w) => w.name).join(", ")}</bdi>,
              })}
            </p>
            <div className="grid gap-2 sm:grid-cols-2" role="radiogroup" aria-label={t("security.delete.sharedTitle")}>
              {(
                [
                  ["transfer", t("security.delete.transfer"), t("security.delete.transferHint")],
                  ["delete", t("security.delete.deleteThem"), t("security.delete.deleteHint")],
                ] as const
              ).map(([v, label, hint]) => (
                <button
                  key={v}
                  type="button"
                  role="radio"
                  aria-checked={shared === v}
                  onClick={() => setShared(v)}
                  className={`rounded-xl border p-3 text-start transition focus-visible:outline-2 focus-visible:outline-[var(--color-brand-500)] ${
                    shared === v
                      ? "border-[var(--color-brand-400)] bg-[var(--tint-brand)]"
                      : "border-[var(--line-strong)] hover:border-[var(--color-brand-300)]"
                  }`}
                >
                  <div className="text-[0.875rem] font-bold text-[var(--ink)]">{label}</div>
                  <p className="mt-0.5 text-[0.75rem] text-[var(--muted)]">{hint}</p>
                </button>
              ))}
            </div>
          </fieldset>
        ) : null}

        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1.5">
            <label htmlFor="del-confirm" className="block text-[0.8125rem] font-medium text-[var(--ink-2)]">
              {t("security.delete.confirmLabel")}
            </label>
            <Input
              id="del-confirm"
              dir="ltr"
              autoComplete="off"
              placeholder={info.email}
              value={confirm}
              onChange={(e) => setConfirm(e.target.value)}
              aria-invalid={confirm.length > 0 && !confirmOk}
            />
          </div>
          {info.has_password ? (
            <div className="space-y-1.5">
              <label htmlFor="del-password" className="block text-[0.8125rem] font-medium text-[var(--ink-2)]">
                {t("security.delete.passwordLabel")}
              </label>
              <Input
                id="del-password"
                type="password"
                autoComplete="current-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
            </div>
          ) : (
            <div className="flex flex-col justify-end gap-1.5 text-[0.8125rem]">
              {needsGoogle ? (
                <>
                  <p className="text-[var(--ink-2)]">{t("security.delete.googleNeeded")}</p>
                  <a
                    href={`/api/v1/auth/google?reauth=1&next=${encodeURIComponent("/settings?tab=security")}`}
                    className="inline-flex h-9 items-center justify-center rounded-xl border border-[var(--line-strong)] px-3 font-medium text-[var(--ink)] transition hover:bg-[var(--sunken)] focus-visible:outline-2 focus-visible:outline-[var(--color-brand-500)]"
                  >
                    {t("security.delete.googleCta")}
                  </a>
                </>
              ) : (
                <p className="text-[var(--color-ok)]">{t("security.delete.googleDone")}</p>
              )}
            </div>
          )}
        </div>

        {sharedCount > 0 && shared === null && confirmOk ? (
          <p className="text-[0.75rem] text-[var(--muted)]">{t("security.delete.chooseShared")}</p>
        ) : null}
        {error ? (
          <p role="alert" className="text-[0.8125rem] text-[var(--color-danger)]">
            {error}
          </p>
        ) : null}

        <div className="flex justify-end">
          <Button variant="danger" disabled={!ready} onClick={() => void remove()}>
            {busy ? t("security.delete.deleting") : t("security.delete.submit")}
          </Button>
        </div>
      </div>
    </SectionCard>
  );
}
