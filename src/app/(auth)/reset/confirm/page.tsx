"use client";

import { passwordLongEnough } from "@/lib/password-policy";
import Link from "next/link";
import { useEffect, useState } from "react";
import { Eye, EyeOff } from "@/components/icons";
import { AuthAlert, AuthShell } from "@/components/auth/AuthShell";
import { Button, ButtonLink } from "@/components/ui/Button";
import { Spinner } from "@/components/ui/Spinner";
import { api, ApiError } from "@/lib/store";
import { useT } from "@/lib/i18n/client";

/**
 * Sets the new password after a reset link. FR-AUTH-004.
 *
 * The callback exchanged the single-use link for a session and marked this
 * browser with a one-hour recovery cookie; GET /auth/reset/confirm says whether
 * that is still true. The person stays signed in afterwards, and every other
 * session is revoked.
 */
export default function ResetConfirmPage() {
  const t = useT();
  const [status, setStatus] = useState<{ valid: boolean; email: string | null; mfa_required: boolean } | null>(null);
  const [password, setPassword] = useState("");
  const [again, setAgain] = useState("");
  const [reveal, setReveal] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);

  useEffect(() => {
    let cancelled = false;
    api<{ valid: boolean; email: string | null; mfa_required: boolean }>("/auth/reset/confirm")
      .then((s) => !cancelled && setStatus(s))
      .catch(() => !cancelled && setStatus({ valid: false, email: null, mfa_required: false }));
    return () => {
      cancelled = true;
    };
  }, []);

  const tooShort = password.length > 0 && !passwordLongEnough(password);
  const mismatch = again.length > 0 && again !== password;
  const ready = passwordLongEnough(password) && again === password && !busy;

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!ready) return;
    setBusy(true);
    setError(null);
    try {
      await api("/auth/reset/confirm", { method: "POST", json: { password } });
      setDone(true);
    } catch (err) {
      const meta = err instanceof ApiError ? (err.meta as { code?: string }) : {};
      if (meta.code === "reset_link_invalid") {
        setStatus({ valid: false, email: null, mfa_required: false });
      } else {
        setError(
          meta.code === "same_password"
            ? t("auth.resetConfirm.sameAsOld")
            : err instanceof ApiError && err.code === "rate_limited"
              ? t("errors.rate_limited")
              : t("auth.resetConfirm.failed"),
        );
      }
    } finally {
      setBusy(false);
    }
  }

  const sub = status?.email ? t("auth.resetConfirm.forEmail", { email: status.email }) : t("auth.resetConfirm.sub");

  return (
    <AuthShell heading={t("auth.resetConfirm.heading")} sub={sub}>
      {!status ? (
        <p role="status" className="flex items-center justify-center gap-2 text-[0.875rem] text-[var(--muted)]">
          <Spinner size={16} label="" />
          {t("auth.resetConfirm.checking")}
        </p>
      ) : done ? (
        <div className="space-y-4 text-center" role="status">
          <AuthAlert tone="ok">{t("auth.resetConfirm.done")}</AuthAlert>
          {/* A full load: the store re-reads /me on the session that remains. */}
          <Button size="lg" block onClick={() => window.location.assign("/dashboard")}>
            {t("auth.resetConfirm.continue")}
          </Button>
        </div>
      ) : !status.valid ? (
        <div className="space-y-4 text-center">
          <AuthAlert>{t("auth.resetConfirm.invalid")}</AuthAlert>
          <ButtonLink href="/reset" size="lg" block>
            {t("auth.resetConfirm.requestNew")}
          </ButtonLink>
        </div>
      ) : status.mfa_required ? (
        <div className="space-y-4 text-center">
          <AuthAlert tone="info">{t("auth.resetConfirm.mfaFirst")}</AuthAlert>
          <ButtonLink href={`/mfa?next=${encodeURIComponent("/reset/confirm")}`} size="lg" block>
            {t("auth.resetConfirm.mfaCta")}
          </ButtonLink>
        </div>
      ) : (
        <form className="space-y-3" onSubmit={submit}>
          <p className="text-center text-[0.8125rem] leading-5 text-[var(--muted)]">{t("auth.resetConfirm.sub")}</p>
          {error ? <AuthAlert>{error}</AuthAlert> : null}
          <div className="relative">
            <input
              type={reveal ? "text" : "password"}
              className="field pe-11"
              autoComplete="new-password"
              autoFocus
              placeholder={t("auth.resetConfirm.newPassword")}
              aria-label={t("auth.resetConfirm.newPassword")}
              aria-invalid={tooShort}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
            <button
              type="button"
              onClick={() => setReveal((v) => !v)}
              aria-label={reveal ? t("common.hidePassword") : t("common.showPassword")}
              aria-pressed={reveal}
              className="absolute inset-y-0 end-2 grid w-8 place-items-center text-[var(--faint)] hover:text-[var(--ink-2)]"
            >
              {reveal ? <EyeOff size={17} /> : <Eye size={17} />}
            </button>
          </div>
          <input
            type={reveal ? "text" : "password"}
            className="field"
            autoComplete="new-password"
            placeholder={t("auth.resetConfirm.confirmPassword")}
            aria-label={t("auth.resetConfirm.confirmPassword")}
            aria-invalid={mismatch}
            value={again}
            onChange={(e) => setAgain(e.target.value)}
          />
          <p aria-live="polite" className="text-[0.75rem] text-[var(--color-danger)] empty:hidden">
            {tooShort ? t("auth.resetConfirm.tooShort") : mismatch ? t("auth.resetConfirm.mismatch") : ""}
          </p>
          <Button size="lg" block type="submit" disabled={!ready}>
            {busy ? t("auth.resetConfirm.saving") : t("auth.resetConfirm.submit")}
          </Button>
          <Link href="/login" className="block pt-1 text-center text-[0.875rem] text-[var(--muted)] hover:text-[var(--ink)]">
            {t("auth.reset.back")}
          </Link>
        </form>
      )}
    </AuthShell>
  );
}
