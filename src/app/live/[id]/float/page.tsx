"use client";

import { useParams, useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { Expand } from "@/components/icons";
import { LiveAssistant } from "@/components/record/LiveAssistant";
import { Button } from "@/components/ui/Button";
import { Spinner } from "@/components/ui/Spinner";
import { ASSISTANT_WINDOW_READY, assistantWindowPath, openAssistantWindow } from "@/lib/assistant-window";
import { BrandLockup, brand } from "@/lib/brand";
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

export default function FloatingAssistantPage() {
  const params = useParams<{ id: string }>();
  const id = params?.id ?? "";
  const [isWindow, setIsWindow] = useState<boolean | null>(null);
  useEffect(() => {
    setIsWindow(new URL(window.location.href).searchParams.get("window") === "1");
  }, []);

  if (isWindow === null) return <main id="main" className="grid min-h-dvh place-items-center"><Spinner /></main>;
  return isWindow ? <AssistantWindow key={id} id={id} /> : <AssistantLauncher key={id} id={id} />;
}

function AssistantLauncher({ id }: { id: string }) {
  const t = useT();
  const popup = useRef<Window | null>(null);
  const attempted = useRef(false);
  const [opened, setOpened] = useState(false);
  const launch = useCallback(() => {
    if (popup.current && !popup.current.closed) {
      popup.current.focus();
      return;
    }
    popup.current = openAssistantWindow(id);
    setOpened(!!popup.current);
  }, [id]);

  useEffect(() => {
    const onReady = (event: MessageEvent) => {
      if (event.origin !== window.location.origin || event.source !== popup.current || !popup.current) return;
      if (event.data?.type === ASSISTANT_WINDOW_READY && event.data?.sessionId === id) window.close();
    };
    window.addEventListener("message", onReady);
    // Strict Mode must not create a second popup. No meeting streams run in this tab.
    if (!attempted.current) {
      attempted.current = true;
      launch();
    }
    const timer = window.setInterval(() => {
      if (popup.current?.closed) {
        popup.current = null;
        setOpened(false);
      }
    }, 500);
    return () => {
      window.removeEventListener("message", onReady);
      window.clearInterval(timer);
    };
  }, [id, launch]);

  return (
    <main id="main" className="flex min-h-dvh flex-col items-center justify-center gap-5 px-5 text-center">
      <BrandLockup size={44} priority />
      <h1 className="text-lg font-bold text-[var(--ink)]">{t("cap.common.assistantTitle")}</h1>
      {opened ? <p role="status" className="text-sm text-[var(--muted)]">{t("cap.live.floatingOpen")}</p> : null}
      <Button onClick={launch} icon={<Expand size={16} />}>
        {t(opened ? "cap.liveAssistant.focusWindow" : "cap.liveAssistant.openWindow")}
      </Button>
    </main>
  );
}

function AssistantWindow({ id }: { id: string }) {
  const t = useT();
  const router = useRouter();
  const { info, loadError, lines, liveState, live, usable } = useLiveMeeting(id, assistantWindowPath(id));

  useEffect(() => {
    window.opener?.postMessage({ type: ASSISTANT_WINDOW_READY, sessionId: id }, window.location.origin);
  }, [id]);

  useEffect(() => {
    document.title = `${brand.name} | ${info?.title || t("cap.common.assistantTitle")}`;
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
    <main id="main" className="min-h-dvh w-full bg-[var(--surface)]">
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
            window.close();
            // A manually opened browser tab may not be script-closable.
            window.setTimeout(() => router.push(`/meetings/${encodeURIComponent(id)}`), 150);
          }}
        />
      )}
    </main>
  );
}
