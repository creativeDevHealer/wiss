"use client";

import { useEffect, useRef, useState } from "react";
import { BrandLockup } from "@/lib/brand";
import { Spinner } from "@/components/ui/Spinner";
import { formatClock, formatDate, formatDateTime, formatLongDateTime } from "@/lib/format";
import { useT } from "@/lib/i18n/client";
import { api } from "@/lib/store";
import type { MeetingPreview } from "@/lib/meeting-preview";
import { LiveMeetingNotes } from "@/components/meetings/LiveMeetingNotes";
import { SECTION_ORDER, sectionLabel } from "@/components/meetings/detail";

/**
 * The read-only view behind a public link — /s/[token] — and its embedded
 * twin, /embed/[token]. FR-MTG-005, FR-MTG-007.
 *
 * No account and no app shell: whoever holds the link sees this meeting — or,
 * for a clip, this stretch of it — and nothing else. A clip plays its own
 * excerpt, cut from the recording by the server; the rest of the meeting's
 * audio is never sent to this page. The banner states what kind of link it is
 * and when it stops working, because "anyone with the link" is a different
 * promise from "only you".
 *
 * What it shows follows the meeting's view level, which the server has
 * already applied — a part the owner did not share is simply absent from the
 * response. The banner says which level this is, so a missing transcript reads
 * as the owner's choice and not as a fault.
 *
 * `compact` is the embed: tighter, no lockup above the content, and a link out
 * to the full page instead.
 *
 * C22: the page's words and direction are the viewer's interface language (the
 * root layout's <html lang dir>); the meeting's own text keeps dir="auto".
 */

interface Block {
  text: string;
  person?: string;
}

export interface PublicShare {
  status?: string;
  preview?: MeetingPreview | null;
  title: string;
  session_title: string;
  started_at: string | null;
  language: string;
  expires_at: string | null;
  view?: "summary" | "transcript" | "full";
  range: { start_ms: number; end_ms: number } | null;
  clip_status: "pending" | "ready" | "failed" | "unavailable" | null;
  media_url: string | null;
  media_kind: "audio" | "video";
  summary: {
    overview: string;
    key_points: Block[];
    decisions: Block[];
    open_questions: Block[];
    sections?: Record<string, Block[]> | null;
    template?: string;
  } | null;
  actions?: { text: string; owner: string | null; due_date: string | null; status: string }[];
  utterances: { id: string; speaker_label: string | null; start_ms: number; end_ms: number; text: string }[];
  participants: { speaker_label: string | null; display_name: string }[];
}

