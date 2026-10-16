"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { CircleCheck, CircleHelp, ClipboardText, FileText, Lightbulb, ListChecks, Mail, Send, Sparkles } from "@/components/icons";
import { Spinner } from "@/components/ui/Spinner";
import { formatClock, formatDate } from "@/lib/format";
import { useT } from "@/lib/i18n/client";
import type { TKey } from "@/lib/i18n/translate";
import { API, api, useStore } from "@/lib/store";
import { HUES, type Hue } from "./hues";

/**
 * Chat over one meeting — the "Ask Wiss" tab. FR-SUM-020–023, C13, C17.
 *
 * The answer streams in as the model writes it (SSE), shown as a draft; when
 * it ends, the server's gated answer replaces the draft — citations checked,
 * or an honest "not in this meeting". Quick actions ask for the derived
 * artefacts directly: a client-ready recap, a follow-up email draft, every
 * question the other side asked. Reference documents from the knowledge base
 * that an answer used are named under it.
 *
 * Laid out as a chat: the conversation fills the panel from the bottom up, the
 * question box is pinned to the bottom under a rule, its send button at the
 * inline end, and the suggestions sit right over it — the three starter
 * questions and the quick actions as chips before the first question, the
 * quick actions alone after it. Before the first question a short greeting
 * sits over them, not a hero card in an empty panel. Before there is a
 * transcript everything looks the same, and a question says what it waits for.
 */

interface Citation {
  utterance_id: string;
  start_ms: number;
  quote: string;
  source?: "live";
}
interface Source {
  label: string;
  document_id: string;
  filename: string;
}
interface Result {
  answer: string;
  found: boolean;
  citations: Citation[];
  sources: Source[];
  searched: { sessions: number; from: string | null; to: string | null };
  provisional?: boolean;
}
interface Message {
  key: string;
  role: "user" | "ai";
  text: string;
  state?: "streaming" | "done" | "notfound" | "error";
  stage?: string;
  citations?: Citation[];
  sources?: Source[];
  searched?: Result["searched"];
  provisional?: boolean;
}

type Intent = "answer" | "recap" | "follow_up_email" | "prospect_questions";

/** The existing app's three starter questions, each sent as it reads. */
const STARTERS: TKey[] = ["mtg.chat.chipPoints", "mtg.chat.chipDecisions", "mtg.chat.chipActions"];
/** Each starter's icon and hue, matching the summary part it asks about. */
const STARTER_LOOKS: { icon: ReactNode; hue: Hue }[] = [
  { icon: <Lightbulb size={14} />, hue: "blue" },
  { icon: <CircleCheck size={14} />, hue: "teal" },
  { icon: <ListChecks size={14} />, hue: "violet" },
];

/** The label is also the question sent, in the interface language; the intent drives the server. */
const QUICK: { intent: Intent; label: TKey }[] = [
  { intent: "recap", label: "mtg.chat.quickRecap" },
  { intent: "follow_up_email", label: "mtg.chat.quickFollowUp" },
  { intent: "prospect_questions", label: "mtg.chat.quickQuestions" },
];
const QUICK_ICON: Partial<Record<Intent, ReactNode>> = {
  recap: <ClipboardText size={13} />,
  follow_up_email: <Mail size={13} />,
  prospect_questions: <CircleHelp size={13} />,
};

