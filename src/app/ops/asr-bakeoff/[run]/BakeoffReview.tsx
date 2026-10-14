"use client";

import { useId, useState, type FormEvent } from "react";
import { Button } from "@/components/ui/Button";

/** One engine's transcript of one window, as GET /ops/asr-bakeoff/{run} returns it. */
interface Output {
  label: string;
  status: string;
  text: string | null;
  engine?: string;
  engine_label?: string;
  new_processor?: boolean;
  detail?: string | null;
  latency_ms?: number | null;
  cost_usd?: number | null;
}

interface ErrorRate {
  rate: number | null;
}

interface Window {
  id: string;
  session_id: string;
  meeting_started_at: string | null;
  seq: number;
  start_ms: number;
  end_ms: number;
  speech_ratio: number | null;
  audio_url: string | null;
  reference_text: string | null;
  outputs: Output[];
  ratings: Record<string, { rater: string; rating: number | null; best: boolean }[]>;
  metrics?: {
    similarity: { a: string; b: string; word: number; char: number }[];
    reference_scores: { engine: string; wer: ErrorRate; cer: ErrorRate; latin: { recall: number | null } }[] | null;
  };
}

interface Summary {
  engine: string;
  label: string;
  new_processor: boolean;
  windows_ok: number;
  windows_failed: number;
  windows_skipped: number;
  errors: string[];
  mean_rating: number | null;
  ratings: number;
  best_picks: number;
  wer: number | null;
  cer: number | null;
  latin_recall: number | null;
  mean_word_similarity_to_others: number | null;
  mean_latency_ms: number | null;
  cost_usd: number;
}

interface Report {
  run_id: string;
  revealed: boolean;
  expires_at: string;
  meetings: { session_id: string; status: string; detail: string | null }[];
  windows: Window[];
  summary?: Summary[];
  notes?: string[];
}

type Draft = { ratings: Record<string, number>; best: string | null };

