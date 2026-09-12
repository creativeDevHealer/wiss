"use client";

import { useSearchParams } from "next/navigation";
import { Suspense, useEffect, useState } from "react";
import { AuthAlert, AuthShell } from "@/components/auth/AuthShell";
import { MfaEnrollment } from "@/components/auth/MfaEnrollment";
import { Button } from "@/components/ui/Button";
import { api, ApiError, useStore } from "@/lib/store";
import { useT } from "@/lib/i18n/client";

/**
 * The second step of signing in. §20, NFR-032, FR-AUTH-005.
 *
 * Reached three ways: from the login form, from middleware (a page request on
 * an aal1 session for an account with a factor), and from api() when the API
 * answers mfa_required — which is how a Google sign-in arrives here.
 *
 * A lost phone is handled here too: a recovery code signs the person in,
 * removes the old authenticator, and offers to enrol a new one on the spot.
 */
function MfaForm() {
  const t = useT();
  const params = useSearchParams();
  const { refresh, user } = useStore();
  // Same-origin paths only: the value arrives through a redirect.
  const requested = params.get("next");
  const next =
    requested && requested.startsWith("/") && !requested.startsWith("//") && !requested.startsWith("/mfa")
      ? requested
      : "/dashboard";

  const [factorId, setFactorId] = useState<string | null>(null);
  const [recoveryAvailable, setRecoveryAvailable] = useState(true);
  const [mode, setMode] = useState<"code" | "recovery" | "recovered" | "enrol">("code");
  const [code, setCode] = useState("");
  const [recoveryCode, setRecoveryCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    api<{ enabled: boolean; factors: { id: string }[]; current_level: string | null; recovery_available?: boolean }>(
      "/auth/mfa",
    )
      .then((r) => {
        if (cancelled) return;
        // Nothing to verify — no factor, or this session already used it.
        if (!r.enabled || r.current_level === "aal2") {
          window.location.replace(next);
          return;
        }
        setFactorId(r.factors[0]?.id ?? null);
        setRecoveryAvailable(r.recovery_available !== false);
      })
      .catch((err) => {
        if (cancelled) return;
        if (err instanceof ApiError && err.status === 401) window.location.replace("/login");
        else setError(t("auth.mfa.loadFailed"));
      });
    return () => {
      cancelled = true;
    };
  }, [next, t]);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!factorId || busy || !/^\d{6}$/.test(code)) return;
    setBusy(true);
    setError(null);
    try {
      await api("/auth/mfa/verify", { method: "POST", json: { factor_id: factorId, code } });
      // A full load rather than a client push: the store re-reads /me on the
      // raised session instead of holding state from the aal1 one.
      window.location.replace(next);
    } catch (err) {
      setCode("");
      setError(err instanceof ApiError && err.code === "rate_limited" ? t("errors.rate_limited") : t("auth.mfa.invalidCode"));
      setBusy(false);
    }
  }

  async function recover(e: React.FormEvent) {
    e.preventDefault();
    if (busy || recoveryCode.replace(/[^0-9a-z]/gi, "").length < 10) return;
    setBusy(true);
    setError(null);
    try {
      await api("/auth/mfa/recover", { method: "POST", json: { code: recoveryCode } });
      await refresh().catch(() => {});
      setMode("recovered");
    } catch (err) {
      const c = err instanceof ApiError ? err.code : "network";
      setError(
        c === "rate_limited"
          ? t("errors.rate_limited")
          : c === "not_configured"
            ? t("auth.mfa.recoveryUnavailable")
            : t("auth.mfa.recoveryInvalid"),
      );
    } finally {
      setBusy(false);
    }
  }

  async function signOut() {
    await api("/auth/logout", { method: "POST", json: {} }).catch(() => {});
    window.location.replace("/login");
  }

  const heading = mode === "recovery" ? t("auth.mfa.recoveryHeading") : mode === "recovered" || mode === "enrol" ? t("auth.mfa.recoveredTitle") : t("auth.mfa.heading");
  const sub = mode === "recovery" ? t("auth.mfa.recoveryHint") : mode === "code" ? t("auth.mfa.sub") : "";

  return (
    <AuthShell heading={heading} sub={sub}>
      {error ? <AuthAlert>{error}</AuthAlert> : null}

      {mode === "code" ? (
        <form className="space-y-3" onSubmit={submit}>
          <input
            autoFocus
            inputMode="numeric"
            autoComplete="one-time-code"
            maxLength={6}
            dir="ltr"
            className="field text-center text-[1.25rem] tracking-[0.5em]"
            placeholder="000000"
            aria-label={t("auth.mfa.codeLabel")}
            value={code}
            disabled={!factorId}
            onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))}
          />
          <Button size="lg" block type="submit" disabled={code.length !== 6 || busy || !factorId}>
            {busy ? t("auth.mfa.verifying") : t("auth.mfa.submit")}
          </Button>
          {recoveryAvailable ? (
            <button
              type="button"
              onClick={() => {
                setMode("recovery");
                setError(null);
              }}
              className="mx-auto block text-[0.8125rem] font-medium text-[var(--accent-brand)] hover:underline"
            >
              {t("auth.mfa.useRecovery")}
            </button>
          ) : null}
        </form>
      ) : mode === "recovery" ? (
        <form className="space-y-3" onSubmit={recover}>
          <input
            autoFocus
            autoComplete="off"
            spellCheck={false}
            dir="ltr"
            className="field text-center font-mono text-[1.0625rem] uppercase tracking-[0.2em]"
            placeholder="XXXXX-XXXXX"
            aria-label={t("auth.mfa.recoveryLabel")}
            value={recoveryCode}
            onChange={(e) => setRecoveryCode(e.target.value.slice(0, 20))}
          />
          <Button size="lg" block type="submit" disabled={busy || recoveryCode.replace(/[^0-9a-z]/gi, "").length < 10}>
            {busy ? t("auth.mfa.verifying") : t("auth.mfa.recoverySubmit")}
          </Button>
          <button
            type="button"
            onClick={() => {
              setMode("code");
              setError(null);
            }}
            className="mx-auto block text-[0.8125rem] font-medium text-[var(--accent-brand)] hover:underline"
          >
            {t("auth.mfa.backToCode")}
          </button>
        </form>
      ) : mode === "recovered" ? (
        <div className="space-y-4">
          <p className="text-[0.875rem] leading-6 text-[var(--ink-2)]">{t("auth.mfa.recoveredBody")}</p>
          <div className="flex flex-col gap-2">
            <Button size="lg" block onClick={() => setMode("enrol")}>
              {t("auth.mfa.setupNow")}
            </Button>
            <Button size="lg" block variant="ghost" onClick={() => window.location.replace(next)}>
              {t("common.later")}
            </Button>
          </div>
        </div>
      ) : (
        <MfaEnrollment email={user.email} autoStart onEnrolled={() => window.location.replace(next)} />
      )}

      <p className="mt-5 text-center text-[0.8125rem] leading-6 text-[var(--ink-2)]">
        {mode === "code" || mode === "recovery" ? (
          <>
            {t("auth.mfa.noAccess")}
            <br />
          </>
        ) : null}
        <button
          type="button"
          onClick={() => void signOut()}
          className="font-bold text-[var(--accent-brand)] hover:underline"
        >
          {t("auth.mfa.otherAccount")}
        </button>
      </p>
    </AuthShell>
  );
}

function Fallback() {
  const t = useT();
  return <AuthShell heading={t("auth.mfa.heading")} sub={t("auth.mfa.sub")}>{null}</AuthShell>;
}

export default function MfaPage() {
  return (
    <Suspense fallback={<Fallback />}>
      <MfaForm />
    </Suspense>
  );
}
