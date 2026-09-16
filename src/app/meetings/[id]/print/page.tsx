"use client";

import { use, useEffect, useState } from "react";
import { Spinner } from "@/components/ui/Spinner";
import { formatClock, formatDate, formatLongDateTime } from "@/lib/format";
import { useT } from "@/lib/i18n/client";
import { dirFor, type Locale } from "@/lib/i18n/config";
import { translate, type TKey, type Vars } from "@/lib/i18n/translate";
import { ApiError, api } from "@/lib/store";
import {
  lengthLabel,
  orderedSections,
  sectionLabel,
  speakerLookup,
  templateLabel,
  toWorkspace,
  type DetailPayload,
  type Workspace,
} from "@/components/meetings/detail";

/**
 * PDF export, by way of the browser's own print-to-PDF. FR-MTG-004, NFR-005.
 *
 * A server-side PDF library would have to be taught right-to-left layout and
 * bidirectional text — Hebrew with Latin product names inside it — and gets it
 * wrong; the browser already gets it right. So this page lays the meeting out
 * for paper and opens the print dialog, where "Save as PDF" is the export.
 *
 * It carries what every export carries: the summary's four parts and its
 * template sections (the primary version, §10.5), the action items with owner
 * and due date, and the transcript under the speakers' names (FR-ASR-013).
 *
 * C22: the printed document is written in the meeting's language — its
 * headings, dates and direction — exactly as the DOCX, TXT and subtitle
 * exports are (exportDocx.ts). Only the on-screen chrome around it (the print
 * button, loading and errors) follows the interface language.
 */
export default function PrintPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const t = useT();
  const [ws, setWs] = useState<Workspace | null>(null);
  const [failure, setFailure] = useState<TKey | null>(null);

  useEffect(() => {
    let cancelled = false;
    api<DetailPayload>(`/sessions/${id}?include=utterances`)
      .then((d) => !cancelled && setWs(toWorkspace(d)))
      .catch((err) => {
        if (cancelled) return;
        setFailure(
          err instanceof ApiError && err.status === 403
            ? "mtg.print.forbidden"
            : err instanceof ApiError && (err.status === 404 || err.status === 410)
              ? "mtg.print.gone"
              : "mtg.print.failed",
        );
      });
    return () => {
      cancelled = true;
    };
  }, [id]);

  // Once laid out, open the dialog — after a frame, so fonts and layout are in.
  useEffect(() => {
    if (!ws) return;
    const timer = window.setTimeout(() => window.print(), 400);
    return () => window.clearTimeout(timer);
  }, [ws]);

  if (failure) {
    return (
      <p role="alert" className="p-8 text-center text-[0.875rem] text-[var(--muted)]">
        {t(failure)}
      </p>
    );
  }
  if (!ws) {
    return (
      <div className="grid min-h-dvh place-items-center">
        <Spinner label={t("mtg.print.preparing")} />
      </div>
    );
  }

  // The document's own language (see the note above).
  const doc: Locale = ws.language;
  const d = (key: TKey, vars?: Vars) => translate(doc, key, vars);

  const speakerOf = speakerLookup(ws.participants);
  const nameOf = (pid: string | null) => ws.participants.find((p) => p.id === pid)?.displayName ?? null;
  const s = ws.summary;
  const lists = s
    ? ([
        [d("mtg.parts.keyPoints"), s.keyPoints],
        [d("mtg.parts.decisions"), s.decisions],
        [d("mtg.parts.openQuestions"), s.openQuestions],
        ...orderedSections(s.template, s.sections).map(([k, v]) => [sectionLabel(k, doc), v] as const),
      ] as const)
    : [];
  const actions = ws.actions.filter((a) => a.status !== "dismissed");

  return (
    <main
      id="main"
      lang={doc}
      className="mx-auto max-w-3xl bg-white px-8 py-8 text-[#0f172a] print:max-w-none print:p-0"
      dir={dirFor(doc)}
    >
      <div className="mb-6 flex justify-end print:hidden" lang={t.locale} dir={t.dir}>
        <button
          type="button"
          onClick={() => window.print()}
          className="rounded-xl bg-[var(--color-brand-600)] px-4 py-2 text-[0.875rem] font-bold text-white"
        >
          {t("mtg.print.print")}
        </button>
      </div>

      <h1 className="text-[1.5rem] font-extrabold" dir="auto">
        {ws.title || d("mtg.common.meeting")}
      </h1>
      <p className="mt-1 text-[0.8125rem] text-[#475569]">
        {/* A printout is read away from the day it was made: the full date, never "today". */}
        {formatLongDateTime(ws.startedAt, doc)}
        {ws.participants.length ? ` · ${ws.participants.map((p) => p.displayName).join(", ")}` : ""}
      </p>

      {s ? (
        <section className="mt-6">
          <h2 className="text-[1rem] font-bold">
            {d("mtg.common.summary")}{" "}
            <span className="text-[0.75rem] font-normal text-[#64748b]">
              ({templateLabel(s.template, doc)} · {lengthLabel(s.length, doc)})
            </span>
          </h2>
          <p className="mt-1 whitespace-pre-line text-[0.875rem] leading-6" dir="auto">
            {s.overview.text}
          </p>
          {lists.map(([label, items]) =>
            items.length ? (
              <div key={label} className="mt-3 break-inside-avoid">
                <h3 className="text-[0.875rem] font-bold">{label}</h3>
                <ul className="mt-1 list-disc space-y-0.5 ps-5 text-[0.875rem] leading-6">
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
        <section className="mt-6 break-inside-avoid">
          <h2 className="text-[1rem] font-bold">{d("mtg.common.tasks")}</h2>
          <ul className="mt-1 space-y-1 text-[0.875rem] leading-6">
            {actions.map((a) => (
              <li key={a.id} className="flex gap-2">
                <span aria-hidden>{a.status === "done" ? "☑" : "☐"}</span>
                <span dir="auto">
                  {a.text}
                  <span className="text-[#64748b]">
                    {" "}
                    — {nameOf(a.ownerParticipantId) ?? d("mtg.common.noOwner")}
                    {a.dueDate ? d("mtg.print.due", { date: formatDate(a.dueDate, doc) }) : ""}
                  </span>
                </span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <section className="mt-8">
        <h2 className="text-[1rem] font-bold">{d("mtg.common.transcript")}</h2>
        <ol className="mt-2 space-y-2">
          {ws.utterances.map((u) => (
            <li key={u.id} className="break-inside-avoid text-[0.8125rem] leading-6">
              <span className="text-[#64748b]" dir="ltr">
                [{formatClock(u.startMs)}]
              </span>{" "}
              <span className="font-bold">
                <bdi>{speakerOf(u)?.displayName ?? u.speakerLabel ?? d("mtg.common.speaker")}</bdi>:
              </span>{" "}
              <span dir="auto">{u.text}</span>
            </li>
          ))}
        </ol>
      </section>
    </main>
  );
}
