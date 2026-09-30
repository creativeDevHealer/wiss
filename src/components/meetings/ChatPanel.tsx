"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { CircleCheck, FileText, Lightbulb, ListChecks, Sparkles } from "@/components/icons";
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
 * Laid out as the existing app: before the first question, a tinted sparkles
 * tile, one muted line and three starter chips, centred near the top; the
 * question box pinned to the bottom under a rule, its send button at the inline
 * end. The quick actions are small links under the chips. Before there is a
 * transcript everything looks the same, and a question says what it waits for.
 */

interface Citation {
  utterance_id: string;
  start_ms: number;
  quote: string;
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
}: {
  sessionId: string;
  /** False until the meeting has a transcript to talk about. */
  enabled: boolean;
  onCite: (uid: string) => void;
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

  // FR-SUM-023: the conversation persists per meeting.
  useEffect(() => {
    let cancelled = false;
    setHistory("loading");
    api<{
      data: { question: string; answer: string; citations: Citation[] | null; sources: Source[] | null }[];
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
      });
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
      update(aiKey, { state: "error", text: t(errorKey("")), stage: undefined });
    } finally {
      setBusy(false);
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

  const quickActions = (className: string) => (
    <div role="group" aria-label={t("mtg.chat.quickLabel")} className={`flex flex-wrap items-center gap-x-3 gap-y-1 text-[0.75rem] ${className}`}>
      {QUICK.map((q) => (
        <button
          key={q.intent}
          type="button"
          onClick={() => void send(t(q.label), q.intent)}
          disabled={busy}
          className="text-[var(--muted)] underline-offset-2 transition hover:text-[var(--accent-brand-strong)] hover:underline disabled:opacity-50"
        >
          {t(q.label)}
        </button>
      ))}
    </div>
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div ref={scroller} className="min-h-0 flex-1 overflow-y-auto scroll-thin px-4 py-6 lg:px-6" aria-live="polite">
        {history === "loading" ? (
          <p className="flex items-center justify-center gap-2 py-6 text-[0.8125rem] text-[var(--muted)]">
            <Spinner size={13} /> {t("mtg.chat.loading")}
          </p>
        ) : messages.length === 0 ? (
          <div className="flex flex-col items-center rounded-2xl bg-[image:var(--ai-wash)] px-5 pb-6 pt-7 text-center">
            <span aria-hidden className="grid size-12 place-items-center rounded-2xl bg-[image:var(--ai-gradient)] text-white shadow-[var(--shadow-pop)] forced-colors:bg-none">
              <Sparkles size={22} />
            </span>
            {/* The greeting only with a name: "Hi !" would read as a bug. */}
            {user.displayName ? (
              <p className="mt-3 text-[1.0625rem] font-bold text-[var(--ink)]">
                {t("mtg.chat.greeting", { name: user.displayName.split(" ")[0] })}
              </p>
            ) : null}
            <p className={`${user.displayName ? "mt-0.5" : "mt-3"} text-[0.875rem] text-[var(--ink-2)]`}>{t("mtg.chat.askAnything")}</p>
            <div role="group" aria-label={t("mtg.chat.suggestionsLabel")} className="mt-4 flex max-w-lg flex-wrap justify-center gap-2">
              {STARTERS.map((key, i) => {
                const starter = STARTER_LOOKS[i % STARTER_LOOKS.length];
                return (
                  <button
                    key={key}
                    type="button"
                    onClick={() => void send(t(key), "answer")}
                    disabled={busy}
                    className="inline-flex items-center gap-1.5 rounded-full border border-[var(--line)] bg-[var(--surface)] px-3.5 py-1.5 text-[0.8125rem] text-[var(--ink-2)] shadow-[var(--shadow-card)] transition hover:border-[var(--color-brand-300)] hover:text-[var(--accent-brand-strong)] disabled:opacity-60"
                  >
                    <span aria-hidden className="text-[var(--accent-brand)]">{starter.icon}</span>
                    {t(key)}
                  </button>
                );
              })}
            </div>
            {quickActions("mt-4 justify-center")}
            {waiting || history === "failed" ? (
              <p className="mt-4 text-[0.75rem] leading-5 text-[var(--muted)]">
                {waiting ? t("mtg.chat.emptyDisabled") : null}
                {history === "failed" ? <span className="block">{t("mtg.chat.historyFailed")}</span> : null}
              </p>
            ) : null}
          </div>
        ) : (
          <div className="space-y-3">
            {messages.map((m) => (
              <div
                key={m.key}
                aria-busy={m.state === "streaming" || undefined}
                className={`rounded-xl px-3.5 py-2.5 text-[0.875rem] leading-6 ${
                  m.role === "user"
                    ? "bg-[var(--color-brand-600)] text-white"
                    : m.state === "error"
                      ? "bg-[var(--color-danger-soft)] text-[var(--color-danger)]"
                      : "bg-[var(--sunken)] text-[var(--ink)]"
                }`}
              >
                {m.role === "ai" && m.state === "streaming" ? (
                  <span className="mb-1 flex items-center gap-1.5 text-[0.6875rem] text-[var(--muted)]">
                    <Spinner size={11} /> {m.stage}
                  </span>
                ) : null}
                {m.role === "ai" && m.state === "notfound" ? (
                  // §11.3: say so, and name what was searched. Never an answer
                  // from general knowledge.
                  <span>
                    {t("mtg.chat.notFound", {
                      date: m.searched?.from ? ` (${formatDate(m.searched.from, t.locale)})` : "",
                    })}
                  </span>
                ) : (
                  <span dir="auto" className="whitespace-pre-line">
                    {m.text}
                  </span>
                )}
                {/* FR-SUM-021: timestamps, one click from the line. */}
                {m.role === "ai" && m.state === "done" && (m.citations?.length || m.sources?.length) ? (
                  <span className="mt-1.5 flex flex-wrap items-center gap-1.5">
                    {m.citations?.map((c) => (
                      <button
                        key={c.utterance_id}
                        type="button"
                        onClick={() => onCite(c.utterance_id)}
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
                {m.role === "ai" && m.state === "done" && m.text ? (
                  <button
                    type="button"
                    onClick={() => void copy(m)}
                    className="mt-1 block text-[0.6875rem] text-[var(--muted)] hover:underline"
                  >
                    {copied === m.key ? t("mtg.common.copied") : t("mtg.common.copy")}
                  </button>
                ) : null}
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="shrink-0 border-t border-[var(--line)] px-4 py-3.5 lg:px-6">
        {messages.length > 0 ? quickActions("mb-2.5") : null}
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
            className="h-11 min-w-0 flex-1 rounded-xl bg-[var(--sunken)] px-4 text-[0.875rem] text-[var(--ink)] outline-none transition placeholder:text-[var(--faint)] focus:ring-2 focus:ring-[var(--color-brand-300)]"
          />
          <button
            type="submit"
            aria-label={t("mtg.common.send")}
            disabled={busy}
            className="grid size-11 shrink-0 place-items-center rounded-xl bg-[var(--tint-brand)] text-[var(--accent-brand)] transition hover:bg-[var(--tint-brand-strong)] disabled:opacity-60"
          >
            {busy ? <Spinner size={16} /> : <Sparkles size={18} />}
          </button>
        </form>
      </div>
    </div>
  );
}
