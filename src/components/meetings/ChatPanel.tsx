"use client";

import { useEffect, useRef, useState } from "react";
import { FileText, Sparkles } from "@/components/icons";
import { Button } from "@/components/ui/Button";
import { Spinner } from "@/components/ui/Spinner";
import { formatClock, formatDate } from "@/lib/format";
import { useT } from "@/lib/i18n/client";
import type { TKey } from "@/lib/i18n/translate";
import { API, api } from "@/lib/store";

/**
 * Chat over one meeting. FR-SUM-020–023, C13, C17.
 *
 * The answer streams in as the model writes it (SSE), shown as a draft; when
 * it ends, the server's gated answer replaces the draft — citations checked,
 * or an honest "not in this meeting". Quick actions ask for the derived
 * artefacts directly: a client-ready recap, a follow-up email draft, every
 * question the other side asked. Reference documents from the knowledge base
 * that an answer used are named under it.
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
  const [messages, setMessages] = useState<Message[]>([]);
  const [history, setHistory] = useState<"loading" | "ready" | "failed">("loading");
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);
  const listEnd = useRef<HTMLDivElement>(null);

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

  useEffect(() => {
    listEnd.current?.scrollIntoView({ block: "end" });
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
    if (!q || busy || !enabled) return;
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

  return (
    <div className="flex h-full flex-col">
      <div className="mb-3 flex flex-wrap gap-1.5" aria-label={t("mtg.chat.quickLabel")}>
        {QUICK.map((q) => (
          <button
            key={q.intent}
            type="button"
            onClick={() => void send(t(q.label), q.intent)}
            disabled={busy || !enabled}
            className="rounded-full bg-[var(--sunken)] px-3 py-1.5 text-[0.75rem] font-medium text-[var(--ink-2)] transition hover:bg-[var(--tint-brand)] hover:text-[var(--accent-brand-strong)] disabled:opacity-50"
          >
            {t(q.label)}
          </button>
        ))}
      </div>

      <div className="flex-1 space-y-3" aria-live="polite">
        {history === "loading" ? (
          <p className="inline-flex items-center gap-2 py-6 text-[0.8125rem] text-[var(--muted)]">
            <Spinner size={13} /> {t("mtg.chat.loading")}
          </p>
        ) : messages.length === 0 ? (
          <p className="py-6 text-center text-[0.875rem] leading-6 text-[var(--muted)]">
            {enabled ? t("mtg.chat.emptyEnabled") : t("mtg.chat.emptyDisabled")}
            {history === "failed" ? <span className="block text-[0.75rem]">{t("mtg.chat.historyFailed")}</span> : null}
          </p>
        ) : (
          messages.map((m) => (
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
          ))
        )}
        <div ref={listEnd} />
      </div>

      <form
        onSubmit={(e) => {
          e.preventDefault();
          void send(draft, "answer");
        }}
        className="mt-4 flex items-center gap-2"
      >
        <input
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder={enabled ? t("mtg.chat.placeholder") : t("mtg.chat.waiting")}
          aria-label={t("mtg.chat.inputLabel")}
          disabled={!enabled}
          className="field h-10 flex-1 text-[0.875rem]"
        />
        <Button size="md" type="submit" icon={<Sparkles size={14} />} disabled={busy || !enabled || !draft.trim()}>
          {t("mtg.common.send")}
        </Button>
      </form>
    </div>
  );
}
