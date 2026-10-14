"use client";

import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { CircleCheck, CircleX, Clock, Sparkles, TriangleAlert } from "@/components/icons";
import { Modal } from "@/components/ui/Modal";
import { Button } from "@/components/ui/Button";
import { Field, Input } from "@/components/ui/primitives";
import { MeetMark, TeamsMark, ZoomMark } from "@/components/icons/brands";
import { useRecordingConsent } from "@/components/capture/ConsentDialog";
import { LanguagePicker } from "@/components/capture/LanguagePicker";
import { AssistantOverride, overridePayload, type AssistantOverrideValue } from "@/components/capture/AssistantOverride";
import { hasFeature, usePlans } from "@/lib/usePlans";
import { failureMessage } from "@/lib/format";
import { useT } from "@/lib/i18n/client";
import type { TKey } from "@/lib/i18n/translate";
import { detectPlatform } from "@/lib/server/meetingLinks";
import { api, ApiError, useStore } from "@/lib/store";
import type { TranscriptLang } from "@/lib/types";

/**
 * Join by link. FR-CAP-010/011/012, FR-INT-016, FR-ASR-002/004
 *
 * Link join is the universal fallback: every plan, every supported platform,
 * no account connection needed. After sending, the dialog stays and follows
 * the bot — dispatching, joining, waiting to be admitted, recording, or failed
 * with its reason — polling every few seconds, so the person learns within
 * seconds whether they need to admit it (FR-CAP-012). The bot can be recalled
 * from here until it is in the meeting, and asked to leave once it is.
 */

type Phase = "form" | "tracking";

interface Tracked {
  status: string;
  failure_code: string | null;
}

/** The steps shown while following the bot; words in cap.join.steps.<status>. */
const STEPS = ["dispatching", "joining", "waiting_room", "capturing"];
const ORDER = ["scheduled", "dispatching", "joining", "waiting_room", "capturing"];
const ACTIVE = new Set(["scheduled", "dispatching", "joining", "waiting_room", "capturing"]);
const CANCELLABLE = new Set(["scheduled", "dispatching", "joining", "waiting_room"]);

