"use client";

import { useId, useState, type FormEvent } from "react";
import { Button } from "@/components/ui/Button";
import { useT } from "@/lib/i18n/client";
import { toE164 } from "@/lib/phone";
import { api, ApiError } from "@/lib/store";

/**
 * The public phone-number deletion form. FR-INT-022, contract C12.
 *
 * POST /api/v1/public/phone-deletion {phone} — public and rate-limited. The
 * confirmation deliberately says the same thing whether or not the number was
 * known: a form that answered "not found" would tell anyone who is and is not
 * a customer.
 */
export function PhoneDeletionForm({ privacyEmail }: { privacyEmail: string }) {
  const t = useT();
  const [phone, setPhone] = useState("");
  const [state, setState] = useState<"idle" | "sending" | "done" | "error">("idle");
  const [message, setMessage] = useState<string | null>(null);
  const [invalid, setInvalid] = useState(false);
  const inputId = useId();
  const hintId = useId();

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const e164 = toE164(phone);
    if (!e164) {
      setInvalid(true);
      setState("error");
      setMessage(t("plat.dataDeletion.form.invalid"));
      return;
    }
    setInvalid(false);
    setState("sending");
    setMessage(null);
    try {
      await api("/public/phone-deletion", { method: "POST", json: { phone: e164 } });
      setState("done");
      setMessage(t("plat.dataDeletion.form.done"));
      setPhone("");
    } catch (err) {
      setState("error");
      if (err instanceof ApiError && err.status === 429) {
        setMessage(t("plat.dataDeletion.form.rateLimited"));
      } else if (err instanceof ApiError && err.status === 422) {
        setInvalid(true);
        setMessage(t("plat.dataDeletion.form.rejected"));
      } else {
        setMessage(t("plat.dataDeletion.form.failed", { email: privacyEmail }));
      }
    }
  };

  return (
    <form onSubmit={submit} noValidate className="my-4 rounded-2xl border border-[var(--line)] bg-[var(--surface)] p-5">
      <label htmlFor={inputId} className="block text-[0.875rem] font-bold text-[var(--ink)]">
        {t("plat.dataDeletion.form.label")}
      </label>
      <p id={hintId} className="mt-0.5 text-[0.8125rem] text-[var(--muted)]">
        {t("plat.dataDeletion.form.hint")}
      </p>
      <div className="mt-2 flex flex-wrap gap-2">
        <input
          id={inputId}
          type="tel"
          inputMode="tel"
          autoComplete="tel"
          dir="ltr"
          value={phone}
          onChange={(e) => {
            setPhone(e.target.value);
            if (invalid) setInvalid(false);
          }}
          aria-describedby={hintId}
          aria-invalid={invalid}
          required
          className="field max-w-xs text-start"
          placeholder="050-123-4567"
        />
        <Button type="submit" disabled={state === "sending" || !phone.trim()}>
          {state === "sending" ? t("plat.dataDeletion.form.sending") : t("plat.dataDeletion.form.submit")}
        </Button>
      </div>
      <div aria-live="polite" role="status" className="mt-3 min-h-5 text-[0.8125rem]">
        {message ? (
          <span className={state === "done" ? "text-[var(--color-ok)]" : "text-[var(--color-danger)]"}>{message}</span>
        ) : null}
      </div>
    </form>
  );
}
