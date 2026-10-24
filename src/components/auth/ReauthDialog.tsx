"use client";

import { useState } from "react";
import { Modal } from "@/components/ui/Modal";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/primitives";
import { GoogleG } from "@/components/icons/brands";
import { api, ApiError } from "@/lib/store";
import { useT } from "@/lib/i18n/client";

export type ReauthMode = "password" | "code" | "google" | "phone";

/**
 * Proving it is you again, before revoking a session or deleting the account.
 * An account with a second factor confirms with a code (a password sign-in
 * would demote the session to aal1); a password account with its password; a
 * Google-only account by signing in with Google again, which returns to
 * `returnTo`.
 */
export function PhoneReauthButton({ returnTo }: { returnTo: string }) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  async function restart() {
    setBusy(true); setFailed(false);
    try {
      await api("/auth/logout", { method: "POST" });
      const safe = returnTo.startsWith("/") && !returnTo.startsWith("//") && !returnTo.startsWith("/\\") ? returnTo : "/settings?tab=security";
      window.location.assign(`/login?next=${encodeURIComponent(safe)}`);
    } catch { setFailed(true); setBusy(false); }
  }
  return <div className="space-y-2">
    <p className="text-sm text-[var(--ink-2)]">{t.locale === "he" ? "לאישור הפעולה, התחברו שוב עם קוד בסמס וחזרו להגדרות." : "Sign in again with an SMS code, then return to Settings to confirm this action."}</p>
    <Button variant="secondary" disabled={busy} onClick={() => void restart()}>{t.locale === "he" ? "התחברות מחדש בסמס" : "Sign in again with SMS"}</Button>
    {failed && <p role="alert">{t("errors.network")}</p>}
  </div>;
}

export function ReauthDialog({
  open,
  mode,
  returnTo,
  onClose,
  onDone,
}: {
  open: boolean;
  mode: ReauthMode;
  returnTo: string;
  onClose: () => void;
  onDone: () => void;
}) {
  const t = useT();
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!value || busy) return;
    setBusy(true);
    setError(null);
    try {
      await api("/auth/reauth", {
        method: "POST",
        json: mode === "code" ? { code: value } : { password: value },
      });
      setValue("");
      onDone();
    } catch (err) {
      setError(
        err instanceof ApiError && err.code === "rate_limited"
          ? t("errors.rate_limited")
          : mode === "code"
            ? t("auth.reauth.invalidCode")
            : t("auth.reauth.invalidPassword"),
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal open={open} onClose={onClose} title={t("auth.reauth.title")} width="sm">
      {mode === "phone" ? <PhoneReauthButton returnTo={returnTo} /> : mode === "google" ? (
        <div className="space-y-4">
          <p className="text-[0.875rem] leading-6 text-[var(--ink-2)]">{t("auth.reauth.bodyGoogle")}</p>
          {/* A full navigation: the OAuth round trip ends back on returnTo. */}
          <a
            href={`/api/v1/auth/google?reauth=1&next=${encodeURIComponent(returnTo)}`}
            className="flex h-11 w-full items-center justify-center gap-3 rounded-xl border border-[var(--line-strong)] bg-[var(--surface)] text-[0.875rem] font-medium text-[var(--ink)] transition hover:bg-[var(--sunken)] focus-visible:outline-2 focus-visible:outline-[var(--color-brand-500)]"
          >
            <GoogleG size={18} />
            {t("auth.reauth.google")}
          </a>
        </div>
      ) : (
        <form onSubmit={submit} className="space-y-3">
          <p className="text-[0.875rem] leading-6 text-[var(--ink-2)]">
            {mode === "code" ? t("auth.reauth.bodyCode") : t("auth.reauth.bodyPassword")}
          </p>
          {mode === "code" ? (
            <Input
              autoFocus
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={6}
              dir="ltr"
              aria-label={t("auth.mfa.codeLabel")}
              placeholder="000000"
              className="text-center tracking-[0.3em]"
              value={value}
              onChange={(e) => setValue(e.target.value.replace(/\D/g, "").slice(0, 6))}
            />
          ) : (
            <Input
              autoFocus
              type="password"
              autoComplete="current-password"
              aria-label={t("common.password")}
              placeholder={t("common.password")}
              value={value}
              onChange={(e) => setValue(e.target.value)}
            />
          )}
          {error ? (
            <p role="alert" className="text-[0.8125rem] text-[var(--color-danger)]">
              {error}
            </p>
          ) : null}
          <div className="flex justify-end gap-2">
            <Button type="button" variant="ghost" onClick={onClose}>
              {t("common.cancel")}
            </Button>
            <Button type="submit" disabled={busy || (mode === "code" ? value.length !== 6 : !value)}>
              {busy ? t("auth.reauth.verifying") : t("auth.reauth.submit")}
            </Button>
          </div>
        </form>
      )}
    </Modal>
  );
}
