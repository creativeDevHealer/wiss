"use client";

import { useEffect, useId, useState, type FormEvent } from "react";
import { Button } from "@/components/ui/Button";
import { toE164 } from "@/lib/phone";

/** The operator key is kept for this tab only, so a reload does not ask again. */
const KEY_STORAGE = "wiss.ops.cronSecret";

type Outcome = { ok: boolean; status: number; title: string; body: unknown };

/** What each refusal from POST /ops/whatsapp-test usually means, in operator terms. */
const HINTS: Record<string, string> = {
  template_rejected: "Meta has no approved meeting_summary template in Hebrew (he), or it doesn't take exactly 5 variables.",
  invalid_recipient:
    "Meta won't deliver to this number: it isn't on WhatsApp, or the Meta app is in test mode and the number isn't on its allowed list (131030).",
  provider_rejected: "Meta refused the credentials: an expired or temporary token (190) or a missing permission (10).",
  send_failed: "Meta was unavailable or throttling. Try again in a minute.",
  not_configured: "This deployment has no WhatsApp credentials.",
};

export function WhatsappTestForm() {
  const [secret, setSecret] = useState("");
  const [phone, setPhone] = useState("");
  const [sending, setSending] = useState(false);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const secretId = useId();
  const phoneId = useId();

  useEffect(() => {
    try {
      setSecret(sessionStorage.getItem(KEY_STORAGE) ?? "");
    } catch {}
  }, []);

  const e164 = toE164(phone);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!secret || !e164) return;
    setSending(true);
    setOutcome(null);
    try {
      const res = await fetch("/api/v1/ops/whatsapp-test", {
        method: "POST",
        headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
        body: JSON.stringify({ to: e164 }),
      });
      const body = (await res.json().catch(() => null)) as { error?: string; message_id?: string } | null;
      if (res.status === 401) {
        try {
          sessionStorage.removeItem(KEY_STORAGE);
        } catch {}
        setOutcome({ ok: false, status: 401, title: "Wrong operator key.", body });
        return;
      }
      try {
        sessionStorage.setItem(KEY_STORAGE, secret);
      } catch {}
      if (res.ok) {
        setOutcome({ ok: true, status: res.status, title: "Meta accepted the message. It should arrive within seconds.", body });
      } else {
        const hint = body?.error ? HINTS[body.error] : undefined;
        setOutcome({ ok: false, status: res.status, title: hint ?? "The send failed.", body });
      }
    } catch {
      setOutcome({ ok: false, status: 0, title: "Couldn't reach the server.", body: null });
    } finally {
      setSending(false);
    }
  };

  return (
    <form onSubmit={submit} className="mt-6 space-y-4 rounded-2xl border border-[var(--line)] bg-[var(--surface)] p-5">
      <div>
        <label htmlFor={secretId} className="block text-[0.875rem] font-bold text-[var(--ink)]">
          Operator key
        </label>
        <p className="mt-0.5 text-[0.8125rem] text-[var(--muted)]">CRON_SECRET from the Vercel project.</p>
        <input
          id={secretId}
          type="password"
          autoComplete="off"
          value={secret}
          onChange={(e) => setSecret(e.target.value)}
          className="field mt-2 w-full text-start"
        />
      </div>
      <div>
        <label htmlFor={phoneId} className="block text-[0.875rem] font-bold text-[var(--ink)]">
          Phone number
        </label>
        <p className="mt-0.5 text-[0.8125rem] text-[var(--muted)]">
          International (+18312045550) or Israeli local (050-123-4567).
        </p>
        <input
          id={phoneId}
          type="tel"
          inputMode="tel"
          value={phone}
          onChange={(e) => setPhone(e.target.value)}
          aria-invalid={phone !== "" && !e164}
          className="field mt-2 w-full text-start"
          placeholder="+18312045550"
        />
        {phone !== "" && !e164 ? (
          <p className="mt-1 text-[0.8125rem] text-[var(--color-danger)]">That isn&apos;t a valid phone number.</p>
        ) : null}
      </div>
      <Button type="submit" block disabled={sending || !secret || !e164}>
        {sending ? "Sending…" : "Send test message"}
      </Button>

      {outcome ? (
        <div
          role="status"
          className={`rounded-xl border p-3 text-[0.8125rem] ${
            outcome.ok
              ? "border-[color-mix(in_oklab,var(--color-ok)_40%,transparent)]"
              : "border-[color-mix(in_oklab,var(--color-danger)_40%,transparent)]"
          }`}
        >
          <p className={`font-bold ${outcome.ok ? "text-[var(--ink)]" : "text-[var(--color-danger)]"}`}>
            {outcome.status ? `${outcome.status} · ` : ""}
            {outcome.title}
          </p>
          {outcome.body ? (
            <pre className="mt-2 overflow-x-auto whitespace-pre-wrap break-all text-[0.75rem] text-[var(--muted)]">
              {JSON.stringify(outcome.body, null, 2)}
            </pre>
          ) : null}
        </div>
      ) : null}
    </form>
  );
}
