"use client";

import { useParams, useRouter } from "next/navigation";
import { useEffect } from "react";
import { LiveAssistant } from "@/components/record/LiveAssistant";
import { Spinner } from "@/components/ui/Spinner";
import { useT } from "@/lib/i18n/client";
import { useLiveMeeting } from "@/lib/useLiveMeeting";

/**
 * /live/[id]/float — the live assistant alone, sized for a small popup.
 *
 * Linked directly from the bot's admission chat message, or opened by
 * /live/[id] in browsers without Document Picture-in-Picture, where
 * the floating window cannot stay on top and so is an ordinary popup placed
 * beside the meeting. It reads the meeting through the same hook as the live
 * page and runs the one assistant while it is open; the live page holds its own
 * back until this window closes.
 */

const FLOAT_SIZE = { width: 400, height: 640 };

export default function FloatingAssistantPage() {
  const t = useT();
  const router = useRouter();
  const params = useParams<{ id: string }>();
  const id = params?.id ?? "";
  const { info, loadError, lines, liveState, live, usable } = useLiveMeeting(id, `/live/${id}/float`);

  useEffect(() => {
    const url = new URL(window.location.href);
    if (url.searchParams.get("window") === "1") return;

    url.searchParams.set("window", "1");
    const opened = window.open(
      url.href,
      `wiss-assistant-${id}`,
      `popup,width=${FLOAT_SIZE.width},height=${FLOAT_SIZE.height},resizable=yes,scrollbars=no`,
    );

    if (opened) {
      window.close();
    }
  }, [id]);

  useEffect(() => {
    document.title = info?.title || t("cap.common.assistantTitle");
  }, [info?.title, t]);

  // The meeting ended, or the assistant cannot run here: say why, once.
  const message =
    loadError === "not_found"
      ? t("cap.common.notFound")
      : loadError === "error" && !info
        ? t("cap.live.loadFailed")
        : info && !live
          ? t("cap.live.ended")
          : info && !info.can_write
            ? t("cap.common.ownersOnly")
            : info && !usable
              ? t("cap.live.notInPlan")
              : null;

  return (
    <main id="main" className="mx-auto min-h-dvh w-full max-w-md bg-[var(--surface)]">
      {message ? (
        <p role="status" className="p-5 text-[0.875rem] leading-6 text-[var(--ink-2)]">
          {message}
        </p>
      ) : !info ? (
        <p role="status" className="flex items-center gap-2 p-5 text-[0.8125rem] text-[var(--muted)]">
          <Spinner size={12} /> {t("cap.liveAssistant.connectingAssistant")}
        </p>
      ) : (
        <LiveAssistant
          sessionId={id}
          lines={lines}
          liveState={liveState}
          floating
          showTranscript
          onClose={() => {
            if (window.opener) window.close();
            else router.push(`/meetings/${encodeURIComponent(id)}`);
          }}
        />
      )}
    </main>
  );
}
