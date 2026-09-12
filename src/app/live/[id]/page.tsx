"use client";

import { useParams, useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { Sparkles } from "@/components/icons";
import {
  LiveAssistant,
  LiveTranscriptPanel,
  type AssistantInfo,
  type LiveTranscriptLine,
} from "@/components/record/LiveAssistant";
import { PageHeader } from "@/components/shell/PageHeader";
import { Button, ButtonLink } from "@/components/ui/Button";
import { useT } from "@/lib/i18n/client";
import type { TKey } from "@/lib/i18n/translate";
import { api, ApiError } from "@/lib/store";
import { hasFeature, usePlans } from "@/lib/usePlans";
import type { LiveState } from "@/lib/useLiveTranscript";
import { LiveRouteLoading } from "./LiveRouteLoading";

/**
 * /live/[id] — a meeting in progress, bot or browser. FR-RTA-001.
 *
 * The live transcript (contract C1: GET /sessions/:id/live?after_ms=N, for bot
 * meetings through the provider's live feed and for browser recordings from
 * their recent slices) and, for whoever can write the meeting on a plan that
 * includes it, the assistant panel. The bot.joined notification links here.
 */

/** The in-progress states, each with a label and a line of detail (cap.live.status.*). */
const LIVE_STATUSES = new Set(["scheduled", "dispatching", "joining", "waiting_room", "capturing"]);

interface LiveSegment {
  start_ms: number;
  end_ms?: number;
  text: string;
  speaker?: string | null;
}

export default function LivePage() {
  const t = useT();
  const params = useParams<{ id: string }>();
  const id = params?.id ?? "";
  const router = useRouter();
  const { plans } = usePlans();

  const [info, setInfo] = useState<AssistantInfo | null>(null);
  const [loadError, setLoadError] = useState<null | "not_found" | "error">(null);
  const [lines, setLines] = useState<LiveTranscriptLine[]>([]);
  const [liveState, setLiveState] = useState<LiveState>("off");
  const [panelOpen, setPanelOpen] = useState(true);
  const afterMs = useRef(0);

  const loadInfo = useCallback(async () => {
    try {
      setInfo(await api<AssistantInfo>(`/sessions/${encodeURIComponent(id)}/assistant`));
      setLoadError(null);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        router.replace(`/login?next=${encodeURIComponent(`/live/${id}`)}`);
        return;
      }
      setLoadError(err instanceof ApiError && err.status === 404 ? "not_found" : "error");
    }
  }, [id, router]);

  // The status advances on the server (joining → capturing → captured …).
  useEffect(() => {
    if (!id) return;
    void loadInfo();
    const timer = window.setInterval(() => void loadInfo(), 10_000);
    return () => window.clearInterval(timer);
  }, [id, loadInfo]);

  const live = !!info && LIVE_STATUSES.has(info.status);

  // C1: new segments after the last one seen.
  useEffect(() => {
    if (!id || !live) return;
    let stopped = false;
    setLiveState((s) => (s === "off" ? "listening" : s));

    async function poll() {
      try {
        const res = await api<{ status: string; segments: LiveSegment[] }>(
          `/sessions/${encodeURIComponent(id)}/live?after_ms=${afterMs.current}`,
        );
        if (stopped) return;
        const fresh = (res.segments ?? []).filter((s) => typeof s.text === "string" && s.text.trim());
        if (fresh.length) {
          afterMs.current = Math.max(afterMs.current, ...fresh.map((s) => s.end_ms ?? s.start_ms));
          setLines((prev) => {
            const seen = new Set(prev.map((l) => `${l.startMs}|${l.text}`));
            const added = fresh
              .filter((s) => !seen.has(`${s.start_ms}|${s.text.trim()}`))
              .map((s, i) => ({
                id: `${s.start_ms}-${prev.length + i}`,
                startMs: s.start_ms,
                endMs: s.end_ms ?? s.start_ms,
                text: s.text.trim(),
                speaker: s.speaker ?? null,
              }));
            return [...prev, ...added].sort((a, b) => a.startMs - b.startMs).slice(-400);
          });
        }
        setLiveState("listening");
      } catch (err) {
        if (stopped || !(err instanceof ApiError)) return;
        if (err.code === "plan_required") {
          stopped = true;
          setLiveState("not_in_plan");
        } else if (err.status === 404 || err.status === 405 || err.code === "not_configured") {
          stopped = true;
          setLiveState("unavailable");
        }
        // 409 (not capturing yet) and transient failures: keep polling.
      }
    }

    void poll();
    const timer = window.setInterval(() => {
      if (!stopped) void poll();
    }, 3_000);
    return () => {
      stopped = true;
      window.clearInterval(timer);
    };
  }, [id, live]);

  if (loadError === "not_found") {
    return (
      <>
        <PageHeader title={t("cap.live.title")} />
        <main id="main" className="mx-auto max-w-3xl px-6 py-10">
          <div className="surface p-6 text-[0.9rem] leading-6 text-[var(--ink-2)]">
            <p>{t("cap.common.notFound")}</p>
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

  const status = live
    ? {
        label: t(`cap.live.status.${info.status}.label` as TKey),
        detail: t(`cap.live.status.${info.status}.detail` as TKey),
      }
    : null;
  const usable = live && info.can_write && info.entitled.assistant;
  const assistantPlans = (plans ?? []).filter((p) => hasFeature(p, "assistant")).map((p) => p.display_name);

  return (
    <>
      <PageHeader title={info.title || t("cap.live.title")} subtitle={status?.label} />
      <main id="main" className="mx-auto max-w-5xl px-6 py-6">
        <div aria-live="polite" className="mb-4">
          {status ? (
            <p className="flex items-center gap-2 text-[0.875rem] text-[var(--ink-2)]">
              <span
                aria-hidden
                className={`size-2 rounded-full ${info.status === "capturing" ? "animate-pulse bg-[var(--color-danger)]" : "bg-[var(--color-warn)]"}`}
              />
              <span className="font-bold text-[var(--ink)]">{status.label}</span>
              <span>· {status.detail}</span>
            </p>
          ) : (
            <div className="surface flex flex-wrap items-center gap-3 p-4 text-[0.875rem] text-[var(--ink-2)]">
              <p className="min-w-0 flex-1">{t("cap.live.ended")}</p>
              <ButtonLink href={`/meetings/${id}`} size="sm">
                {t("cap.common.toMeeting")}
              </ButtonLink>
            </div>
          )}
        </div>

        {live ? (
          usable && panelOpen ? (
            <LiveAssistant sessionId={id} lines={lines} liveState={liveState} onClose={() => setPanelOpen(false)} />
          ) : (
            <div className="grid gap-4 lg:grid-cols-[1fr_18rem]">
              <div className="surface max-h-[38rem] overflow-hidden">
                <LiveTranscriptPanel lines={lines} liveState={liveState} className="h-full" />
              </div>
              <aside className="surface h-fit space-y-3 p-4 text-[0.8125rem] leading-5 text-[var(--ink-2)]">
                <p className="flex items-center gap-2 font-bold text-[var(--ink)]">
                  <Sparkles size={15} className="text-[var(--accent-brand)]" /> {t("cap.common.assistantTitle")}
                </p>
                {usable ? (
                  <Button size="sm" onClick={() => setPanelOpen(true)}>
                    {t("cap.live.openAssistant")}
                  </Button>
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
            </div>
          )
        ) : null}
      </main>
    </>
  );
}