export function PublicMeeting({ token, compact = false }: { token: string; compact?: boolean }) {
  const t = useT();
  const [data, setData] = useState<PublicShare | null>(null);
  const [state, setState] = useState<"loading" | "ready" | "gone" | "error">("loading");
  const [reconnecting, setReconnecting] = useState(false);
  const media = useRef<HTMLMediaElement | null>(null);

  useEffect(() => {
    let cancelled = false;
    let timer: number | undefined;
    setData(null);
    setState("loading");
    const load = () => {
      if (document.visibilityState === "hidden") { timer = window.setTimeout(load, 3000); return; }
      return api<PublicShare>(`/public/shares/${encodeURIComponent(token)}`)
        .then((d) => {
          if (cancelled) return;
          setData(d);
          setState("ready");
          setReconnecting(false);
          // Revalidate the token and view level on every update, through saving
          // and processing until the final summary arrives.
          if ((d.status && !["ready", "failed", "cancelled", "deleted"].includes(d.status)) || d.clip_status === "pending") {
            timer = window.setTimeout(load, 3000);
          }
        })
        .catch((err: { status?: number }) => {
          if (cancelled) return;
          if ([401, 403, 404, 410].includes(err?.status ?? 0)) {
            setData(null);
            setState("gone");
            return;
          }
          setReconnecting(true);
          setState(previous => previous === "ready" ? "ready" : "error");
          timer = window.setTimeout(load, 3000);
        });
    };
    void load();
    return () => {
      cancelled = true;
      if (timer) window.clearTimeout(timer);
    };
  }, [token]);

  if (state === "loading") {
    return (
      <main id="main" className={`grid place-items-center bg-[var(--page)] ${compact ? "min-h-dvh" : "min-h-dvh"}`}>
        <Spinner label={t("mtg.shared.loading")} />
      </main>
    );
  }

  if (state !== "ready" || !data) {
    return (
      <main id="main" className="grid min-h-dvh place-items-center bg-[var(--page)] px-6">
        <div className="surface max-w-sm p-8 text-center">
          <BrandLockup size={compact ? 28 : 40} />
          <h1 className="mt-5 text-[1.25rem] font-extrabold text-[var(--ink)]">
            {state === "gone" ? t("mtg.shared.goneTitle") : t("mtg.shared.errorTitle")}
          </h1>
          <p className="mt-2 text-[0.875rem] leading-6 text-[var(--muted)]">
            {state === "gone" ? t("mtg.shared.goneBody") : t("mtg.shared.errorBody")}
          </p>
        </div>
      </main>
    );
  }

  const names = new Map(data.participants.map((p) => [p.speaker_label, p.display_name]));
  const clip = data.range;
  const view = data.view ?? "full";
  const preview = !clip ? data.preview : null;
  const utterances = data.utterances.length ? data.utterances : (preview?.segments ?? []).map(s => ({
    id: s.id ?? `live-${s.start_ms}`, speaker_label: s.speaker, start_ms: s.start_ms, end_ms: s.end_ms, text: s.text,
  }));
  // A clip's media starts at the clip's start; the transcript keeps the
  // meeting's clock, so a line's seek is offset by the range.
  const offset = clip ? clip.start_ms : 0;

  function seek(ms: number) {
    const el = media.current;
    if (!el) return;
    el.currentTime = Math.max(0, ms - offset) / 1000;
    void el.play().catch(() => {});
  }

  const sections = data.summary?.sections ?? {};
  const sectionKeys = [
    ...(SECTION_ORDER[data.summary?.template ?? ""] ?? []).filter((k) => k in sections),
    ...Object.keys(sections).filter((k) => !(SECTION_ORDER[data.summary?.template ?? ""] ?? []).includes(k)),
  ];
  const actions = data.actions ?? [];
  const pad = compact ? "p-4" : "p-5";

  return (
    <main id="main" className="min-h-dvh bg-[var(--page)]">
      <div className={compact ? "px-4 py-4" : "mx-auto max-w-3xl px-6 py-8"}>
        {compact ? (
          <div className="flex items-center justify-between gap-3">
            <BrandLockup size={22} />
            <a
              href={`/s/${encodeURIComponent(token)}`}
              target="_blank"
              rel="noopener noreferrer"
              className="text-[0.75rem] font-bold text-[var(--accent-brand-strong)] hover:underline"
            >
              {t("mtg.shared.openFull")}
            </a>
          </div>
        ) : (
          <BrandLockup size={32} />
        )}

        <div
          className={`${compact ? "mt-3" : "mt-6"} rounded-xl border border-[var(--color-brand-200)] bg-[var(--tint-brand)] px-4 py-2.5 text-[0.8125rem] text-[var(--ink-2)]`}
        >
          {clip ? t("mtg.shared.clipBanner") : t("mtg.shared.meetingBanner")}
          {t("mtg.shared.readOnly")}
          {view === "summary" ? t("mtg.shared.viewSummary") : view === "transcript" ? t("mtg.shared.viewTranscript") : ""}
          {/* A deadline, so the full date and the hour — never "today". */}
          {data.expires_at ? t("mtg.shared.validUntil", { date: formatLongDateTime(data.expires_at, t.locale) }) : ""}
        </div>

        <h1 className={`${compact ? "mt-3 text-[1.25rem]" : "mt-5 text-[1.5rem]"} font-extrabold text-[var(--ink)]`} dir="auto">
          {data.title}
        </h1>
        <p className="mt-1 text-[0.8125rem] text-[var(--muted)]">
          {clip
            ? t.rich("mtg.shared.from", {
                title: <bdi>{data.session_title}</bdi>,
                range: (
                  <bdi dir="ltr">
                    {formatClock(clip.start_ms)}–{formatClock(clip.end_ms)}
                  </bdi>
                ),
              })
            : data.started_at
              ? formatDateTime(data.started_at, t.locale)
              : null}
        </p>

        {preview ? <p role="status" className="mt-3 flex items-center gap-2 text-[0.8125rem] text-[var(--muted)]">
          {preview.active && !reconnecting ? <span aria-hidden className="size-2 rounded-full bg-[var(--color-danger)]" /> : null}
          {t(reconnecting ? "mtg.insights.reconnecting" : preview.status === "failed" ? "mtg.status.failed"
            : preview.active && preview.status === "capturing" ? "mtg.shared.live"
            : preview.active || ["scheduled", "dispatching"].includes(preview.status) ? "mtg.shared.waiting" : "mtg.shared.processing")}
        </p> : null}

        {preview && !data.summary ? <div className="mt-5">
          <LiveMeetingNotes sessionId="shared" lines={[]} active={preview.active} sharedNotes={preview.notes}
            liveState={reconnecting ? "unavailable" : preview.active ? "listening" : "off"} />
        </div> : null}

        {data.media_url ? (
          data.media_kind === "video" ? (
            <video
              ref={(el) => {
                media.current = el;
              }}
              src={data.media_url}
              controls
              playsInline
              preload="metadata"
              className="mt-5 aspect-video w-full rounded-xl bg-black"
            />
          ) : (
            <audio
              ref={(el) => {
                media.current = el;
              }}
              src={data.media_url}
              controls
              preload="metadata"
              className="mt-5 w-full"
            />
          )
        ) : clip && view === "full" ? (
          <p role="status" className="mt-5 inline-flex items-center gap-2 text-[0.8125rem] text-[var(--muted)]">
            {data.clip_status === "pending" ? (
              <>
                <Spinner size={13} /> {t("mtg.shared.clipPending")}
              </>
            ) : (
              t("mtg.shared.clipUnavailable")
            )}
          </p>
        ) : null}

        {data.summary ? (
          <section className={`surface mt-6 ${pad}`}>
            <h2 className="text-[0.875rem] font-bold text-[var(--muted)]">{t("mtg.common.summary")}</h2>
            <p className="mt-1.5 whitespace-pre-line text-[0.9375rem] leading-7 text-[var(--ink)]" dir="auto">
              {data.summary.overview}
            </p>
            {(
              [
                [t("mtg.parts.keyPoints"), data.summary.key_points],
                [t("mtg.parts.decisions"), data.summary.decisions],
                [t("mtg.parts.openQuestions"), data.summary.open_questions],
                ...sectionKeys.map((k) => [sectionLabel(k, t.locale), sections[k] ?? []] as const),
              ] as const
            ).map(([label, items]) =>
              items?.length ? (
                <div key={label} className="mt-4">
                  <h3 className="text-[0.8125rem] font-bold text-[var(--muted)]">{label}</h3>
                  <ul className="mt-1 list-disc space-y-1 ps-5 text-[0.875rem] leading-6 text-[var(--ink-2)]">
                    {items.map((b, i) => (
                      <li key={i} dir="auto">
                        {b.person ? <strong>{b.person}: </strong> : null}
                        {b.text}
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null,
            )}
          </section>
        ) : null}

        {actions.length ? (
          <section className={`surface mt-6 ${pad}`}>
            <h2 className="mb-2 text-[0.875rem] font-bold text-[var(--muted)]">{t("mtg.common.tasks")}</h2>
            <ul className="space-y-2">
              {actions.map((a, i) => (
                <li key={i} className="flex items-start gap-2 text-[0.875rem] leading-6 text-[var(--ink)]">
                  <span
                    aria-hidden
                    className={`mt-1.5 size-3 shrink-0 rounded-[4px] border ${
                      a.status === "done"
                        ? "border-[var(--color-brand-500)] bg-[var(--color-brand-500)]"
                        : "border-[var(--line-strong)]"
                    }`}
                  />
                  <span className="min-w-0">
                    <span dir="auto" className={a.status === "done" ? "text-[var(--muted)] line-through" : ""}>
                      {a.text}
                    </span>
                    {a.owner || a.due_date ? (
                      <span className="block text-[0.75rem] text-[var(--muted)]">
                        {a.owner ? <bdi>{a.owner}</bdi> : null}
                        {a.owner && a.due_date ? " · " : null}
                        {a.due_date ? t("mtg.common.due", { date: formatDate(a.due_date, t.locale) }) : null}
                      </span>
                    ) : null}
                  </span>
                </li>
              ))}
            </ul>
          </section>
        ) : null}

        {view !== "summary" ? (
          <section className={`surface mt-6 ${pad}`}>
            <h2 className="mb-3 text-[0.875rem] font-bold text-[var(--muted)]">{t("mtg.common.transcript")}</h2>
            <ol className="space-y-3">
              {utterances.map((u) => (
                <li key={u.id}>
                  <div className="flex items-center gap-2 text-[0.75rem]">
                    <span className="font-bold text-[var(--ink-2)]">
                      <bdi>{names.get(u.speaker_label) ?? u.speaker_label ?? t("mtg.common.speaker")}</bdi>
                    </span>
                    {data.media_url ? (
                      <button
                        type="button"
                        onClick={() => seek(u.start_ms)}
                        aria-label={t("mtg.common.playFrom", { time: formatClock(u.start_ms) })}
                        className="text-[var(--faint)] hover:text-[var(--accent-brand)]"
                      >
                        <bdi dir="ltr">{formatClock(u.start_ms)}</bdi>
                      </button>
                    ) : (
                      <bdi dir="ltr" className="text-[var(--faint)]">
                        {formatClock(u.start_ms)}
                      </bdi>
                    )}
                  </div>
                  <p className="mt-0.5 text-[0.875rem] leading-6 text-[var(--ink)]" dir="auto">
                    {u.text}
                  </p>
                </li>
              ))}
            </ol>
            {!utterances.length && preview ? <p role="status" className="text-[0.875rem] text-[var(--muted)]">
              {t(preview.live_available ? "mtg.shared.waitingTranscript" : "cap.live.notes.unavailable")}
            </p> : null}
          </section>
        ) : null}
      </div>
    </main>
  );
}