export function JoinByLinkModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const t = useT();
  const router = useRouter();
  const { refreshSessions, meetingSettings, hydrated, user } = useStore();
  const { byCode } = usePlans();
  // FR-RTA-016: a per-meeting assistant override only means something where the plan has the assistant.
  const assistantEntitled = hasFeature(byCode(user.plan), "assistant");
  const consent = useRecordingConsent();

  const [phase, setPhase] = useState<Phase>("form");
  const [error, setError] = useState<string | null>(null);
  const [url, setUrl] = useState("");
  const [title, setTitle] = useState("");
  const [override, setOverride] = useState<AssistantOverrideValue>({});
  const [lang, setLang] = useState<TranscriptLang>("he");
  const [langTouched, setLangTouched] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [tracked, setTracked] = useState<Tracked | null>(null);
  const [trackError, setTrackError] = useState(false);
  const [acting, setActing] = useState(false);
  // When the bot was sent, and a clock for the wait: MeetStream takes about a
  // minute to bring a bot to the meeting, and a silent minute reads as stuck.
  const [sentAt, setSentAt] = useState<number | null>(null);
  const [now, setNow] = useState(() => Date.now());

  // FR-ASR-001: the account's default language unless changed for this meeting.
  useEffect(() => {
    if (open && hydrated && !langTouched) setLang(meetingSettings.language);
  }, [open, hydrated, langTouched, meetingSettings.language]);

  const reset = useCallback(() => {
    setPhase("form");
    setError(null);
    setUrl("");
    setTitle("");
    setOverride({});
    setLangTouched(false);
    setSessionId(null);
    setTracked(null);
    setTrackError(false);
    setSentAt(null);
  }, []);

  const close = useCallback(() => {
    onClose();
    reset();
  }, [onClose, reset]);

  const touched = url.trim().length > 0;
  const platform = touched ? detectPlatform(url.trim()) : null;
  const valid = platform !== null;

  // Follow the bot. FR-CAP-012: within 30 s, and here every 3.
  useEffect(() => {
    if (!open || phase !== "tracking" || !sessionId) return;
    let cancelled = false;
    let timer: number | undefined;
    async function poll() {
      try {
        const body = await api<{ session: Tracked }>(`/sessions/${sessionId}`);
        if (cancelled) return;
        setTracked(body.session);
        setTrackError(false);
        if (!ACTIVE.has(body.session.status) || body.session.status === "capturing") {
          void refreshSessions();
          if (body.session.status !== "capturing") return;
        }
      } catch {
        if (!cancelled) setTrackError(true);
      }
      if (!cancelled) timer = window.setTimeout(poll, 3000);
    }
    void poll();
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [open, phase, sessionId, refreshSessions]);

  async function submit() {
    if (!valid || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      if (!(await consent.ensure())) return;
      const json = {
        join_url: url.trim(),
        title: title.trim() || undefined,
        language: lang,
        // C2: empty fields fall back to the assistant profile server-side.
        ...(assistantEntitled ? { assistant_override: overridePayload(override) } : {}),
      };
      let dispatched: { session_id: string; status: string };
      try {
        dispatched = await api("/sessions/dispatch", { method: "POST", json });
      } catch (err) {
        if (!(await consent.handleError(err))) throw err;
        dispatched = await api("/sessions/dispatch", { method: "POST", json });
      }
      setSessionId(dispatched.session_id);
      setSentAt(Date.now());
      setTracked({ status: dispatched.status, failure_code: null });
      setPhase("tracking");
      void refreshSessions();
    } catch (err) {
      const code = err instanceof ApiError ? err.code : "";
      const detailCode = err instanceof ApiError ? (err.meta.code as string | undefined) : undefined;
      setError(
        code === "quota_exceeded"
          ? t("cap.common.quotaUsed")
          : code === "not_configured"
            ? t("cap.join.errors.notConfigured")
            : code === "email_unverified"
              ? t("cap.join.errors.unverified")
              : code === "consent_required"
                ? t("cap.join.errors.consent")
                : code === "validation_failed" && detailCode === "invalid_join_url"
                  ? t("cap.join.errors.invalidUrl")
                  : code === "validation_failed"
                    ? t("cap.join.errors.unrecognised")
                    : t("cap.join.errors.failed"),
      );
    } finally {
      setSubmitting(false);
    }
  }

  async function recall() {
    if (!sessionId || acting) return;
    setActing(true);
    try {
      const res = await api<{ status: string; leaving?: boolean }>(`/sessions/${sessionId}/cancel`, { method: "POST", json: {} });
      setTracked((prev) => (prev ? { ...prev, status: res.status } : prev));
      void refreshSessions();
    } catch {
      setTrackError(true);
    } finally {
      setActing(false);
    }
  }

  const status = tracked?.status ?? "dispatching";
  const reached = ORDER.indexOf(status);
  const onItsWay = sentAt !== null && (status === "dispatching" || status === "joining");
  // Ticks only while the bot is on its way; the steps above say the rest.
  useEffect(() => {
    if (!onItsWay) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [onItsWay]);
  const waited = sentAt === null ? 0 : Math.max(0, Math.floor((now - sentAt) / 1000));

  return (
    <>
      <Modal
        open={open}
        onClose={close}
        title={phase === "form" ? t("cap.join.title") : t("cap.join.trackingTitle")}
        subtitle={phase === "form" ? t("cap.join.subtitle") : undefined}
      >
        {phase === "form" ? (
          <div className="space-y-4">
            {error ? (
              <p role="alert" className="rounded-xl bg-[var(--color-danger-soft)] px-3 py-2 text-[0.8125rem] text-[var(--color-danger)]">
                {error}
              </p>
            ) : null}

            <Field label={t("cap.join.urlLabel")} id="join-url">
              <Input
                id="join-url"
                dir="ltr"
                className="text-start"
                placeholder={t("cap.join.urlPlaceholder")}
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                aria-invalid={touched && !valid}
                aria-describedby={touched && !valid ? "join-url-error" : undefined}
              />
            </Field>

            {touched && !valid ? (
              <p id="join-url-error" className="-mt-2 text-[0.75rem] text-[var(--color-danger)]">
                {t.rich("cap.join.urlInvalid", {
                  zoom: <bdi>Zoom</bdi>,
                  meet: <bdi>Google Meet</bdi>,
                  teams: <bdi>Microsoft Teams</bdi>,
                })}
              </p>
            ) : null}

            <Field label={t("cap.join.titleLabel")} id="join-title">
              <Input
                id="join-title"
                placeholder={t("cap.join.titlePlaceholder")}
                value={title}
                onChange={(e) => setTitle(e.target.value)}
              />
            </Field>

            <LanguagePicker
              value={lang}
              label={t("cap.join.langLabel")}
              onChange={(l) => {
                setLangTouched(true);
                setLang(l);
              }}
            />

            {assistantEntitled ? (
              <AssistantOverride value={override} onChange={setOverride} disabled={submitting} />
            ) : null}

            <Button size="lg" block disabled={!valid || submitting} icon={<Sparkles size={16} />} onClick={() => void submit()}>
              {submitting ? t("cap.join.sending") : t("cap.join.send")}
            </Button>

            {/* The reference's platform line (21): every platform a link is accepted from. */}
            <div className="flex flex-wrap items-center gap-4 border-t border-[var(--line)] pt-3.5 text-[0.75rem] text-[var(--muted)]">
              <span className="inline-flex items-center gap-1.5">
                <MeetMark size={15} />
                <bdi>Google Meet</bdi>
              </span>
              <span className="inline-flex items-center gap-1.5">
                <ZoomMark size={15} />
                <bdi>Zoom</bdi>
              </span>
              <span className="inline-flex items-center gap-1.5">
                <TeamsMark size={15} />
                <bdi>Microsoft Teams</bdi>
              </span>
            </div>

            {/* Who sees the bot and the waiting room: kept, in the smallest type, under the reference's last line. */}
            <p className="-mt-2 text-[0.6875rem] leading-4 text-[var(--faint)]">{t("cap.join.botNote")}</p>
          </div>
        ) : (
          <div className="space-y-4">
            <ol className="space-y-2.5" aria-live="polite">
              {STEPS.map((step, i) => {
                const index = ORDER.indexOf(step);
                const done = ACTIVE.has(status) && reached > index;
                const current = status === step;
                return (
                  <li key={step} className="flex items-center gap-2.5 text-[0.875rem]">
                    {done ? (
                      <CircleCheck size={17} className="shrink-0 text-[var(--color-ok)]" />
                    ) : current ? (
                      <span className="grid size-[17px] shrink-0 place-items-center">
                        <span className="size-2.5 animate-pulse rounded-full bg-[var(--color-brand-500)]" />
                      </span>
                    ) : (
                      <Clock size={17} className="shrink-0 text-[var(--faint)]" />
                    )}
                    <span className={current ? "font-bold text-[var(--ink)]" : done ? "text-[var(--ink-2)]" : "text-[var(--muted)]"}>
                      <bdi>{i + 1}</bdi>. {t(`cap.join.steps.${step}` as TKey)}
                    </span>
                  </li>
                );
              })}
            </ol>

            {onItsWay ? (
              <p className="rounded-xl bg-[var(--tint-brand)] px-3 py-2 text-[0.8125rem] leading-5 text-[var(--ink-2)]">
                {t("cap.join.eta")}{" "}
                <bdi dir="ltr" className="font-bold tabular-nums text-[var(--accent-brand-strong)]">
                  {`${Math.floor(waited / 60)}:${String(waited % 60).padStart(2, "0")}`}
                </bdi>
              </p>
            ) : null}
            {status === "waiting_room" ? (
              <p className="flex items-start gap-2 rounded-xl bg-[var(--color-warn-soft)] px-3 py-2 text-[0.8125rem] leading-5 text-[var(--ink)]">
                <TriangleAlert size={15} className="mt-0.5 shrink-0 text-[var(--color-warn)]" />
                {t("cap.join.waiting")}
              </p>
            ) : null}
            {status === "capturing" ? (
              <p className="rounded-xl bg-[var(--color-ok-soft)] px-3 py-2 text-[0.8125rem] leading-5 text-[var(--ink)]">
                {t("cap.join.capturing")}
              </p>
            ) : null}
            {status === "failed" ? (
              <p role="alert" className="flex items-start gap-2 rounded-xl bg-[var(--color-danger-soft)] px-3 py-2 text-[0.8125rem] leading-5 text-[var(--color-danger)]">
                <CircleX size={15} className="mt-0.5 shrink-0" />
                {failureMessage(tracked?.failure_code, t.locale)}
              </p>
            ) : null}
            {status === "cancelled" ? (
              <p className="rounded-xl bg-[var(--sunken)] px-3 py-2 text-[0.8125rem] text-[var(--ink-2)]">{t("cap.join.cancelled")}</p>
            ) : null}
            {trackError ? (
              <p className="text-[0.75rem] text-[var(--muted)]" role="status">
                {t("cap.join.refreshFailed")}
              </p>
            ) : null}

            <div className="flex flex-wrap gap-2">
              {sessionId ? (
                <Button
                  onClick={() => {
                    close();
                    router.push(`/meetings/${sessionId}`);
                  }}
                >
                  {t("cap.common.toMeeting")}
                </Button>
              ) : null}
              {CANCELLABLE.has(status) ? (
                <Button variant="danger" onClick={() => void recall()} disabled={acting}>
                  {acting ? t("cap.join.cancelling") : t("cap.join.cancelBot")}
                </Button>
              ) : status === "capturing" ? (
                <Button variant="secondary" onClick={() => void recall()} disabled={acting}>
                  {acting ? t("cap.join.removing") : t("cap.join.removeBot")}
                </Button>
              ) : null}
              <Button variant="ghost" onClick={close}>
                {t("common.close")}
              </Button>
            </div>
          </div>
        )}
      </Modal>
      {consent.dialog}
    </>
  );
}