/** Inline citation markers come out of the draft; a half-written one at the end too. */
function cleanDraft(text: string): string {
  return text
    .replace(/\s*\[([0-9A-HJKMNP-TV-Z]{26}|K\d{1,2})\]/g, "")
    .replace(/\s*\[[0-9A-Z]*$/, "")
    .replace(/^NOT_FOUND\s*$/, "");
}

function errorKey(code: string): TKey {
  if (code === "rate_limited") return "mtg.chat.errRateLimited";
  if (code === "plan_required") return "mtg.chat.errPlanRequired";
  if (code === "not_configured") return "mtg.chat.errNotConfigured";
  if (code === "not_found") return "mtg.chat.errNotFound";
  return "mtg.chat.errGeneric";
}

let seq = 0;
const nextKey = () => `m${++seq}`;

export function ChatPanel({
  sessionId,
  enabled,
  onCite,
  phase = "final",
}: {
  sessionId: string;
  /** False until authorized live captions or a final transcript are available. */
  enabled: boolean;
  phase?: "live" | "processing" | "final" | "waiting";
  onCite: (uid: string, liveStartMs?: number) => void;
}) {
  const t = useT();
  const { user } = useStore();
  const [messages, setMessages] = useState<Message[]>([]);
  const [history, setHistory] = useState<"loading" | "ready" | "failed">("loading");
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);
  const [waiting, setWaiting] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), [sessionId]);
  useEffect(() => { if (enabled) setWaiting(false); }, [enabled]);

  // FR-SUM-023: the conversation persists per meeting.
  useEffect(() => {
    let cancelled = false;
    setHistory("loading");
    api<{
      data: { question: string; answer: string; citations: Citation[] | null; sources: Source[] | null; provisional?: boolean }[];
    }>(`/chat?session_id=${encodeURIComponent(sessionId)}&limit=20`)
      .then((page) => {
        if (cancelled) return;
        const turns = [...page.data].reverse();
        setMessages((current) =>
          current.length
            ? current
            : turns.flatMap((turn) => [
                { key: nextKey(), role: "user" as const, text: turn.question },
                {
                  key: nextKey(),
                  role: "ai" as const,
                  text: turn.answer,
                  state: turn.answer ? ("done" as const) : ("notfound" as const),
                  citations: turn.citations ?? [],
                  sources: turn.sources ?? [],
                  provisional: turn.provisional ?? turn.citations?.some(c => c.source === "live"),
                },
              ]),
        );
        setHistory("ready");
      })
      .catch(() => !cancelled && setHistory("failed"));
    return () => {
      cancelled = true;
    };
  }, [sessionId]);

  // The newest message stays in view — scrolling the panel, never the page.
  useEffect(() => {
    const box = scroller.current;
    if (box && messages.length) box.scrollTop = box.scrollHeight;
  }, [messages]);

  const update = (key: string, patch: Partial<Message> | ((m: Message) => Partial<Message>)) =>
    setMessages((ms) => ms.map((m) => (m.key === key ? { ...m, ...(typeof patch === "function" ? patch(m) : patch) } : m)));

  function finish(key: string, r: Result) {
    update(key, {
      text: r.found ? r.answer : "",
      state: r.found ? "done" : "notfound",
      citations: r.citations,
      sources: r.sources,
      searched: r.searched,
      stage: undefined,
      provisional: r.provisional ?? r.citations.some(c => c.source === "live"),
    });
  }

  async function send(question: string, intent: Intent) {
    const q = question.trim();
    if (!q || busy) return;
    if (!enabled) {
      setWaiting(true);
      return;
    }
    const aiKey = nextKey();
    const controller = new AbortController();
    request.current = controller;
    setMessages((m) => [
      ...m,
      { key: nextKey(), role: "user", text: q },
      { key: aiKey, role: "ai", text: "", state: "streaming", stage: t("mtg.chat.searching") },
    ]);
    setDraft("");
    setBusy(true);
    try {
      const res = await fetch(`${API}/sessions/${sessionId}/chat`, {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json", accept: "text/event-stream" },
        body: JSON.stringify({ message: q, intent }),
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      if (!res.ok) {
        const problem = (await res.json().catch(() => ({}))) as { code?: string };
        update(aiKey, { state: "error", text: t(errorKey(problem.code ?? "internal_error")), stage: undefined });
        return;
      }
      if (!res.body || !(res.headers.get("content-type") ?? "").includes("text/event-stream")) {
        finish(aiKey, (await res.json()) as Result);
        return;
      }
      // Server-sent events over a POST: read the frames by hand.
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let raw = "";
      let ended = false;
      while (!ended) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let cut: number;
        while ((cut = buffer.indexOf("\n\n")) >= 0) {
          const frame = buffer.slice(0, cut);
          buffer = buffer.slice(cut + 2);
          const event = frame.match(/^event: (.+)$/m)?.[1] ?? "message";
          const dataLine = frame.match(/^data: (.*)$/m)?.[1];
          if (!dataLine) continue;
          const data = JSON.parse(dataLine) as Record<string, unknown>;
          if (event === "status") {
            update(aiKey, { stage: t(data.stage === "generating" ? "mtg.chat.writing" : "mtg.chat.searching") });
          } else if (event === "delta") {
            raw += String(data.text ?? "");
            update(aiKey, { text: cleanDraft(raw) });
          } else if (event === "done") {
            finish(aiKey, data as unknown as Result);
            ended = true;
          } else if (event === "error") {
            update(aiKey, { state: "error", text: t(errorKey(String(data.code ?? ""))), stage: undefined });
            ended = true;
          }
        }
      }
      if (!ended) {
        update(aiKey, (m) => (m.state === "streaming" ? { state: "error", text: t(errorKey("")), stage: undefined } : {}));
      }
    } catch {
      if (!controller.signal.aborted) update(aiKey, { state: "error", text: t(errorKey("")), stage: undefined });
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  async function copy(m: Message) {
    try {
      await navigator.clipboard.writeText(m.text);
      setCopied(m.key);
      window.setTimeout(() => setCopied(null), 2000);
    } catch {
      /* clipboard blocked; the text is on screen to select */
    }
  }

  // The suggestions, by the box: the three starter questions and the quick
  // actions as one set of chips before the first question; the quick actions
  // alone once there is a conversation.
  const chip =
    "inline-flex items-center gap-1.5 rounded-full border border-[var(--line)] bg-[var(--surface)] px-3 py-1.5 text-start text-[0.75rem] leading-4 text-[var(--ink-2)] transition hover:border-[var(--color-brand-300)] hover:text-[var(--accent-brand-strong)] disabled:opacity-60";
  const starters = (
    <div role="group" aria-label={t("mtg.chat.suggestionsLabel")} className="flex flex-wrap gap-1.5">
      {STARTERS.map((key, i) => {
        const starter = STARTER_LOOKS[i % STARTER_LOOKS.length];
        return (
          <button key={key} type="button" onClick={() => void send(t(key), "answer")} disabled={busy || !enabled} className={chip}>
            <span aria-hidden className={`shrink-0 ${HUES[starter.hue].ink}`}>{starter.icon}</span>
            {t(key)}
          </button>
        );
      })}
    </div>
  );
  const quickActions = (
    <div role="group" aria-label={t("mtg.chat.quickLabel")} className="flex flex-wrap gap-1.5">
      {QUICK.map((q) => (
        <button key={q.intent} type="button" onClick={() => void send(t(q.label), q.intent)} disabled={busy || !enabled} className={chip}>
          <span aria-hidden className="shrink-0 text-[var(--accent-brand)]">{QUICK_ICON[q.intent]}</span>
          {t(q.label)}
        </button>
      ))}
    </div>
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <p role="status" className="border-b border-[var(--line)] px-4 py-2 text-[0.75rem] text-[var(--muted)] lg:px-6">
        {t(phase === "final" ? "mtg.chat.finalReady" : phase === "processing" ? "mtg.chat.processingLive"
          : enabled ? "mtg.chat.liveContext" : "mtg.chat.waitingLive")}
      </p>
      <div ref={scroller} className="flex min-h-0 flex-1 flex-col overflow-y-auto scroll-thin px-4 py-5 lg:px-6" aria-live="polite">
        {history === "loading" ? (
          <p className="m-auto flex items-center gap-2 py-6 text-[0.8125rem] text-[var(--muted)]">
            <Spinner size={13} /> {t("mtg.chat.loading")}
          </p>
        ) : messages.length === 0 ? (
          // Before the first question: a short greeting at the foot of the
          // panel, right over the suggestions and the box — where the eye is.
          <div className="mt-auto flex items-start gap-3">
            <span aria-hidden className="grid size-9 shrink-0 place-items-center rounded-xl bg-[image:var(--ai-gradient)] text-white forced-colors:bg-none">
              <Sparkles size={18} />
            </span>
            <div className="min-w-0 pt-0.5">
              {/* The greeting only with a name: "Hi !" would read as a bug. */}
              {user.displayName ? (
                <p className="text-[0.9375rem] font-bold leading-6 text-[var(--ink)]">
                  {t("mtg.chat.greeting", { name: user.displayName.split(" ")[0] })}
                </p>
              ) : null}
              <p className="text-[0.8125rem] leading-5 text-[var(--muted)]">{t("mtg.chat.askAnything")}</p>
              {waiting || history === "failed" ? (
                <p className="mt-2 text-[0.75rem] leading-5 text-[var(--muted)]">
                  {waiting ? t("mtg.chat.emptyDisabled") : null}
                  {history === "failed" ? <span className="block">{t("mtg.chat.historyFailed")}</span> : null}
                </p>
              ) : null}
            </div>
          </div>
        ) : (
          <div className="mt-auto space-y-4">
            {messages.map((m) =>
              m.role === "user" ? (
                <div key={m.key} className="flex justify-end">
                  <p
                    dir="auto"
                    className="max-w-[85%] whitespace-pre-line break-words rounded-2xl rounded-ee-md bg-[var(--color-brand-600)] px-3.5 py-2 text-[0.875rem] leading-6 text-white"
                  >
                    {m.text}
                  </p>
                </div>
              ) : (
                <div key={m.key} className="flex items-start gap-2.5">
                  <span aria-hidden className="mt-0.5 grid size-7 shrink-0 place-items-center rounded-lg bg-[image:var(--ai-gradient)] text-white forced-colors:bg-none">
                    <Sparkles size={14} />
                  </span>
                  <div
                    aria-busy={m.state === "streaming" || undefined}
                    className={`min-w-0 flex-1 rounded-2xl rounded-ss-md px-3.5 py-2.5 text-[0.875rem] leading-6 ${
                      m.state === "error"
                        ? "bg-[var(--color-danger-soft)] text-[var(--color-danger)]"
                        : "bg-[var(--sunken)] text-[var(--ink)]"
                    }`}
                  >
                    {m.provisional ? <span className="mb-1 block text-[0.6875rem] text-[var(--muted)]">{t("cap.live.notes.draft")}</span> : null}
                    {m.state === "streaming" ? (
                      <span className="mb-1 flex items-center gap-1.5 text-[0.6875rem] text-[var(--muted)]">
                        <Spinner size={11} /> {m.stage}
                      </span>
                    ) : null}
                    {m.state === "notfound" ? (
                      // §11.3: say so, and name what was searched. Never an answer
                      // from general knowledge.
                      <span>
                        {t("mtg.chat.notFound", {
                          date: m.searched?.from ? ` (${formatDate(m.searched.from, t.locale)})` : "",
                        })}
                      </span>
                    ) : (
                      <span dir="auto" className="block whitespace-pre-line break-words">
                        {m.text}
                      </span>
                    )}
                    {/* FR-SUM-021: timestamps, one click from the line. */}
                    {m.state === "done" && (m.citations?.length || m.sources?.length) ? (
                      <span className="mt-2 flex flex-wrap items-center gap-1.5">
                        {m.citations?.map((c) => (
                          <button
                            key={c.utterance_id}
                            type="button"
                            onClick={() => onCite(c.utterance_id, c.source === "live" ? c.start_ms : undefined)}
                            title={c.quote}
                            className="rounded bg-[var(--surface)] px-1.5 py-0.5 text-[0.6875rem] font-bold text-[var(--accent-brand-strong)] hover:underline"
                          >
                            <bdi dir="ltr">{formatClock(c.start_ms)}</bdi>
                          </button>
                        ))}
                        {m.sources?.map((s) => (
                          <span
                            key={s.document_id}
                            className="inline-flex items-center gap-1 rounded bg-[var(--surface)] px-1.5 py-0.5 text-[0.6875rem] text-[var(--muted)]"
                          >
                            <FileText size={11} /> <bdi>{s.filename}</bdi>
                          </span>
                        ))}
                      </span>
                    ) : null}
                    {m.state === "done" && m.text ? (
                      <button
                        type="button"
                        onClick={() => void copy(m)}
                        className="mt-1 block text-[0.6875rem] text-[var(--muted)] hover:underline"
                      >
                        {copied === m.key ? t("mtg.common.copied") : t("mtg.common.copy")}
                      </button>
                    ) : null}
                  </div>
                </div>
              ),
            )}
          </div>
        )}
      </div>

      <div className="shrink-0 space-y-2.5 border-t border-[var(--line)] px-4 py-3 lg:px-6">
        {history !== "loading" && messages.length === 0 ? starters : null}
        {history !== "loading" ? quickActions : null}
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void send(draft, "answer");
          }}
          className="flex items-center gap-2"
        >
          <input
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            placeholder={t("mtg.chat.askPlaceholder")}
            aria-label={t("mtg.chat.inputLabel")}
            dir="auto"
            className="h-11 min-w-0 flex-1 rounded-xl border border-[var(--line)] bg-[var(--sunken)] px-4 text-[0.875rem] text-[var(--ink)] outline-none transition placeholder:text-[var(--faint)] focus:bg-[var(--surface)] focus:ring-2 focus:ring-[var(--color-brand-300)]"
          />
          <button
            type="submit"
            aria-label={t("mtg.common.send")}
            disabled={busy || !enabled || !draft.trim()}
            className="grid size-11 shrink-0 place-items-center rounded-xl bg-[var(--color-brand-600)] text-white transition hover:bg-[var(--color-brand-700)] disabled:opacity-60"
          >
            {busy ? <Spinner size={16} /> : <Send size={17} className="rtl:-scale-x-100" />}
          </button>
        </form>
      </div>
    </div>
  );
}
