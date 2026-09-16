"use client";

import { use, useEffect, useRef, useState } from "react";
import { BrandLockup } from "@/lib/brand";
import { Spinner } from "@/components/ui/Spinner";
import { formatClock, formatDateTime, formatLongDateTime } from "@/lib/format";
import { useT } from "@/lib/i18n/client";
import { api } from "@/lib/store";
import { SECTION_ORDER, sectionLabel } from "@/components/meetings/detail";

/**
 * The read-only view behind a public share link. FR-MTG-005, FR-MTG-007.
 *
 * No account and no app shell: whoever holds the link sees this meeting — or,
 * for a clip, this stretch of it — and nothing else. A clip plays its own
 * excerpt, cut from the recording by the server; the rest of the meeting's
 * audio is never sent to this page. The banner states what kind of link it is
 * and when it stops working, because "anyone with the link" is a different
 * promise from "only you".
 *
 * C22: the page's words and direction are the viewer's interface language (the
 * root layout's <html lang dir>); the meeting's own text keeps dir="auto".
 */

interface Block {
  text: string;
  person?: string;
}

interface PublicShare {
  title: string;
  session_title: string;
  started_at: string | null;
  language: string;
  expires_at: string | null;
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
  utterances: { id: string; speaker_label: string | null; start_ms: number; end_ms: number; text: string }[];
  participants: { speaker_label: string | null; display_name: string }[];
}

export default function PublicSharePage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = use(params);
  const t = useT();
  const [data, setData] = useState<PublicShare | null>(null);
  const [state, setState] = useState<"loading" | "ready" | "gone" | "error">("loading");
  const media = useRef<HTMLMediaElement | null>(null);

  useEffect(() => {
    let cancelled = false;
    let timer: number | undefined;
    let polls = 0;
    const load = () =>
      api<PublicShare>(`/public/shares/${encodeURIComponent(token)}`)
        .then((d) => {
          if (cancelled) return;
          setData(d);
          setState("ready");
          // A clip still being cut: check again until its excerpt is ready.
          if (d.clip_status === "pending" && polls++ < 60) timer = window.setTimeout(load, 5000);
        })
        .catch((err: { status?: number }) => !cancelled && setState(err?.status === 404 ? "gone" : "error"));
    void load();
    return () => {
      cancelled = true;
      if (timer) window.clearTimeout(timer);
    };
  }, [token]);

  if (state === "loading") {
    return (
      <main id="main" className="grid min-h-dvh place-items-center bg-[var(--page)]">
        <Spinner label={t("mtg.shared.loading")} />
      </main>
    );
  }

  if (state !== "ready" || !data) {
    return (
      <main id="main" className="grid min-h-dvh place-items-center bg-[var(--page)] px-6">
        <div className="surface max-w-sm p-8 text-center">
          <BrandLockup size={40} />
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

  return (
    <main id="main" className="min-h-dvh bg-[var(--page)]">
      <div className="mx-auto max-w-3xl px-6 py-8">
        <BrandLockup size={32} />

        <div className="mt-6 rounded-xl border border-[var(--color-brand-200)] bg-[var(--tint-brand)] px-4 py-2.5 text-[0.8125rem] text-[var(--ink-2)]">
          {clip ? t("mtg.shared.clipBanner") : t("mtg.shared.meetingBanner")}
          {t("mtg.shared.readOnly")}
          {/* A deadline, so the full date and the hour — never "today". */}
          {data.expires_at ? t("mtg.shared.validUntil", { date: formatLongDateTime(data.expires_at, t.locale) }) : ""}
        </div>

        <h1 className="mt-5 text-[1.5rem] font-extrabold text-[var(--ink)]" dir="auto">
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
        ) : clip ? (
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
          <section className="surface mt-6 p-5">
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

        <section className="surface mt-6 p-5">
          <h2 className="mb-3 text-[0.875rem] font-bold text-[var(--muted)]">{t("mtg.common.transcript")}</h2>
          <ol className="space-y-3">
            {data.utterances.map((u) => (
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
        </section>
      </div>
    </main>
  );
}
