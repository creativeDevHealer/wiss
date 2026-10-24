"use client";

import Link from "next/link";
import { useState } from "react";
import { Eye, EyeOff, UserPlus } from "@/components/icons";
import { AuthAlert, GoogleButton, authSubmitClass } from "@/components/auth/AuthShell";
import { PhoneAuth } from "@/components/auth/PhoneAuth";
import { Divider } from "@/components/ui/primitives";
import { api, ApiError, useStore } from "@/lib/store";
import { useT } from "@/lib/i18n/client";
import { passwordLongEnough } from "@/lib/password-policy";

const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

/**
 * The sign-up step at the end of a visitor's onboarding, just before the
 * paywall. Every way in lands back on /onboarding, where the visitor's
 * answers are adopted onto the new account and it resumes at the trial:
 *
 *   - Google: a full-page round trip; the answers wait in this tab's draft.
 *   - SMS: verified in place; the draft is still in this page.
 *   - Email and password, shown here rather than behind a toggle: the answers
 *     also travel in the request (POST /auth/register `onboarding`), so a
 *     confirmation link opened in another tab or device still finds them.
 *
 * Nothing is claimed before the provider confirms it: no "registered" state
 * exists until the store has a real session.
 */
export function GuestSignup({
  answers,
  draftPersistent,
}: {
  /** The visitor's answers, in the server's onboarding shape. */
  answers: Record<string, string | boolean>;
  /** Whether the draft survives a full-page navigation (the Google round trip). */
  draftPersistent: boolean;
}) {
  const t = useT();
  const { refresh } = useStore();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [reveal, setReveal] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState(false);
  const [resend, setResend] = useState<"idle" | "sending" | "sent">("idle");
  // FR-TEA-004: joining a workspace by domain is disclosed before sign-up.
  const [autojoin, setAutojoin] = useState<{ workspace_name: string; domain: string } | null>(null);

  const passwordOk = passwordLongEnough(password);
  const canSubmit = EMAIL.test(email.trim()) && passwordOk;

  async function checkAutojoin(address: string) {
    if (!EMAIL.test(address)) {
      setAutojoin(null);
      return;
    }
    try {
      const r = await api<{ autojoin: boolean; workspace_name?: string; domain?: string }>(
        `/public/autojoin?email=${encodeURIComponent(address)}`,
      );
      setAutojoin(r.autojoin && r.workspace_name && r.domain ? { workspace_name: r.workspace_name, domain: r.domain } : null);
    } catch {
      setAutojoin(null);
    }
  }

  async function submit() {
    if (!canSubmit || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      const res = await api<{ confirmation_required?: boolean }>("/auth/register", {
        method: "POST",
        json: { email: email.trim(), password, onboarding: answers },
      });
      if (res?.confirmation_required) {
        setSent(true);
        return;
      }
      // Signed in now: the onboarding gate adopts the draft and moves on.
      await refresh();
    } catch (err) {
      const code = err instanceof ApiError ? err.code : "network";
      setError(
        code === "conflict"
          ? t("auth.register.exists")
          : code === "rate_limited"
            ? t("errors.rate_limited")
            : code === "validation_failed" && err instanceof ApiError && err.meta.field === "password"
              ? t(err.meta.code === "password_compromised"
                  ? "auth.register.passwordCompromised"
                  : err.meta.code === "password_too_short"
                    ? "auth.register.passwordTooShort"
                    : "auth.register.passwordWeak")
              : code === "network"
                ? t("errors.network")
                : t("auth.register.failed"),
      );
    } finally {
      setSubmitting(false);
    }
  }

  async function resendLink() {
    setResend("sending");
    await api("/auth/verify/resend", { method: "POST", json: { email: email.trim() } }).catch(() => {});
    setResend("sent");
  }

  if (sent) {
    return (
      <div className="space-y-3 text-center" role="status">
        <h2 className="text-[1.125rem] font-extrabold text-[var(--ink)]">{t("auth.register.checkInbox")}</h2>
        <p className="text-[0.875rem] leading-6 text-[var(--ink-2)]">
          {t.rich("auth.register.sentTo", { email: <bdi className="font-bold">{email.trim()}</bdi> })}
        </p>
        <p className="text-[0.8125rem] leading-5 text-[var(--muted)]">{t("onboarding.signup.kept")}</p>
        <p className="text-[0.8125rem] leading-5 text-[var(--muted)]">
          {t("auth.register.notArrived")}{" "}
          <button
            type="button"
            onClick={() => void resendLink()}
            disabled={resend !== "idle"}
            className="font-bold text-[var(--accent-brand)] hover:underline disabled:opacity-60"
          >
            {t("auth.register.resend")}
          </button>{" "}
          ·{" "}
          <button
            type="button"
            onClick={() => {
              setSent(false);
              setResend("idle");
            }}
            className="font-bold text-[var(--accent-brand)] hover:underline"
          >
            {t("auth.register.differentAddress")}
          </button>
        </p>
        <p aria-live="polite" className="text-[0.75rem] text-[var(--color-ok)] empty:hidden">
          {resend === "sent" ? t("auth.register.resent") : ""}
        </p>
      </div>
    );
  }

  return (
    <div>
      {error ? <AuthAlert>{error}</AuthAlert> : null}

      <p className="mb-4 text-center text-[0.75rem] leading-5 text-[var(--ink-2)]">
        {t("auth.register.termsBefore")}
        <Link href="/terms" className="text-[var(--accent-brand)] hover:underline">
          {t("auth.register.termsLink")}
        </Link>
        {t("auth.register.termsBetween")}
        <Link href="/privacy" className="text-[var(--accent-brand)] hover:underline">
          {t("auth.register.privacyLink")}
        </Link>
      </p>

      <GoogleButton
        label={t("auth.google")}
        onClick={() => {
          window.location.href = "/api/v1/auth/google?next=" + encodeURIComponent("/onboarding");
        }}
      />
      {!draftPersistent ? (
        <p className="mt-1.5 text-center text-[0.75rem] leading-5 text-[var(--muted)]">{t("onboarding.signup.googleVolatile")}</p>
      ) : null}

      <PhoneAuth mode="signup" next="/onboarding" acceptedTerms={true} />

      <div className="my-4">
        <Divider label={t("common.or")} />
      </div>

      <form
        className="space-y-3"
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <input
          type="email"
          className="field field-outline rounded-xl"
          placeholder={t("common.email")}
          autoComplete="email"
          aria-label={t("common.email")}
          dir="ltr"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          onBlur={(e) => void checkAutojoin(e.target.value.trim())}
        />

        {autojoin ? (
          <div role="note" className="flex gap-2.5 rounded-lg bg-[var(--tint-brand)] px-3 py-2.5 text-start">
            <UserPlus size={17} className="mt-0.5 shrink-0 text-[var(--accent-brand)]" />
            <div className="text-[0.8125rem] leading-5 text-[var(--ink-2)]">
              <p className="font-bold">{t("auth.register.autojoinTitle")}</p>
              <p>
                {t.rich("auth.register.autojoinBody", {
                  domain: <bdi>{autojoin.domain}</bdi>,
                  workspace: <bdi>{autojoin.workspace_name}</bdi>,
                })}
              </p>
            </div>
          </div>
        ) : null}

        <div className="relative">
          <input
            type={reveal ? "text" : "password"}
            className="field field-outline rounded-xl pe-11"
            placeholder={t("auth.register.passwordPlaceholder")}
            autoComplete="new-password"
            aria-label={t("common.password")}
            aria-describedby="guest-password-hint"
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
        <p id="guest-password-hint" aria-live="polite" className="text-[0.75rem] text-[var(--color-danger)] empty:hidden">
          {password.length > 0 && !passwordOk ? t("auth.register.passwordTooShort") : ""}
        </p>

        <button type="submit" disabled={!canSubmit || submitting} className={authSubmitClass(canSubmit)}>
          {submitting ? t("auth.register.submitting") : t("auth.register.submit")}
        </button>
      </form>

      <p className="mt-5 text-center text-[0.875rem] text-[var(--ink-2)]">
        {t("auth.register.haveAccount")}{" "}
        <Link href={`/login?next=${encodeURIComponent("/onboarding")}`} className="font-medium text-[var(--accent-brand)] hover:underline">
          {t("auth.register.signIn")}
        </Link>
      </p>
    </div>
  );
}
