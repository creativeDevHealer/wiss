"use client";

import { useSearchParams } from "next/navigation";
import { Suspense, useEffect, useRef, useState } from "react";
import { AuthAlert, AuthShell } from "@/components/auth/AuthShell";
import { Button, ButtonLink } from "@/components/ui/Button";
import { Spinner } from "@/components/ui/Spinner";
import { api, ApiError, useStore } from "@/lib/store";
import { useT } from "@/lib/i18n/client";

/**
 * The application's verification link: /verify?token=… (FR-AUTH-002).
 *
 * Sent when Supabase auto-confirms addresses, so that nothing is processed
 * until the mailbox is proven. Works signed in or not — the link may be opened
 * on a phone while the account is signed in on a laptop.
 */
function VerifyInner() {
  const t = useT();
  const params = useSearchParams();
  const token = params.get("token");
  const { signedIn, ready, refresh } = useStore();
  const [state, setState] = useState<"working" | "ok" | "invalid" | "missing">(token ? "working" : "missing");
  const [resend, setResend] = useState<"idle" | "sending" | "sent" | "failed">("idle");
  // Strict Mode mounts twice in development; a single-use token must be sent once.
  const sent = useRef(false);

  useEffect(() => {
    if (!token || sent.current) return;
    sent.current = true;
    api("/auth/verify", { method: "POST", json: { token } })
      .then(async () => {
        setState("ok");
        await refresh().catch(() => {});
      })
      .catch(() => setState("invalid"));
  }, [token, refresh]);

  async function resendLink() {
    setResend("sending");
    try {
      await api("/auth/verify/resend", { method: "POST", json: {} });
      setResend("sent");
    } catch (err) {
      setResend(err instanceof ApiError && err.code === "rate_limited" ? "sent" : "failed");
    }
  }

  return (
    <AuthShell heading={t("auth.verify.heading")} sub={t("auth.verify.sub")}>
      <div aria-live="polite" className="space-y-4 text-center">
        {state === "working" ? (
          <p role="status" className="flex items-center justify-center gap-2 text-[0.875rem] text-[var(--muted)]">
            <Spinner size={16} label="" />
            {t("auth.verify.verifying")}
          </p>
        ) : state === "ok" ? (
          <>
            <AuthAlert tone="ok">{t("auth.verify.success")}</AuthAlert>
            <ButtonLink href={ready && signedIn ? "/dashboard" : "/login"} size="lg" block>
              {ready && signedIn ? t("auth.verify.successCta") : t("auth.verify.signInCta")}
            </ButtonLink>
          </>
        ) : (
          <>
            <AuthAlert>{state === "missing" ? t("auth.verify.missing") : t("auth.verify.invalid")}</AuthAlert>
            {ready && signedIn ? (
              <Button size="lg" block onClick={() => void resendLink()} disabled={resend !== "idle"}>
                {t("auth.verify.resend")}
              </Button>
            ) : (
              <ButtonLink href="/login" size="lg" block>
                {t("auth.verify.signInCta")}
              </ButtonLink>
            )}
            <p role="status" className="text-[0.8125rem] text-[var(--ink-2)] empty:hidden">
              {resend === "sent" ? t("auth.verifyBanner.sent") : resend === "failed" ? t("auth.verifyBanner.failed") : ""}
            </p>
          </>
        )}
      </div>
    </AuthShell>
  );
}

function Fallback() {
  const t = useT();
  return <AuthShell heading={t("auth.verify.heading")} sub={t("auth.verify.sub")}>{null}</AuthShell>;
}

export default function VerifyPage() {
  return (
    <Suspense fallback={<Fallback />}>
      <VerifyInner />
    </Suspense>
  );
}
