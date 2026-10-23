"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useState } from "react";
import { Eye, EyeOff, UserPlus } from "@/components/icons";
import { AuthAlert, AuthShell, GoogleButton, authSubmitClass } from "@/components/auth/AuthShell";
import { Divider } from "@/components/ui/primitives";
import { useStore, api, ApiError } from "@/lib/store";
import { useT } from "@/lib/i18n/client";
import { SourceCapture, currentEncodedAttribution } from "@/components/growth/SourceCapture";

const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

function safeNext(raw: string | null): string | null {
  return raw && raw.startsWith("/") && !raw.startsWith("//") && !raw.startsWith("/\\") ? raw : null;
}

function RegisterForm() {
  const t = useT();
  const router = useRouter();
  const params = useSearchParams();
  const { refresh } = useStore();
  const next = safeNext(params.get("next"));

  const [expanded, setExpanded] = useState(false);
  const [accepted, setAccepted] = useState(false);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [reveal, setReveal] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState(false);
  const [resend, setResend] = useState<"idle" | "sending" | "sent">("idle");
  // FR-TEA-004: joining a workspace by domain is disclosed before sign-up.
  const [autojoin, setAutojoin] = useState<{ workspace_name: string; domain: string } | null>(null);

  const passwordOk = password.length >= 10;
  const canSubmit = accepted && EMAIL.test(email.trim()) && passwordOk;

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

  async function submitRegister() {
    if (!canSubmit || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      // [growth] the page's own UTM/referrer record rides along, so the
      // account's source is stored with the signup. Nothing is persisted
      // in the browser.
      const attr = currentEncodedAttribution();
      const res = await api<{ confirmation_required?: boolean }>("/auth/register", {
        method: "POST",
        json: { email: email.trim(), password, ...(attr ? { attr } : {}) },
      });
      // With email confirmation enabled — the Supabase default — sign-up
      // creates the account but no session. "Check your email" is the honest
      // response; routing onward would bounce off the guard.
      if (res?.confirmation_required) {
        setSent(true);
        return;
      }
      await refresh();
      router.push(next ?? "/onboarding");
    } catch (err) {
      const code = err instanceof ApiError ? err.code : "network";
      setError(
        code === "conflict"
          ? t("auth.register.exists")
          : code === "rate_limited"
            ? t("errors.rate_limited")
            : code === "validation_failed" && err instanceof ApiError && err.meta.field === "password"
              ? t("auth.register.passwordTooShort")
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

  return (
    <AuthShell heading={t("auth.register.heading")} sub={t("auth.register.sub")}>
      {/* [growth] an ad can land here directly, skipping the landing page. */}
      <SourceCapture />
      <h2 className="mb-3 text-center text-[1.125rem] font-extrabold text-[#0f172a]">
        {sent ? t("auth.register.checkInbox") : t("auth.register.title")}
      </h2>

      {sent ? (
        <div className="text-center" role="status">
          <p className="text-[0.875rem] leading-6 text-[#334155]">
            {t.rich("auth.register.sentTo", { email: <bdi className="font-bold">{email.trim()}</bdi> })}
          </p>
          <p className="mt-3 text-[0.8125rem] leading-5 text-[#475569]">
            {t("auth.register.notArrived")}{" "}
            <button
              type="button"
              onClick={() => void resendLink()}
              disabled={resend !== "idle"}
              className="font-bold text-[var(--color-brand-700)] hover:underline disabled:opacity-60"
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
              className="font-bold text-[var(--color-brand-700)] hover:underline"
            >
              {t("auth.register.differentAddress")}
            </button>
          </p>
          <p aria-live="polite" className="mt-2 text-[0.75rem] text-[#166534] empty:hidden">
            {resend === "sent" ? t("auth.register.resent") : ""}
          </p>
        </div>
      ) : (
        <>
          {error ? <AuthAlert>{error}</AuthAlert> : null}

          <label className="mb-3 flex cursor-pointer items-start justify-start gap-2 text-[0.75rem] leading-5 text-[var(--ink-2)]">
            <input
              type="checkbox"
              checked={accepted}
              onChange={(e) => {
                setAccepted(e.target.checked);
                if (e.target.checked) setError(null);
              }}
              className="mt-0.5 size-4 shrink-0 accent-[var(--color-brand-600)]"
            />
            <span className="text-start">
              {t("auth.register.termsBefore")}
              <Link href="/terms" className="text-[var(--accent-brand)] hover:underline">
                {t("auth.register.termsLink")}
              </Link>
              {t("auth.register.termsBetween")}
              <Link href="/privacy" className="text-[var(--accent-brand)] hover:underline">
                {t("auth.register.privacyLink")}
              </Link>
            </span>
          </label>

          {/* Google is a full-page redirect into Supabase's OAuth flow. The
              terms apply to it too, so it waits for the same checkbox. */}
          <GoogleButton
            label={t("auth.google")}
            onClick={() => {
              if (!accepted) {
                setError(t("auth.register.termsRequired"));
                return;
              }
              const attr = currentEncodedAttribution();
              window.location.href =
                "/api/v1/auth/google?next=" +
                encodeURIComponent(next ?? "/onboarding") +
                (attr ? "&attr=" + encodeURIComponent(attr) : "");
            }}
          />

          <div className="my-4">
            <Divider label={t("common.or")} />
          </div>

          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            aria-expanded={expanded}
            aria-controls="register-form"
            className="mx-auto block rounded text-[0.875rem] font-bold text-[var(--accent-brand)] hover:underline focus-visible:outline-2 focus-visible:outline-[var(--color-brand-500)]"
          >
            {expanded ? t("auth.register.hideOther") : t("auth.register.otherWays")}
          </button>

          {expanded ? (
            <form
              id="register-form"
              className="mt-3 space-y-3 animate-fade-up"
              onSubmit={(e) => {
                e.preventDefault();
                if (!accepted) {
                  setError(t("auth.register.termsRequired"));
                  return;
                }
                void submitRegister();
              }}
            >
              <input
                type="email"
                className="field rounded-xl"
                placeholder={t("common.email")}
                autoComplete="email"
                aria-label={t("common.email")}
                dir="ltr"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                onBlur={(e) => void checkAutojoin(e.target.value.trim())}
              />

              {autojoin ? (
                <div role="note" className="flex gap-2.5 rounded-lg bg-[#eff6ff] px-3 py-2.5 text-start">
                  <UserPlus size={17} className="mt-0.5 shrink-0 text-[#1d4ed8]" />
                  <div className="text-[0.8125rem] leading-5 text-[#1e3a8a]">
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
                  className="field rounded-xl pe-11"
                  placeholder={t("auth.register.passwordPlaceholder")}
                  autoComplete="new-password"
                  aria-label={t("common.password")}
                  aria-describedby="register-password-hint"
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

              <p id="register-password-hint" aria-live="polite" className="text-[0.75rem] text-[var(--color-danger)] empty:hidden">
                {password.length > 0 && !passwordOk ? t("auth.register.passwordTooShort") : ""}
              </p>

              <button type="submit" disabled={!canSubmit || submitting} className={authSubmitClass(canSubmit)}>
                {submitting ? t("auth.register.submitting") : t("auth.register.submit")}
              </button>
            </form>
          ) : null}
        </>
      )}

      <p className="mt-5 text-center text-[0.875rem] text-[var(--ink-2)]">
        {t("auth.register.haveAccount")}{" "}
        <Link
          href={next ? `/login?next=${encodeURIComponent(next)}` : "/login"}
          className="font-medium text-[var(--accent-brand)] hover:underline"
        >
          {t("auth.register.signIn")}
        </Link>
      </p>
    </AuthShell>
  );
}

function Fallback() {
  const t = useT();
  return <AuthShell heading={t("auth.register.heading")} sub={t("auth.register.sub")}>{null}</AuthShell>;
}

export default function RegisterPage() {
  return (
    <Suspense fallback={<Fallback />}>
      <RegisterForm />
    </Suspense>
  );
}
