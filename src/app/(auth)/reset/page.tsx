"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { Suspense, useState } from "react";
import { api, ApiError } from "@/lib/store";
import { AuthAlert, AuthShell } from "@/components/auth/AuthShell";
import { Button } from "@/components/ui/Button";
import { useT } from "@/lib/i18n/client";

/**
 * Asks for a reset link. FR-AUTH-004. The link Supabase emails is single use
 * and lives one hour; it returns through /api/v1/auth/callback?flow=recovery
 * to /reset/confirm, which sets the new password. A broken or reused link
 * comes back here with ?error=.
 */
function ResetForm() {
  const t = useT();
  const params = useSearchParams();
  const linkError = params.get("error");
  const [email, setEmail] = useState("");
  const [sent, setSent] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(
    linkError === "other_browser"
      ? t("auth.reset.other_browser")
      : linkError
        ? t("auth.reset.link_invalid")
        : null,
  );

  const valid = /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email.trim());

  async function submitReset() {
    if (!valid || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      // Always reports success, whether or not the address is known: a
      // response that differs would be an account enumeration oracle. §20
      await api("/auth/reset", { method: "POST", json: { email: email.trim() } });
      setSent(true);
    } catch (err) {
      setError(err instanceof ApiError && err.code === "rate_limited" ? t("errors.rate_limited") : t("auth.reset.failed"));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <AuthShell heading={t("auth.reset.heading")} sub={t("auth.reset.sub")}>
      {sent ? (
        <div className="space-y-4 text-center" role="status">
          <p className="text-[0.9375rem] leading-6 text-[var(--ink-2)]">
            {t.rich("auth.reset.sentBody", { email: <bdi className="font-bold">{email.trim()}</bdi> })}
          </p>
          <Link href="/login" className="block text-[0.875rem] font-bold text-[var(--accent-brand)] hover:underline">
            {t("auth.reset.back")}
          </Link>
        </div>
      ) : (
        <form
          className="space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            void submitReset();
          }}
        >
          {error ? <AuthAlert>{error}</AuthAlert> : null}
          <input
            type="email"
            className="field"
            placeholder={t("common.email")}
            aria-label={t("common.email")}
            autoComplete="email"
            dir="ltr"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
          />
          <Button size="lg" block type="submit" disabled={!valid || submitting}>
            {submitting ? t("auth.reset.sending") : t("auth.reset.submit")}
          </Button>
          <Link href="/login" className="block pt-1 text-center text-[0.875rem] text-[var(--muted)] hover:text-[var(--ink)]">
            {t("auth.reset.back")}
          </Link>
        </form>
      )}
    </AuthShell>
  );
}

function Fallback() {
  const t = useT();
  return <AuthShell heading={t("auth.reset.heading")} sub={t("auth.reset.sub")}>{null}</AuthShell>;
}

export default function ResetPage() {
  return (
    <Suspense fallback={<Fallback />}>
      <ResetForm />
    </Suspense>
  );
}
