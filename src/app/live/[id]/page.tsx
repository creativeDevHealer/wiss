"use client";

import { useParams } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { Expand, Sparkles } from "@/components/icons";
import { LiveAssistant, LiveTranscriptPanel } from "@/components/record/LiveAssistant";
import { StopBotButton } from "@/components/meetings/StopBotButton";
import { LiveMeetingNotes } from "@/components/meetings/LiveMeetingNotes";
import { PageHeader } from "@/components/shell/PageHeader";
import { Button, ButtonLink } from "@/components/ui/Button";
import { ASSISTANT_WINDOW_SIZE, openAssistantWindow } from "@/lib/assistant-window";
import { useT } from "@/lib/i18n/client";
import type { TKey } from "@/lib/i18n/translate";
import { useFloatingWindow } from "@/lib/useFloatingWindow";
import { useLiveMeeting } from "@/lib/useLiveMeeting";
import { useStore } from "@/lib/store";
import { hasFeature, usePlans } from "@/lib/usePlans";
import { LiveRouteLoading } from "./LiveRouteLoading";

/**
 * /live/[id] — a meeting in progress, bot or browser. FR-RTA-001.
 *
 * The live transcript and, for the meeting's owner on a plan that
 * includes it, the assistant panel. The bot.joined notification links here.
 *
 * The assistant can leave the page for a small window over the meeting, which
 * is where it is useful: the user is looking at Zoom or Meet, not at this tab.
 * Where the browser has Document Picture-in-Picture that window stays on top
 * of everything and this page's own panel moves into it (useFloatingWindow);
 * elsewhere it is a popup of /live/[id]/float. Either way exactly one assistant
 * runs at a time — two would open two streams and classify every window twice.
 */