const clock = (ms: number) => {
  const s = Math.round(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};
const pct = (n: number | null | undefined) => (n === null || n === undefined ? "–" : `${Math.round(n * 1000) / 10}%`);

export function BakeoffReview({ runId }: { runId: string }) {
  const [secret, setSecret] = useState("");
  const [rater, setRater] = useState("");
  const [report, setReport] = useState<Report | null>(null);
  const [reveal, setReveal] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [references, setReferences] = useState<Record<string, string>>({});
  const [saved, setSaved] = useState<Record<string, string>>({});
  const secretId = useId();
  const raterId = useId();

  const call = async (path: string, init?: RequestInit) => {
    const res = await fetch(`/api/v1/ops/asr-bakeoff/${encodeURIComponent(runId)}${path}`, {
      ...init,
      headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
    });
    const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (res.status === 401) throw new Error("Wrong operator key.");
    if (!res.ok) throw new Error(typeof body?.detail === "string" ? body.detail : `The server answered ${res.status}.`);
    return body;
  };

  const load = async (withReveal = reveal) => {
    setLoading(true);
    setError(null);
    try {
      const body = (await call(withReveal ? "?reveal=1" : "")) as unknown as Report;
      setReport(body);
      setReveal(withReveal);
      // The reviewer's own earlier ratings come back as the starting draft.
      const next: Record<string, Draft> = {};
      const refs: Record<string, string> = {};
      for (const w of body.windows) {
        const mine: Draft = { ratings: {}, best: null };
        for (const [label, entries] of Object.entries(w.ratings)) {
          const own = entries.find((e) => e.rater === rater.trim());
          if (own?.rating) mine.ratings[label] = own.rating;
          if (own?.best) mine.best = label;
        }
        next[w.id] = mine;
        refs[w.id] = w.reference_text ?? "";
      }
      setDrafts(next);
      setReferences(refs);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't reach the server.");
    } finally {
      setLoading(false);
    }
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (secret) void load(reveal);
  };

  const saveRatings = async (w: Window) => {
    const draft = drafts[w.id] ?? { ratings: {}, best: null };
    setSaved((s) => ({ ...s, [w.id]: "Saving…" }));
    try {
      await call("/ratings", {
        method: "POST",
        body: JSON.stringify({ window_id: w.id, rater: rater.trim(), ratings: draft.ratings, best: draft.best }),
      });
      setSaved((s) => ({ ...s, [w.id]: "Ratings saved." }));
    } catch (err) {
      setSaved((s) => ({ ...s, [w.id]: err instanceof Error ? err.message : "Not saved." }));
    }
  };

  const saveReference = async (w: Window) => {
    setSaved((s) => ({ ...s, [w.id]: "Saving…" }));
    try {
      await call("/reference", { method: "PUT", body: JSON.stringify({ window_id: w.id, text: references[w.id] ?? "" }) });
      setSaved((s) => ({ ...s, [w.id]: "Reference saved. Reveal (or reload it) to see WER and CER." }));
    } catch (err) {
      setSaved((s) => ({ ...s, [w.id]: err instanceof Error ? err.message : "Not saved." }));
    }
  };

  const setRating = (windowId: string, label: string, value: number) =>
    setDrafts((d) => {
      const draft = d[windowId] ?? { ratings: {}, best: null };
      return { ...d, [windowId]: { ...draft, ratings: { ...draft.ratings, [label]: value } } };
    });
  const setBest = (windowId: string, label: string) =>
    setDrafts((d) => ({ ...d, [windowId]: { ...(d[windowId] ?? { ratings: {}, best: null }), best: label } }));

  return (
    <div className="mt-6 space-y-6">
      <form onSubmit={submit} className="space-y-4 rounded-2xl border border-[var(--line)] bg-[var(--surface)] p-5">
        <div className="grid gap-4 sm:grid-cols-2">
          <div>
            <label htmlFor={secretId} className="block text-[0.875rem] font-bold text-[var(--ink)]">
              Operator key
            </label>
            <p className="mt-0.5 text-[0.8125rem] text-[var(--muted)]">CRON_SECRET from the Vercel project.</p>
            <input
              id={secretId}
              type="password"
              autoComplete="off"
              value={secret}
              onChange={(e) => setSecret(e.target.value)}
              className="field mt-2 w-full text-start"
            />
          </div>
          <div>
            <label htmlFor={raterId} className="block text-[0.875rem] font-bold text-[var(--ink)]">
              Your name or initials
            </label>
            <p className="mt-0.5 text-[0.8125rem] text-[var(--muted)]">Ratings are kept per reviewer.</p>
            <input
              id={raterId}
              type="text"
              maxLength={40}
              value={rater}
              onChange={(e) => setRater(e.target.value)}
              className="field mt-2 w-full text-start"
            />
          </div>
        </div>
        <div className="flex flex-wrap gap-3">
          <Button type="submit" disabled={loading || !secret}>
            {loading ? "Loading…" : report ? "Reload" : "Load the windows"}
          </Button>
          {report ? (
            <Button type="button" variant="secondary" disabled={loading} onClick={() => void load(!reveal)}>
              {reveal ? "Hide the engines" : "Reveal the engines"}
            </Button>
          ) : null}
        </div>
        {error ? (
          <p role="alert" className="text-[0.8125rem] text-[var(--color-danger)]">
            {error}
          </p>
        ) : null}
      </form>

      {report ? (
        <section aria-label="Meetings" className="rounded-2xl border border-[var(--line)] bg-[var(--surface)] p-5 text-[0.8125rem]">
          <p className="text-[var(--muted)]">
            {report.windows.length} windows from {report.meetings.length} meetings. Kept until{" "}
            {new Date(report.expires_at).toLocaleDateString()}.
          </p>
          <ul className="mt-2 space-y-1">
            {report.meetings.map((m) => (
              <li key={m.session_id}>
                <code>{m.session_id}</code> · {m.status}
                {m.detail ? ` · ${m.detail}` : ""}
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {reveal && report?.summary ? <SummaryTable summary={report.summary} notes={report.notes ?? []} /> : null}

      {report?.windows.map((w) => {
        const draft = drafts[w.id] ?? { ratings: {}, best: null };
        return (
          <section
            key={w.id}
            aria-label={`Window ${w.seq} of meeting ${w.session_id}`}
            className="space-y-4 rounded-2xl border border-[var(--line)] bg-[var(--surface)] p-5"
          >
            <header>
              <h2 className="text-[1rem] font-bold text-[var(--ink)]">
                Window {w.seq} · {clock(w.start_ms)}–{clock(w.end_ms)}
              </h2>
              <p className="text-[0.75rem] text-[var(--muted)]">
                Meeting <code>{w.session_id}</code>
                {w.meeting_started_at ? ` · ${new Date(w.meeting_started_at).toLocaleString()}` : ""}
                {w.speech_ratio !== null ? ` · speech ${pct(w.speech_ratio)}` : ""}
              </p>
            </header>
            {w.audio_url ? (
              <audio controls preload="none" src={w.audio_url} className="w-full">
                <track kind="captions" />
              </audio>
            ) : (
              <p className="text-[0.8125rem] text-[var(--muted)]">The audio is not ready yet.</p>
            )}

            <ol className="space-y-3">
              {w.outputs.map((o) => (
                <li key={o.label} className="rounded-xl border border-[var(--line)] p-3">
                  <div className="flex flex-wrap items-center gap-3">
                    <span className="text-[0.9375rem] font-bold text-[var(--ink)]">{o.label}</span>
                    {o.engine_label ? (
                      <span className="text-[0.75rem] text-[var(--muted)]">
                        {o.engine_label}
                        {o.new_processor ? " · new data processor" : ""}
                        {o.latency_ms ? ` · ${Math.round(o.latency_ms / 100) / 10} s` : ""}
                        {o.cost_usd ? ` · ~$${o.cost_usd.toFixed(4)}` : ""}
                      </span>
                    ) : null}
                    {o.status === "ok" || o.status === "empty" ? (
                      <fieldset className="ms-auto flex items-center gap-1">
                        <legend className="sr-only">Rating for {o.label}</legend>
                        {[1, 2, 3, 4, 5].map((n) => (
                          <label key={n} className="flex items-center gap-0.5 text-[0.75rem]">
                            <input
                              type="radio"
                              name={`rate-${w.id}-${o.label}`}
                              checked={draft.ratings[o.label] === n}
                              onChange={() => setRating(w.id, o.label, n)}
                            />
                            {n}
                          </label>
                        ))}
                        <label className="ms-3 flex items-center gap-1 text-[0.75rem]">
                          <input
                            type="radio"
                            name={`best-${w.id}`}
                            checked={draft.best === o.label}
                            onChange={() => setBest(w.id, o.label)}
                          />
                          best
                        </label>
                      </fieldset>
                    ) : null}
                  </div>
                  {o.text ? (
                    <p dir="rtl" lang="he" className="mt-2 whitespace-pre-wrap text-start text-[0.9375rem] leading-relaxed text-[var(--ink)]">
                      {o.text}
                    </p>
                  ) : (
                    <p className="mt-2 text-[0.8125rem] text-[var(--muted)]">
                      {o.status === "empty" ? "(no speech)" : `(${o.status}${o.detail ? `: ${o.detail}` : ""})`}
                    </p>
                  )}
                </li>
              ))}
            </ol>

            <div className="flex flex-wrap items-center gap-3">
              <Button type="button" size="sm" disabled={!rater.trim()} onClick={() => void saveRatings(w)}>
                Save ratings
              </Button>
              {!rater.trim() ? <span className="text-[0.75rem] text-[var(--muted)]">Enter your name above to rate.</span> : null}
              {saved[w.id] ? (
                <span role="status" className="text-[0.75rem] text-[var(--muted)]">
                  {saved[w.id]}
                </span>
              ) : null}
            </div>

            <details>
              <summary className="cursor-pointer text-[0.8125rem] text-[var(--ink)]">Reference text (corrected transcript of this window)</summary>
              <textarea
                dir="rtl"
                lang="he"
                rows={6}
                value={references[w.id] ?? ""}
                onChange={(e) => setReferences((r) => ({ ...r, [w.id]: e.target.value }))}
                className="field mt-2 w-full text-start"
                aria-label={`Reference text for window ${w.seq}`}
              />
              <Button type="button" size="sm" variant="secondary" className="mt-2" onClick={() => void saveReference(w)}>
                Save reference
              </Button>
            </details>

            {reveal && w.metrics ? <WindowMetrics metrics={w.metrics} outputs={w.outputs} /> : null}
          </section>
        );
      })}
    </div>
  );
}

function SummaryTable({ summary, notes }: { summary: Summary[]; notes: string[] }) {
  return (
    <section aria-label="Engines" className="overflow-x-auto rounded-2xl border border-[var(--line)] bg-[var(--surface)] p-5">
      <h2 className="text-[1rem] font-bold text-[var(--ink)]">Engines</h2>
      <table className="mt-3 w-full text-start text-[0.75rem]">
        <thead>
          <tr className="text-[var(--muted)]">
            <th className="pe-3 text-start">Engine</th>
            <th className="pe-3 text-start">Avg rating</th>
            <th className="pe-3 text-start">Best</th>
            <th className="pe-3 text-start">WER</th>
            <th className="pe-3 text-start">CER</th>
            <th className="pe-3 text-start">English terms</th>
            <th className="pe-3 text-start">Agreement</th>
            <th className="pe-3 text-start">Latency</th>
            <th className="pe-3 text-start">Cost</th>
            <th className="text-start">Windows</th>
          </tr>
        </thead>
        <tbody>
          {summary.map((s) => (
            <tr key={s.engine} className="border-t border-[var(--line)] align-top">
              <td className="py-1 pe-3">
                {s.label}
                {s.new_processor ? <span className="block text-[var(--color-danger)]">new data processor</span> : null}
                {s.errors.map((e) => (
                  <span key={e} className="block text-[var(--muted)]">
                    {e}
                  </span>
                ))}
              </td>
              <td className="py-1 pe-3">{s.mean_rating ?? "–"} ({s.ratings})</td>
              <td className="py-1 pe-3">{s.best_picks}</td>
              <td className="py-1 pe-3">{pct(s.wer)}</td>
              <td className="py-1 pe-3">{pct(s.cer)}</td>
              <td className="py-1 pe-3">{pct(s.latin_recall)}</td>
              <td className="py-1 pe-3">{pct(s.mean_word_similarity_to_others)}</td>
              <td className="py-1 pe-3">{s.mean_latency_ms === null ? "–" : `${Math.round(s.mean_latency_ms / 100) / 10} s`}</td>
              <td className="py-1 pe-3">${s.cost_usd.toFixed(4)}</td>
              <td className="py-1">
                {s.windows_ok} ok{s.windows_failed ? `, ${s.windows_failed} failed` : ""}
                {s.windows_skipped ? `, ${s.windows_skipped} skipped` : ""}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <ul className="mt-3 list-disc ps-5 text-[0.75rem] text-[var(--muted)]">
        <li>Agreement: mean word-level similarity to the other engines on the same windows.</li>
        <li>English terms: Latin-script words of the references that the engine also wrote in Latin script.</li>
        {notes.map((n) => (
          <li key={n}>{n}</li>
        ))}
      </ul>
    </section>
  );
}

function WindowMetrics({ metrics, outputs }: { metrics: NonNullable<Window["metrics"]>; outputs: Output[] }) {
  const letter = (engine: string) => outputs.find((o) => o.engine === engine)?.label ?? engine;
  return (
    <details>
      <summary className="cursor-pointer text-[0.8125rem] text-[var(--ink)]">Metrics for this window</summary>
      {metrics.reference_scores ? (
        <ul className="mt-2 space-y-0.5 text-[0.75rem]">
          {metrics.reference_scores.map((s) => (
            <li key={s.engine}>
              {letter(s.engine)} · WER {pct(s.wer.rate)} · CER {pct(s.cer.rate)} · English terms {pct(s.latin.recall)}
            </li>
          ))}
        </ul>
      ) : (
        <p className="mt-2 text-[0.75rem] text-[var(--muted)]">No reference saved: WER and CER need one.</p>
      )}
      <ul className="mt-2 space-y-0.5 text-[0.75rem] text-[var(--muted)]">
        {metrics.similarity.map((p) => (
          <li key={`${p.a}|${p.b}`}>
            {letter(p.a)} ↔ {letter(p.b)}: words {pct(p.word)}, characters {pct(p.char)}
          </li>
        ))}
      </ul>
    </details>
  );
}
