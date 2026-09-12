"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { ShieldTick } from "@/components/icons";
import { Modal } from "@/components/ui/Modal";
import { Button } from "@/components/ui/Button";
import { api, ApiError } from "@/lib/store";
import { useT } from "@/lib/i18n/client";
import { recordingConsentText, RECORDING_CONSENT_VERSION } from "@/lib/recording-consent";

/**
 * The first-use recording consent. FR-CAP-041
 *
 * Every capture surface — join by link, browser recording, upload — calls
 * `ensure()` before it creates a session. The first time, that opens this
 * dialog; the acceptance is recorded on the server (when, which wording), and
 * every later call resolves at once. The server refuses capture with
 * `consent_required` regardless, so a surface that forgot to ask still cannot
 * record without it — `handleError()` turns that refusal into the dialog.
 */

type ConsentState = "unknown" | "loading" | "accepted" | "required" | "error";

export function useRecordingConsent() {
  const [state, setState] = useState<ConsentState>("unknown");
  const [open, setOpen] = useState(false);
  const pending = useRef<((accepted: boolean) => void) | null>(null);
  const stateRef = useRef<ConsentState>("unknown");
  stateRef.current = state;

  const refresh = useCallback(async (): Promise<boolean> => {
    setState("loading");
    try {
      const res = await api<{ accepted: boolean }>("/capture/consent");
      setState(res.accepted ? "accepted" : "required");
      return res.accepted;
    } catch {
      setState("error");
      return false;
    }
  }, []);

  // Not fetched on mount: the join dialog is mounted on every page, closed.
  // ensure() asks the server the first time a capture actually starts.

  const ask = useCallback(
    () =>
      new Promise<boolean>((resolve) => {
        pending.current = resolve;
        setOpen(true);
      }),
    [],
  );

  /** Resolves true once consent is on record, asking for it first when it is not. */
  const ensure = useCallback(async (): Promise<boolean> => {
    if (stateRef.current === "accepted") return true;
    if (stateRef.current !== "required" && (await refresh())) return true;
    return ask();
  }, [refresh, ask]);

  /** For a capture call the server refused with consent_required: ask, and say whether to retry. */
  const handleError = useCallback(
    async (err: unknown): Promise<boolean> => {
      if (!(err instanceof ApiError) || err.code !== "consent_required") return false;
      setState("required");
      return ask();
    },
    [ask],
  );

  const settle = useCallback((accepted: boolean) => {
    setOpen(false);
    if (accepted) setState("accepted");
    pending.current?.(accepted);
    pending.current = null;
  }, []);

  return {
    state,
    ensure,
    handleError,
    dialog: <RecordingConsentDialog open={open} onDone={settle} />,
  };
}

export function RecordingConsentDialog({ open, onDone }: { open: boolean; onDone: (accepted: boolean) => void }) {
  const t = useT();
  const text = recordingConsentText(t.locale);
  const [checked, setChecked] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setChecked(false);
      setError(null);
    }
  }, [open]);

  async function accept() {
    if (!checked || saving) return;
    setSaving(true);
    setError(null);
    try {
      await api("/capture/consent", {
        method: "POST",
        json: { version: RECORDING_CONSENT_VERSION, accepted: true },
      });
      onDone(true);
    } catch (err) {
      setError(
        err instanceof ApiError && err.code === "validation_failed"
          ? t("cap.consent.versionChanged")
          : t("cap.consent.saveFailed"),
      );
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal
      open={open}
      onClose={() => onDone(false)}
      title={text.title}
      footer={
        <>
          <Button size="lg" className="flex-1" onClick={accept} disabled={!checked || saving}>
            {saving ? t("common.saving") : text.accept}
          </Button>
          <Button size="lg" variant="secondary" onClick={() => onDone(false)} disabled={saving}>
            {t("cap.consent.notNow")}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <div className="flex items-start gap-3">
          <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-[var(--tint-brand)] text-[var(--accent-brand)]">
            <ShieldTick size={19} />
          </span>
          <p className="text-[0.9rem] leading-6 text-[var(--ink-2)]">{text.body}</p>
        </div>
        <ul className="list-disc space-y-1.5 ps-5 text-[0.8125rem] leading-5 text-[var(--ink-2)]">
          {text.points.map((p) => (
            <li key={p}>{p}</li>
          ))}
        </ul>
        <label className="flex items-start gap-2.5 rounded-xl border border-[var(--line)] bg-[var(--sunken)] px-3 py-2.5">
          <input
            type="checkbox"
            checked={checked}
            onChange={(e) => setChecked(e.target.checked)}
            className="mt-0.5 size-4 shrink-0 accent-[var(--color-brand-600)]"
          />
          <span className="text-[0.8125rem] font-medium leading-5 text-[var(--ink)]">{text.checkbox}</span>
        </label>
        {error ? (
          <p role="alert" className="text-[0.8125rem] text-[var(--color-danger)]">
            {error}
          </p>
        ) : null}
      </div>
    </Modal>
  );
}
