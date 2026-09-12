"use client";

import { useState } from "react";
import { Mail } from "@/components/icons";
import { Button } from "@/components/ui/Button";
import { api, ApiError } from "@/lib/store";
import { useT } from "@/lib/i18n/client";

/**
 * FR-AUTH-002: an unproven address, said plainly, with a way to fix it.
 * Nothing is processed for an unverified account (requireVerifiedEmail, C3),
 * so every surface that starts a meeting should be able to show this.
 */
export function VerifyEmailBanner({
  email,
  onVerified,
  className = "",
}: {
  email: string;
  onVerified?: () => void;
  className?: string;
}) {
  const t = useT();
  const [state, setState] = useState<"idle" | "sending" | "sent" | "wait" | "verified" | "failed">("idle");

  async function resend() {
    setState("sending");
    try {
      const r = await api<{ already_verified?: boolean; sent?: boolean }>("/auth/verify/resend", {
        method: "POST",
        json: {},
      });
      if (r.already_verified) {
        setState("verified");
        onVerified?.();
      } else {
        setState(r.sent === false ? "wait" : "sent");
      }
    } catch (err) {
      setState(err instanceof ApiError && err.code === "rate_limited" ? "wait" : "failed");
    }
  }

  if (state === "verified") return null;

  return (
    <div
      className={`flex flex-wrap items-center gap-3 rounded-2xl border border-[color-mix(in_oklab,var(--color-warn)_40%,transparent)] bg-[var(--color-warn-soft)] px-4 py-3 ${className}`}
    >
      <Mail size={18} className="shrink-0 text-[var(--color-warn)]" />
      <p className="min-w-0 flex-1 text-[0.8125rem] leading-5 text-[var(--ink)]">
        {t.rich("auth.verifyBanner.text", { email: <bdi className="font-bold">{email}</bdi> })}
      </p>
      <Button size="sm" variant="secondary" onClick={() => void resend()} disabled={state === "sending"}>
        {state === "sending" ? t("auth.verifyBanner.sending") : t("auth.verifyBanner.resend")}
      </Button>
      <p role="status" aria-live="polite" className="w-full text-[0.75rem] text-[var(--ink-2)] empty:hidden">
        {state === "sent"
          ? t("auth.verifyBanner.sent")
          : state === "wait"
            ? t("auth.verifyBanner.wait")
            : state === "failed"
              ? t("auth.verifyBanner.failed")
              : ""}
      </p>
    </div>
  );
}
