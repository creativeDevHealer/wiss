"use client";

import { useState } from "react";
import { Button } from "@/components/ui/Button";
import { Modal } from "@/components/ui/Modal";
import { useT } from "@/lib/i18n/client";
import { api, ApiError } from "@/lib/store";

/** Before the bot is in the meeting it is called off (sessions.ts CANCELLABLE). */
const BEFORE_MEETING = ["scheduled", "dispatching", "joining", "waiting_room"];

/**
 * Stops a meeting bot from the meeting page or the live page. FR-CAP-003
 *
 * POST /sessions/:id/cancel does the right thing for the state: before the bot
 * is in, the session is cancelled and nothing is recorded; once it is
 * recording, the bot is asked to leave and what it recorded so far is kept and
 * processed as usual. Either way it is asked for once more in a dialog — a stray
 * press would end someone's recording, and it cannot be resumed.
 *
 * Renders nothing in any other state. The caller decides who may see it (the
 * endpoint refuses a reader anyway).
 */
export function StopBotButton({
  sessionId,
  status,
  onStopped,
}: {
  sessionId: string;
  status: string;
  /** After the request is accepted: re-read the session so the page follows. */
  onStopped?: () => void;
}) {
  const t = useT();
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const recording = status === "capturing";
  if (!recording && !BEFORE_MEETING.includes(status)) return null;

  if (leaving && recording) {
    // The bot has been asked to leave; the status moves on when the provider
    // confirms, usually within seconds.
    return (
      <span role="status" className="shrink-0 text-[0.75rem] font-medium text-[var(--muted)]">
        {t("cap.stopBot.leaving")}
      </span>
    );
  }

  async function stop() {
    setBusy(true);
    setError(null);
    try {
      const res = await api<{ status: string; leaving?: boolean }>(`/sessions/${encodeURIComponent(sessionId)}/cancel`, {
        method: "POST",
        json: {},
      });
      setConfirming(false);
      if (res.leaving) setLeaving(true);
      onStopped?.();
    } catch (err) {
      // 409: it moved on while the dialog was open — already left, or already ended.
      setError(err instanceof ApiError && err.status === 409 ? t("cap.stopBot.tooLate") : t("cap.stopBot.failed"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <Button size="sm" variant="danger" className="shrink-0" onClick={() => setConfirming(true)}>
        {recording ? t("cap.stopBot.stop") : t("cap.stopBot.cancel")}
      </Button>
      <Modal
        open={confirming}
        onClose={() => {
          if (!busy) setConfirming(false);
        }}
        width="sm"
        title={recording ? t("cap.stopBot.confirmStopTitle") : t("cap.stopBot.confirmCancelTitle")}
        footer={
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={() => setConfirming(false)} disabled={busy}>
              {t("cap.stopBot.notNow")}
            </Button>
            <Button variant="danger" onClick={() => void stop()} disabled={busy}>
              {busy ? t("cap.stopBot.stopping") : recording ? t("cap.stopBot.confirmStop") : t("cap.stopBot.confirmCancel")}
            </Button>
          </div>
        }
      >
        <p className="text-[0.875rem] leading-6 text-[var(--ink-2)]">
          {recording ? t("cap.stopBot.confirmStopBody") : t("cap.stopBot.confirmCancelBody")}
        </p>
        {error ? (
          <p role="alert" className="mt-3 rounded-lg bg-[var(--color-danger-soft)] px-3 py-2 text-[0.8125rem] text-[var(--color-danger)]">
            {error}
          </p>
        ) : null}
      </Modal>
    </>
  );
}