export default function LivePage() {
  const t = useT();
  const params = useParams<{ id: string }>();
  const id = params?.id ?? "";
  const { plans } = usePlans();
  const { info, loadError, loadInfo, lines, liveState, live, usable } = useLiveMeeting(id, `/live/${id}`);
  const { user } = useStore();
  const [panelOpen, setPanelOpen] = useState(true);
  const floating = useFloatingWindow();
  const [popup, setPopup] = useState<Window | null>(null);

  // The assistant renders into `host`, a node this page owns, wherever it is
  // shown: docked below, it sits in the page; floating, the node itself moves
  // into the window. Suggestions and the stream survive the move both ways.
  const [host, setHost] = useState<HTMLDivElement | null>(null);
  useEffect(() => setHost(document.createElement("div")), []);
  const dock = useCallback(
    (el: HTMLDivElement | null) => {
      if (el && host) el.append(host);
    },
    [host],
  );

  // The fallback popup is its own page; notice when it is closed.
  useEffect(() => {
    if (!popup) return;
    const timer = window.setInterval(() => {
      if (popup.closed) setPopup(null);
    }, 1_000);
    return () => window.clearInterval(timer);
  }, [popup]);

  const popOut = useCallback(async () => {
    const title = info?.title || t("cap.common.assistantTitle");
    // Coming back, from either window, is coming back to the open panel.
    setPanelOpen(true);
    if (floating.supported && host) {
      try {
        await floating.open({ ...ASSISTANT_WINDOW_SIZE, title, content: host });
        return;
      } catch {
        // Browser policy can deny PiP even when the API is present.
      }
    }
    const opened = openAssistantWindow(id);
    if (opened) setPopup(opened);
    else window.location.assign(`/live/${encodeURIComponent(id)}/float`);
  }, [floating, host, id, info?.title, t]);

  const bringBack = useCallback(() => {
    if (floating.win) floating.close();
    if (popup && !popup.closed) popup.close();
    setPopup(null);
  }, [floating, popup]);

  // Nothing floats once the meeting is over.
  useEffect(() => {
    if (!live && (floating.win || popup)) bringBack();
  }, [live, floating.win, popup, bringBack]);

  if (loadError === "not_found" || loadError === "not_owner") {
    return (
      <>
        <PageHeader title={t("cap.live.title")} />
        <main id="main" className="mx-auto max-w-3xl px-6 py-10">
          <div className="surface p-6 text-[0.9rem] leading-6 text-[var(--ink-2)]">
            <p>{loadError === "not_owner" ? t("cap.common.notOwner", { email: user.email }) : t("cap.common.notFound")}</p>
            <ButtonLink href="/dashboard" variant="secondary" size="sm" className="mt-4">
              {t("cap.common.backToDashboard")}
            </ButtonLink>
          </div>
        </main>
      </>
    );
  }
  if (loadError === "error" && !info) {
    return (
      <>
        <PageHeader title={t("cap.live.title")} />
        <main id="main" className="mx-auto max-w-3xl px-6 py-10">
          <div role="alert" className="surface p-6 text-[0.9rem] leading-6 text-[var(--ink-2)]">
            <p>{t("cap.live.loadFailed")}</p>
            <Button size="sm" variant="secondary" className="mt-4" onClick={() => void loadInfo()}>
              {t("common.retry")}
            </Button>
          </div>
        </main>
      </>
    );
  }
  if (!info) return <LiveRouteLoading />;

  // The bot has left and the recording is being saved: not "recording" any more.
  const saving = info.status === "capturing" && !!info.saving_recording;
  const statusKey = saving ? "saving" : info.status;
  const status = live
    ? {
        label: t(`cap.live.status.${statusKey}.label` as TKey),
        detail: t(`cap.live.status.${statusKey}.detail` as TKey),
      }
    : null;
  const assistantPlans = (plans ?? []).filter((p) => hasFeature(p, "assistant")).map((p) => p.display_name);
  const floatingNow = !!floating.win || !!popup;

  return (
    <>
      <PageHeader title={info.title || t("cap.live.title")} subtitle={status?.label} />
      <main id="main" className="mx-auto w-full max-w-7xl px-4 py-6 sm:px-6">
        <div aria-live="polite" className="mb-4">
          {status ? (
            // A div, not a p: the stop button brings its confirmation dialog with it.
            <div className="flex flex-wrap items-center gap-2 text-[0.875rem] text-[var(--ink-2)]">
              <span
                aria-hidden
                className={`size-2 rounded-full ${info.status === "capturing" && !saving ? "animate-pulse bg-[var(--color-danger)]" : "bg-[var(--color-warn)]"}`}
              />
              <span className="font-bold text-[var(--ink)]">{status.label}</span>
              <span className="min-w-0 flex-1">· {status.detail}</span>
              {info.source === "bot" && info.can_write && !saving ? (
                <StopBotButton sessionId={id} status={info.status} onStopped={() => void loadInfo()} />
              ) : null}
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-3 border-y border-[var(--line)] py-4 text-[0.875rem] text-[var(--ink-2)]">
              <p className="min-w-0 flex-1">{t(info.status === "ready" ? "cap.live.notes.ready" : info.status === "failed" ? "cap.live.notes.failed" : info.status === "cancelled" ? "cap.live.notes.cancelled" : "cap.live.notes.finalizing")}</p>
              <ButtonLink href={`/meetings/${id}`} size="sm">
                {t("cap.common.toMeeting")}
              </ButtonLink>
            </div>
          )}
        </div>

        <div className="grid min-w-0 gap-8 xl:grid-cols-[minmax(0,1fr)_minmax(18rem,23rem)]">
          <LiveMeetingNotes sessionId={id} lines={lines} active={live && !saving}
            entitled={info.can_write && info.entitled.live_interim} liveState={liveState} />
          <div className="min-w-0 space-y-6 xl:border-s xl:border-[var(--line)] xl:ps-6">
            <LiveTranscriptPanel lines={lines} liveState={live ? liveState : "off"} className="h-[26rem] border-b border-[var(--line)]" />
            {live && !saving ? usable && panelOpen && !floatingNow ? (
              <div ref={dock} />
            ) : (
              <aside className="space-y-3 py-4 text-[0.8125rem] leading-5 text-[var(--ink-2)]">
                <p className="flex items-center gap-2 font-bold text-[var(--ink)]">
                  <Sparkles size={15} className="text-[var(--accent-brand)]" /> {t("cap.common.assistantTitle")}
                </p>
                {usable && floatingNow ? (
                  <>
                    <p role="status">{t("cap.live.floatingOpen")}</p>
                    <Button size="sm" variant="secondary" onClick={bringBack}>
                      {t("cap.live.floatingBack")}
                    </Button>
                  </>
                ) : usable ? (
                  <div className="flex flex-wrap gap-2">
                    <Button size="sm" onClick={() => setPanelOpen(true)}>
                      {t("cap.live.openAssistant")}
                    </Button>
                    <Button size="sm" variant="secondary" onClick={() => void popOut()}>
                      <Expand size={13} /> {t("cap.live.popOut")}
                    </Button>
                  </div>
                ) : !info.can_write ? (
                  <p>{t("cap.common.ownersOnly")}</p>
                ) : (
                  <>
                    <p>
                      {assistantPlans.length
                        ? t.rich("cap.live.notInPlanWith", { plans: <bdi>{assistantPlans.join(", ")}</bdi> })
                        : t("cap.live.notInPlan")}
                    </p>
                    <ButtonLink href="/pricing" size="sm" variant="secondary">
                      {t("cap.common.comparePlans")}
                    </ButtonLink>
                  </>
                )}
              </aside>
            ) : null}
          </div>
        </div>
      </main>

      {/* The one assistant, docked or floating. The popup runs its own, so
          this one stops while the popup is open. */}
      {host && usable && !saving && (floating.win || (panelOpen && !popup))
        ? createPortal(
            <LiveAssistant
              sessionId={id}
              lines={lines}
              liveState={liveState}
              floating={!!floating.win}
              showTranscript={!!floating.win}
              onClose={floating.win ? bringBack : () => setPanelOpen(false)}
              onPopOut={floating.win ? undefined : () => void popOut()}
            />,
            host,
          )
        : null}
    </>
  );
}
