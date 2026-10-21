"use client";

import { useParams, useRouter, useSearchParams } from "next/navigation";
import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { LiveAssistant } from "@/components/record/LiveAssistant";
import { Spinner } from "@/components/ui/Spinner";
import { ASSISTANT_WINDOW_READY, ASSISTANT_WINDOW_SIZE, assistantWindowPath, openAssistantWindow, reportAssistantWindowAttempt } from "@/lib/assistant-window";
import { BrandLockup, brand } from "@/lib/brand";
import { useT } from "@/lib/i18n/client";
import { useLiveMeeting } from "@/lib/useLiveMeeting";
import { useStore } from "@/lib/store";
import { useFloatingWindow } from "@/lib/useFloatingWindow";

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
  return (
    <Suspense fallback={<main id="main" className="grid min-h-dvh place-items-center"><Spinner /></main>}>
      <FloatingAssistantRoute />
    </Suspense>
  );
}

function FloatingAssistantRoute() {
  const params = useParams<{ id: string }>();
  const search = useSearchParams();
  const id = params?.id ?? "";
  const isWindow = search.get("window") === "1";
  return isWindow ? <AssistantWindow key={id} id={id} standalone /> : <AssistantEntry key={id} id={id} />;
}

function AssistantEntry({ id }: { id: string }) {
  const t = useT();
  const popup = useRef<Window | null>(null);
  const attempted = useRef(false);
  const launching = useRef(false);
  const retryOnReturn = useRef(false);
  const [host, setHost] = useState<HTMLDivElement | null>(null);
  const floating = useFloatingWindow();
  const [popupOpened, setPopupOpened] = useState(false);
  const [popupReady, setPopupReady] = useState(false);
  const [settled, setSettled] = useState(false);
  const [failed, setFailed] = useState(false);
  const opened = popupOpened || !!floating.win;
  useEffect(() => setHost(document.createElement("div")), []);
  // Move the same portal between the tab and PiP without losing suggestions.
  const dock = useCallback((el: HTMLDivElement | null) => {
    if (el && host) el.append(host);
  }, [host]);
  const launchPopup = useCallback((onError?: (error: unknown) => void) => {
    if (popup.current && !popup.current.closed) {
      try {
        popup.current.focus();
        return true;
      } catch {
        popup.current = null;
      }
    }
    popup.current = openAssistantWindow(id, onError);
    retryOnReturn.current = !popup.current;
    setPopupOpened(!!popup.current);
    setFailed(!popup.current);
    return !!popup.current;
  }, [id]);

  async function launch() {
    if (launching.current) return;
    setFailed(false);
    if (popup.current && !popup.current.closed) {
      setFailed(!launchPopup());
      return;
    }
    launching.current = true;
    retryOnReturn.current = false;
    try {
      // PiP must be requested directly from the click, before any awaited work.
      // It is not an ordinary popup, so Chrome's popup blocker does not govern it.
      if (floating.supported && host) {
        try {
          const win = await floating.open({
            ...ASSISTANT_WINDOW_SIZE,
            title: `${brand.name} | ${t("cap.common.assistantTitle")}`,
            content: host,
          });
          if (win) return;
        } catch {
          // Browser policy can deny PiP too; keep the ordinary popup fallback.
        }
      }
      setFailed(!launchPopup());
    } finally {
      launching.current = false;
    }
  }

  useEffect(() => {
    const onReady = (event: MessageEvent) => {
      if (event.origin !== window.location.origin || event.source !== popup.current || !popup.current) return;
      if (event.data?.type === ASSISTANT_WINDOW_READY && event.data?.sessionId === id) {
        setPopupReady(true);
        // Focus again after navigation: the initial about:blank focus may be lost
        // when a native meeting app sends the link to the browser.
        try { popup.current.focus(); } catch { /* Browser controls focus. */ }
        window.close();
      }
    };
    window.addEventListener("message", onReady);
    // Attempt once on mount, including under Strict Mode.
    if (!attempted.current) {
      attempted.current = true;
      // Read before the attempt: opening a window consumes the activation.
      const activation = navigator.userActivation?.isActive ?? null;
      const beenActive = navigator.userActivation?.hasBeenActive ?? null;
      let error: unknown = null;
      const opened = launchPopup((e) => { error = e; });
      if (!opened) reportAssistantWindowAttempt(id, { stage: "auto", opened, error, activation, beenActive });
      setSettled(true);
    }
    // Chrome has no popup-permission change event. Retry a refused launch when
    // the user returns from site settings, never on a timer or after closing it.
    let away = document.hidden;
    const onBlur = () => { away = true; };
    const onReturn = () => {
      if (!away || document.hidden) return;
      away = false;
      if (retryOnReturn.current && !launching.current) {
        const opened = launchPopup();
        reportAssistantWindowAttempt(id, { stage: "return", opened, error: null, activation: null, beenActive: null });
      }
    };
    const onVisibility = () => {
      if (document.hidden) onBlur();
      else onReturn();
    };
    window.addEventListener("blur", onBlur);
    window.addEventListener("focus", onReturn);
    document.addEventListener("visibilitychange", onVisibility);
    const timer = window.setInterval(() => {
      if (popup.current?.closed) {
        popup.current = null;
        setPopupOpened(false);
        setPopupReady(false);
      }
    }, 500);
    return () => {
      window.removeEventListener("message", onReady);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("focus", onReturn);
      document.removeEventListener("visibilitychange", onVisibility);
      window.clearInterval(timer);
    };
  }, [id, launchPopup]);

  return (
    <>
      {opened ? (
        <main id="main" className="flex min-h-dvh flex-col items-center justify-center gap-5 px-5 text-center">
          <BrandLockup size={44} priority />
          <h1 className="text-lg font-bold text-[var(--ink)]">{t("cap.common.assistantTitle")}</h1>
          <p role="status" className="flex items-center gap-2 text-sm text-[var(--muted)]">
            {!popupReady && !floating.win ? <Spinner size={14} /> : null}
            {t(popupReady || floating.win ? "cap.live.floatingOpen" : "cap.liveAssistant.connectingAssistant")}
          </p>
        </main>
      ) : settled && host ? (
        <>
          {/* Chrome blocks a popup opened without a click, and a chat link's new
              tab carries none. Only the user's site permission can make it automatic. */}
          {failed ? (
            <div role="alert" className="space-y-1 p-3 text-sm text-[var(--ink-2)]">
              <p>{t("cap.liveAssistant.windowUnavailable")}</p>
              <p className="text-[var(--muted)]">{t("cap.liveAssistant.windowBlockedHint")}</p>
            </div>
          ) : null}
          <div ref={dock} />
        </>
      ) : <main id="main" className="grid min-h-dvh place-items-center"><Spinner /></main>}
      {settled && host && !popupOpened
        ? createPortal(
            <AssistantWindow id={id} hostWindow={floating.win ?? undefined} onPopOut={floating.win ? undefined : () => void launch()} />,
            host,
          )
        : null}
    </>
  );
}

