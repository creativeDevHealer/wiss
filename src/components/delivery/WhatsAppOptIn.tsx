"use client";

import { useId, useState } from "react";
import { WA_NUMBER } from "@/components/modals/shared";
import { Button } from "@/components/ui/Button";
import { brand } from "@/lib/brand";
import { useT } from "@/lib/i18n/client";
import { formatPhone, isIsraeliMobile, toE164 } from "@/lib/phone";
import { api, ApiError } from "@/lib/store";

/**
 * WhatsApp opt-in. FR-DLV-021, FR-INT-021.
 *
 * The number is normalised with lib/phone.ts as it is typed — the same
 * function the server uses — so "050-123-4567" is accepted and shown back as
 * the number it will be stored as. The previous form's placeholder was itself
 * a number the server rejected. Consent is an explicit, unticked checkbox; the
 * server records it with a timestamp and the number as the per-number proof.
 */

/** The business number summaries come from; one definition, in modals/shared. */
export const WA_BUSINESS_NUMBER = WA_NUMBER;

export interface OptInResult {
  phone_masked: string;
  consented_at: string;
}

export function WhatsAppOptIn({
  surface,
  available = true,
  unavailableReason,
  onDone,
  onCancel,
}: {
  /** Recorded with the consent as evidence of where it was given. */
  surface: string;
  /** False when the deployment cannot send WhatsApp, or the plan excludes it. */
  available?: boolean;
  unavailableReason?: string;
  onDone: (result: OptInResult) => void;
  onCancel?: () => void;
}) {
  const t = useT();
  const id = useId();
  const [phone, setPhone] = useState("");
  const [touched, setTouched] = useState(false);
  const [consent, setConsent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const e164 = toE164(phone);
  const invalid = touched && phone.trim() !== "" && !e164;
  const landline = !!e164 && e164.startsWith("+972") && !isIsraeliMobile(e164);

  async function submit() {
    setTouched(true);
    if (!e164 || !consent) return;
    setBusy(true);
    setError(null);
    try {
      const result = await api<OptInResult>("/delivery/whatsapp", {
        method: "POST",
        json: { phone: e164, consent: true, surface },
      });
      onDone(result);
    } catch (err) {
      const code = err instanceof ApiError ? (typeof err.meta.code === "string" ? err.meta.code : err.code) : "network";
      setError(
        code === "not_configured"
          ? t("cap.whatsapp.errors.notConfigured")
          : code === "plan_required"
            ? t("cap.whatsapp.errors.plan")
            : code === "phone_invalid"
              ? t("cap.whatsapp.errors.invalid")
              : t("cap.whatsapp.errors.failed"),
      );
    } finally {
      setBusy(false);
    }
  }

  if (!available) {
    return (
      <p className="rounded-xl bg-[var(--sunken)] p-3 text-[0.8125rem] leading-5 text-[var(--ink-2)]">
        {unavailableReason ?? t("cap.whatsapp.unavailable")}
      </p>
    );
  }

  return (
    <div className="space-y-3">
      <div className="space-y-1.5">
        <label htmlFor={`${id}-phone`} className="block text-[0.8125rem] font-medium text-[var(--ink-2)]">
          {t.rich("cap.whatsapp.phoneLabel", { whatsapp: <bdi>WhatsApp</bdi> })}
        </label>
        <input
          id={`${id}-phone`}
          className="field field-outline"
          inputMode="tel"
          autoComplete="tel"
          dir="ltr"
          placeholder="050-123-4567"
          value={phone}
          onChange={(e) => setPhone(e.target.value)}
          onBlur={() => setTouched(true)}
          aria-invalid={invalid || undefined}
          aria-describedby={`${id}-hint`}
        />
        <p id={`${id}-hint`} aria-live="polite" className="text-[0.75rem] leading-5">
          {invalid ? (
            <span className="text-[var(--color-danger)]">
              {t.rich("cap.whatsapp.invalidHint", { a: <bdi>050-1234567</bdi>, b: <bdi>+972501234567</bdi> })}
            </span>
          ) : e164 ? (
            <span className="text-[var(--muted)]">
              {t.rich("cap.whatsapp.savedAs", { e164: <bdi dir="ltr">{e164}</bdi>, pretty: <bdi>{formatPhone(e164)}</bdi> })}
              {landline ? t("cap.whatsapp.landline") : ""}
            </span>
          ) : (
            <span className="text-[var(--muted)]">{t("cap.whatsapp.hint")}</span>
          )}
        </p>
      </div>

      {/* FR-INT-021: this checkbox event, its time and the number are the opt-in record. */}
      <label className="flex items-start gap-2.5 text-[0.75rem] leading-5 text-[var(--ink-2)]">
        <input
          type="checkbox"
          checked={consent}
          onChange={(e) => setConsent(e.target.checked)}
          className="mt-0.5 size-4 shrink-0 accent-[var(--color-brand-600)]"
        />
        <span>
          {t.rich("cap.whatsapp.consent", {
            whatsapp: <bdi>WhatsApp</bdi>,
            brand: <bdi>{brand.name}</bdi>,
            number: <bdi>{WA_BUSINESS_NUMBER}</bdi>,
            stop: <strong>STOP</strong>,
            // The Hebrew opt-out word the inbound matcher also accepts (optout.ts).
            stopHe: <strong>{t("cap.whatsapp.stopHe")}</strong>,
          })}
        </span>
      </label>

      {error ? (
        <p role="alert" className="text-[0.8125rem] text-[var(--color-danger)]">
          {error}
        </p>
      ) : null}

      <div className="flex flex-wrap gap-2">
        <Button size="sm" onClick={() => void submit()} disabled={busy || !e164 || !consent}>
          {busy ? t("cap.common.busySaving") : t("cap.whatsapp.enable")}
        </Button>
        {onCancel ? (
          <Button size="sm" variant="secondary" onClick={onCancel} disabled={busy}>
            {t("common.cancel")}
          </Button>
        ) : null}
      </div>
    </div>
  );
}
