"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/Button";
import { api, ApiError } from "@/lib/store";
import { useT } from "@/lib/i18n/client";

/**
 * TOTP enrolment, then the ten recovery codes — shown once. §20, FR-AUTH-005.
 *
 * Used by Settings → Security and by /mfa after a recovery-code sign-in, which
 * removed the old authenticator and asks for a new one straight away.
 */
export function MfaEnrollment({
  email,
  autoStart = false,
  onEnrolled,
  onCancel,
}: {
  email: string;
  autoStart?: boolean;
  onEnrolled: () => void;
  onCancel?: () => void;
}) {
  const t = useT();
  const [enroll, setEnroll] = useState<{ factor_id: string; qr_code: string; secret: string } | null>(null);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [codes, setCodes] = useState<string[] | null>(null);
  const started = useRef(false);

  const start = useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      setEnroll(
        await api<{ factor_id: string; qr_code: string; secret: string }>("/auth/mfa/enroll", {
          method: "POST",
          json: {},
        }),
      );
      setCode("");
    } catch (err) {
      setError(
        err instanceof ApiError && err.code === "not_configured"
          ? t("security.mfa.notConfigured")
          : t("security.mfa.startFailed"),
      );
    } finally {
      setBusy(false);
    }
  }, [t]);

  useEffect(() => {
    if (autoStart && !started.current) {
      started.current = true;
      void start();
    }
  }, [autoStart, start]);

  async function confirm(e: React.FormEvent) {
    e.preventDefault();
    if (!enroll || code.length !== 6 || busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await api<{ recovery_codes?: string[] }>("/auth/mfa/verify", {
        method: "POST",
        json: { factor_id: enroll.factor_id, code },
      });
      setEnroll(null);
      if (res.recovery_codes?.length) setCodes(res.recovery_codes);
      else onEnrolled();
    } catch (err) {
      setCode("");
      setError(err instanceof ApiError && err.code === "rate_limited" ? t("errors.rate_limited") : t("security.mfa.invalidCode"));
    } finally {
      setBusy(false);
    }
  }

  if (codes) return <RecoveryCodes codes={codes} email={email} onDone={onEnrolled} />;

  return (
    <div className="space-y-3">
      {enroll ? (
        <>
          <p className="text-[0.8125rem] leading-6 text-[var(--ink-2)]">{t("security.mfa.step1")}</p>
          <div className="flex flex-wrap items-center gap-4">
            {/* A data: SVG from Supabase; next/image adds nothing for it. */}
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src={enroll.qr_code}
              alt={t("security.mfa.qrAlt")}
              width={168}
              height={168}
              className="rounded-lg bg-white p-2"
            />
            <p className="min-w-0 flex-1 text-[0.75rem] leading-5 text-[var(--muted)]">
              {t("security.mfa.cantScan")}
              <br />
              <code dir="ltr" className="select-all break-all font-mono text-[0.8125rem] text-[var(--ink)]">
                {enroll.secret}
              </code>
            </p>
          </div>
          <p className="text-[0.8125rem] leading-6 text-[var(--ink-2)]">{t("security.mfa.step2")}</p>
          <form className="flex flex-wrap items-center gap-2" onSubmit={confirm}>
            <input
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={6}
              dir="ltr"
              value={code}
              onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))}
              aria-label={t("auth.mfa.codeLabel")}
              placeholder="000000"
              className="field h-10 w-36 text-center tracking-[0.3em]"
            />
            <Button size="sm" type="submit" disabled={code.length !== 6 || busy}>
              {busy ? t("security.mfa.verifying") : t("security.mfa.confirm")}
            </Button>
            {onCancel ? (
              <Button size="sm" variant="ghost" type="button" onClick={onCancel}>
                {t("common.cancel")}
              </Button>
            ) : null}
          </form>
        </>
      ) : autoStart ? (
        busy ? (
          <p role="status" className="text-[0.8125rem] text-[var(--muted)]">
            {t("security.mfa.preparing")}
          </p>
        ) : null
      ) : (
        <Button size="sm" onClick={() => void start()} disabled={busy}>
          {busy ? t("security.mfa.preparing") : t("security.mfa.enable")}
        </Button>
      )}
      {error ? (
        <div className="space-y-2">
          <p role="alert" className="text-[0.8125rem] text-[var(--color-danger)]">
            {error}
          </p>
          {autoStart && !enroll ? (
            <Button size="sm" variant="secondary" onClick={() => void start()}>
              {t("common.retry")}
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/** The ten codes, once: copy, download, and an explicit "saved". */
export function RecoveryCodes({ codes, email, onDone }: { codes: string[]; email: string; onDone: () => void }) {
  const t = useT();
  const [copied, setCopied] = useState(false);
  const text = `${t("security.recovery.fileHeader", { email })}\n\n${codes.join("\n")}\n`;

  async function copy() {
    try {
      await navigator.clipboard.writeText(codes.join("\n"));
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(false);
    }
  }

  function download() {
    const url = URL.createObjectURL(new Blob([text], { type: "text/plain;charset=utf-8" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = "recovery-codes.txt";
    a.click();
    URL.revokeObjectURL(url);
  }

  return (
    <div className="space-y-3">
      <p className="rounded-xl bg-[var(--color-warn-soft)] px-3 py-2 text-[0.8125rem] leading-5 text-[var(--ink)]">
        {t("security.recovery.shownOnce")}
      </p>
      <ul
        aria-label={t("security.recovery.listLabel")}
        dir="ltr"
        className="grid grid-cols-2 gap-x-6 gap-y-1.5 rounded-xl border border-[var(--line)] bg-[var(--sunken)] px-4 py-3 font-mono text-[0.875rem] text-[var(--ink)] sm:grid-cols-2"
      >
        {codes.map((c) => (
          <li key={c} className="select-all">
            {c}
          </li>
        ))}
      </ul>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="secondary" onClick={() => void copy()}>
          {copied ? t("security.recovery.copied") : t("security.recovery.copy")}
        </Button>
        <Button size="sm" variant="secondary" onClick={download}>
          {t("security.recovery.download")}
        </Button>
        <Button size="sm" onClick={onDone}>
          {t("security.recovery.done")}
        </Button>
      </div>
      <span role="status" aria-live="polite" className="sr-only">
        {copied ? t("security.recovery.copied") : ""}
      </span>
    </div>
  );
}