function AssistantWindow({ id, hostWindow, standalone = false, onPopOut }: {
  id: string;
  hostWindow?: Window;
  standalone?: boolean;
  onPopOut?: () => void;
}) {
  const t = useT();
  const router = useRouter();
  const returnTo = standalone ? assistantWindowPath(id) : `/live/${encodeURIComponent(id)}/float`;
  const { info, loadError, lines, liveState, live, usable } = useLiveMeeting(id, returnTo);
  const { user } = useStore();

  useEffect(() => {
    // PiP is hosted by the launcher and closes with it; only standalone popups
    // may tell their launcher to close.
    if (!standalone) return;
    // This is already the small window; no second click or launcher screen.
    try { window.focus(); } catch { /* Browser controls focus. */ }
    window.opener?.postMessage({ type: ASSISTANT_WINDOW_READY, sessionId: id }, window.location.origin);
  }, [id, standalone]);

  useEffect(() => {
    (hostWindow?.document ?? document).title = `${brand.name} | ${info?.title || t("cap.common.assistantTitle")}`;
  }, [info?.title, t, hostWindow]);

  // The meeting ended, or the assistant cannot run here: say why, once.
  const message =
    loadError === "not_owner"
      ? t("cap.common.notOwner", { email: user.email })
      : loadError === "not_found"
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
          onPopOut={onPopOut}
          onClose={() => {
            if (hostWindow) {
              hostWindow.close();
              return;
            }
            window.close();
            // A manually opened browser tab may not be script-closable.
            window.setTimeout(() => router.push(`/meetings/${encodeURIComponent(id)}`), 150);
          }}
        />
      )}
    </main>
  );
}
