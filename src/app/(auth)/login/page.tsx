"use client";

import Link from "next/link";
import { PhoneAuth } from "@/components/auth/PhoneAuth";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useState } from "react";
import { Eye, EyeOff } from "@/components/icons";
import { AuthAlert, AuthShell, GoogleButton, authSubmitClass } from "@/components/auth/AuthShell";
import { Button } from "@/components/ui/Button";
import { Divider } from "@/components/ui/primitives";
import { useStore, api, ApiError } from "@/lib/store";
import { useT } from "@/lib/i18n/client";
import type { TKey } from "@/lib/i18n/translate";

/** Codes the auth callback redirects here with (api/auth.ts GET_callback). */
const CALLBACK_ERRORS = new Set(["oauth_failed", "link_invalid", "missing_code", "account_link_failed", "account_deleted"]);

/** Same-origin paths only — the value arrives through a redirect. */
function safeNext(raw: string | null): string {
  return raw && raw.startsWith("/") && !raw.startsWith("//") && !raw.startsWith("/\\") ? raw : "/dashboard";
}

function LoginForm() {
  const t = useT();
  const router = useRouter();
  const { refresh } = useStore();
  const params = useSearchParams();

  const callbackError = params.get("error");
  const notice =
    params.get("notice") === "email_confirmed"
      ? t("auth.login.email_confirmed")
      : params.get("deleted") === "1"
        ? t("auth.login.deleted")
        : null;

  const [expanded, setExpanded] = useState(!!notice && params.get("notice") === "email_confirmed");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [reveal, setReveal] = useState(false);
  // The reference's "זכור אותי", ticked. POST /auth/login does not read it yet
  // — the session is kept either way — so it is sent for the server to honour.
  const [remember, setRemember] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(
    callbackError
      ? t(`auth.login.${CALLBACK_ERRORS.has(callbackError) ? callbackError : "oauth_failed"}` as TKey)
      : null,
  );
  // FR-AUTH-002: an unconfirmed address is its own state, not "wrong password".
  const [unverified, setUnverified] = useState<string | null>(null);
  const [resend, setResend] = useState<"idle" | "sending" | "sent" | "failed">("idle");

  const canSubmit = /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email.trim()) && password.length > 0;

  // The guard in middleware.ts round-trips the destination it turned away, so
  // signing in lands where the visitor was going.
  const next = safeNext(params.get("next"));

  async function submitLogin() {
    if (submitting) return;
    setSubmitting(true);
    setError(null);
    setUnverified(null);
    try {
      await api("/auth/login", { method: "POST", json: { email: email.trim(), password, remember } });
      // The store holds server-owned data, so re-read rather than patching a
      // guess into it. Middleware then sends an account that has not finished
      // onboarding there first.
      await refresh();
      router.push(next);
    } catch (err) {
      const code = err instanceof ApiError ? err.code : "network";
      // The password was right and the account has a second factor: the
      // session exists at aal1, and the code step raises it.
      if (code === "mfa_required") {
        router.push(`/mfa?next=${encodeURIComponent(next)}`);
        return;
      }
      if (code === "email_unverified") {
        setUnverified(email.trim());
        return;
      }
      // One message for a wrong password and an unknown address, deliberately
      // (§20): anything more specific is an enumeration oracle.
      setError(
        code === "rate_limited"
          ? t("errors.rate_limited")
          : code === "account_deleted"
            ? t("auth.login.account_deleted")
            : code === "network"
              ? t("errors.network")
              : t("auth.login.badCredentials"),
      );
    } finally {
      setSubmitting(false);
    }
  }

  async function resendLink() {
    if (!unverified) return;
    setResend("sending");
    try {
      await api("/auth/verify/resend", { method: "POST", json: { email: unverified } });
      setResend("sent");
    } catch {
      setResend("failed");
    }
  }

  return (
    <AuthShell heading={t("auth.login.heading")} sub={t("auth.login.sub")}>
      <h2 className="mb-3 text-center text-[1.125rem] font-extrabold text-[#0f172a]">{t("auth.login.title")}</h2>

      {notice ? <AuthAlert tone="ok">{notice}</AuthAlert> : null}
      {error ? <AuthAlert>{error}</AuthAlert> : null}

      {unverified ? (
        <div role="alert" className="mb-4 rounded-lg bg-[#fffbeb] px-3 py-3 text-center">
          <p className="text-[0.875rem] font-bold text-[#92400e]">{t("auth.login.unverifiedTitle")}</p>
          <p className="mt-1 text-[0.8125rem] leading-5 text-[#78350f]">
            {t.rich("auth.login.unverifiedBody", { email: <bdi className="font-bold">{unverified}</bdi> })}
          </p>
          <Button
            size="sm"
            variant="secondary"
            className="mt-2"
            onClick={() => void resendLink()}
            disabled={resend === "sending" || resend === "sent"}
          >
            {resend === "sending" ? t("auth.login.resending") : t("auth.login.resend")}
          </Button>
          <p role="status" aria-live="polite" className="mt-1 text-[0.75rem] text-[#78350f] empty:hidden">
            {resend === "sent" ? t("auth.login.resent") : resend === "failed" ? t("errors.generic") : ""}
          </p>
        </div>
      ) : null}

      <GoogleButton
        label={t("auth.google")}
        onClick={() => {
          window.location.href = "/api/v1/auth/google?next=" + encodeURIComponent(next);
        }}
      />

      <PhoneAuth mode="login" next={next} />

          <div className="my-4">
        <Divider label={t("common.or")} />
      </div>

      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        aria-expanded={expanded}
        aria-controls="login-form"
        className="mx-auto block rounded text-[0.875rem] font-bold text-[var(--accent-brand)] hover:underline focus-visible:outline-2 focus-visible:outline-[var(--color-brand-500)]"
      >
        {expanded ? t("auth.login.hideOther") : t("auth.login.otherWays")}
      </button>

      {expanded ? (
        <form
          id="login-form"
          className="mt-3 space-y-3 animate-fade-up"
          onSubmit={(e) => {
            e.preventDefault();
            if (canSubmit && !submitting) void submitLogin();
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
          />

          <div className="relative">
            <input
              type={reveal ? "text" : "password"}
              className="field rounded-xl pe-11"
              placeholder={t("common.password")}
              autoComplete="current-password"
              aria-label={t("common.password")}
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

          <div className="flex items-center justify-between pt-0.5">
            <label className="flex cursor-pointer items-center gap-2 text-[0.8125rem] text-[var(--ink-2)]">
              <input
                type="checkbox"
                checked={remember}
                onChange={(e) => setRemember(e.target.checked)}
                className="size-4 accent-[var(--color-brand-600)]"
              />
              {t("auth.login.remember")}
            </label>
            <Link href="/reset" className="text-[0.8125rem] font-medium text-[var(--accent-brand)] hover:underline">
              {t("auth.login.forgot")}
            </Link>
          </div>

          <button type="submit" disabled={!canSubmit || submitting} className={authSubmitClass(canSubmit)}>
            {submitting ? t("auth.login.submitting") : t("auth.login.submit")}
          </button>
        </form>
      ) : null}

      <p className="mt-5 text-center text-[0.875rem] text-[var(--ink-2)]">
        {t("auth.login.noAccount")}{" "}
        <Link
          href={params.get("next") ? `/register?next=${encodeURIComponent(next)}` : "/register"}
          className="font-medium text-[var(--accent-brand)] hover:underline"
        >
          {t("auth.login.register")}
        </Link>
      </p>
    </AuthShell>
  );
}

/**
 * useSearchParams opts a page out of prerendering unless it sits under a
 * Suspense boundary. The fallback is the shell without the form, so the cloud
 * ground and lockup still paint on first byte.
 */
function Fallback() {
  const t = useT();
  return <AuthShell heading={t("auth.login.heading")} sub={t("auth.login.sub")}>{null}</AuthShell>;
}

export default function LoginPage() {
  return (
    <Suspense fallback={<Fallback />}>
      <LoginForm />
    </Suspense>
  );
}
