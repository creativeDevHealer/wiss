"use client";

import Link from "next/link";
import { Sparkles } from "@/components/icons";
import { formatClock, formatDate } from "@/lib/format";
import { useT } from "@/lib/i18n/client";
import { useStore } from "@/lib/store";
import type { AskCitation, AskResult } from "@/lib/ask";

/**
 * A cross-meeting answer, with the meetings it drew on named and linked.
 *
 * FR-ASK-002: every source is one click from the line it came from — each
 * timestamp opens the meeting scrolled to that utterance. FR-SUM-022 / §11.3:
 * an answer the retrieval could not support says so and names what was
 * searched — how many meetings, and between which dates. It never falls back
 * on the model's general knowledge; the user's premise is that they do not
 * remember what was said.
 */
export function AskAnswer({ result, error }: { result: AskResult | null; error?: string | null }) {
  const t = useT();
  const { sessions } = useStore();

  if (error) {
    return (
      <p role="alert" className="text-[0.875rem] leading-6 text-[var(--color-danger)]">
        {error}
      </p>
    );
  }
  if (!result) return null;

  // Grouped by meeting, in the order the answer first cites each.
  const groups: { sessionId: string; cites: AskCitation[] }[] = [];
  for (const c of result.citations) {
    const g = groups.find((x) => x.sessionId === c.session_id);
    if (g) g.cites.push(c);
    else groups.push({ sessionId: c.session_id, cites: [c] });
  }
  const titleOf = (g: { sessionId: string; cites: AskCitation[] }) =>
    g.cites[0]?.session_title || sessions.find((s) => s.id === g.sessionId)?.title || t("mtg.common.meeting");

  const range =
    result.searched.from || result.searched.to
      ? t("mtg.ask.range", {
          from: result.searched.from ? formatDate(result.searched.from, t.locale) : t("mtg.ask.rangeStart"),
          to: result.searched.to ? formatDate(result.searched.to, t.locale) : t("mtg.ask.rangeToday"),
        })
      : "";

  return (
    <div>
      <div className="mb-1 inline-flex items-center gap-1.5 text-[0.75rem] font-bold text-[var(--accent-brand-strong)]">
        <Sparkles size={13} />
        {t("mtg.ask.label")}
      </div>

      {result.found ? (
        <p className="whitespace-pre-line text-[0.875rem] leading-6 text-[var(--ink-2)]" dir="auto">
          {result.answer}
        </p>
      ) : result.searched.sessions === 0 ? (
        // No transcribed meeting at all, or none inside the chosen range: two different next steps.
        <p className="text-[0.875rem] leading-6 text-[var(--ink-2)]">
          {range ? t("mtg.ask.noSessionsInRange", { range }) : t("mtg.ask.noSessions")}
        </p>
      ) : (
        <p className="text-[0.875rem] leading-6 text-[var(--ink-2)]">
          {t.rich("mtg.ask.notFound", { count: <bdi>{result.searched.sessions}</bdi>, range })}
        </p>
      )}

      {result.found && groups.length > 0 ? (
        <ul className="mt-2.5 space-y-1.5 border-t border-[var(--line)] pt-2.5" aria-label={t("mtg.ask.sources")}>
          {groups.map((g) => (
            <li key={g.sessionId} className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[0.8125rem]">
              <Link href={`/meetings/${g.sessionId}`} className="font-bold text-[var(--accent-brand-strong)] hover:underline">
                <bdi>{titleOf(g)}</bdi>
              </Link>
              {g.cites[0]?.session_date ? (
                <span className="text-[0.75rem] text-[var(--muted)]">{formatDate(g.cites[0].session_date, t.locale)}</span>
              ) : null}
              {g.cites.map((c) => (
                <Link
                  key={c.utterance_id}
                  href={`/meetings/${g.sessionId}?u=${encodeURIComponent(c.utterance_id)}`}
                  title={c.quote}
                  className="rounded bg-[var(--surface)] px-1.5 py-0.5 text-[0.6875rem] font-bold text-[var(--accent-brand-strong)] hover:underline"
                >
                  <bdi dir="ltr">{formatClock(c.start_ms)}</bdi>
                </Link>
              ))}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
