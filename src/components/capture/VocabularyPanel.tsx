"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { Close, Crown, Plus, Sparkles } from "@/components/icons";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/primitives";
import { Skeleton } from "@/components/ui/Skeleton";
import { api, ApiError } from "@/lib/store";
import { useT } from "@/lib/i18n/client";

/**
 * Custom vocabulary. FR-ASR-005, FR-ASR-006
 *
 * The workspace's key terms — company, products, colleagues, jargon — given to
 * the recogniser with every meeting, and the candidates harvested from calendar
 * invitations and from words people corrected in transcripts. A candidate is
 * only ever used after someone accepts it. Plans without custom vocabulary see
 * the list and what it would do, with the way to get it.
 */

interface Term {
  id: string;
  term: string;
  source: string;
}

interface Suggestion {
  id: string;
  term: string;
  source: "calendar" | "correction";
  occurrences: number;
}

interface Payload {
  entitled: boolean;
  max_terms: number;
  data: Term[];
  suggestions: Suggestion[];
}

export function VocabularyPanel() {
  const t = useT();
  const [data, setData] = useState<Payload | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [term, setTerm] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<{ tone: "error" | "ok"; text: string } | null>(null);

  const load = useCallback(async () => {
    setLoadError(false);
    try {
      setData(await api<Payload>("/vocabulary"));
    } catch {
      setLoadError(true);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  function explain(err: unknown): string {
    if (err instanceof ApiError) {
      if (err.code === "plan_required") return t("cap.vocab.errors.plan");
      if (err.code === "validation_failed") return t("cap.vocab.errors.invalid");
      if (err.code === "conflict") return t("cap.vocab.errors.full");
      if (err.code === "forbidden") return t("cap.vocab.errors.forbidden");
    }
    return t("cap.vocab.errors.generic");
  }

  async function add() {
    const value = term.trim();
    if (!value || busy) return;
    setBusy("add");
    setMessage(null);
    try {
      await api("/vocabulary", { method: "POST", json: { term: value } });
      setTerm("");
      setMessage({ tone: "ok", text: t("cap.vocab.added", { term: value }) });
      await load();
    } catch (err) {
      setMessage({ tone: "error", text: explain(err) });
    } finally {
      setBusy(null);
    }
  }

  async function act(key: string, path: string, init: RequestInit & { json?: unknown }, done: string) {
    setBusy(key);
    setMessage(null);
    try {
      await api(path, init);
      setMessage({ tone: "ok", text: done });
      await load();
    } catch (err) {
      setMessage({ tone: "error", text: explain(err) });
    } finally {
      setBusy(null);
    }
  }

  if (loadError) {
    return (
      <div className="px-6 py-5" role="alert">
        <p className="text-[0.875rem] text-[var(--color-danger)]">{t("cap.vocab.loadFailed")}</p>
        <Button size="sm" variant="secondary" className="mt-2" onClick={() => void load()}>
          {t("cap.common.tryAgain")}
        </Button>
      </div>
    );
  }

  if (!data) {
    return (
      <div className="space-y-2 px-6 py-5" aria-busy="true" aria-label={t("cap.vocab.loadingAria")}>
        <Skeleton w={220} h={12} />
        <Skeleton w={320} h={36} />
      </div>
    );
  }

  const locked = !data.entitled;

  return (
    <div className="space-y-4 px-6 py-5">
      {locked ? (
        <div className="flex items-start gap-3 rounded-xl bg-[var(--sunken)] p-4 text-[0.8125rem] leading-5 text-[var(--ink-2)]">
          <Crown size={16} className="mt-0.5 shrink-0 text-[var(--color-amber-cta)]" />
          <p>
            {t.rich("cap.vocab.locked", {
              link: (
                <Link href="/pricing" className="font-semibold text-[var(--accent-brand)] hover:underline">
                  {t("cap.vocab.lockedLink")}
                </Link>
              ),
            })}
          </p>
        </div>
      ) : (
        <form
          className="flex gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            void add();
          }}
        >
          <label htmlFor="vocab-term" className="sr-only">
            {t("cap.vocab.newTerm")}
          </label>
          <Input
            id="vocab-term"
            dir="auto"
            maxLength={60}
            placeholder={t("cap.vocab.placeholder")}
            value={term}
            onChange={(e) => setTerm(e.target.value)}
            className="flex-1"
          />
          <Button type="submit" icon={<Plus size={14} />} disabled={!term.trim() || busy !== null}>
            {busy === "add" ? t("cap.vocab.adding") : t("cap.common.add")}
          </Button>
        </form>
      )}

      {message ? (
        <p
          role={message.tone === "error" ? "alert" : "status"}
          className={`text-[0.8125rem] ${message.tone === "error" ? "text-[var(--color-danger)]" : "text-[var(--color-ok)]"}`}
        >
          {message.text}
        </p>
      ) : null}

      <div>
        <div className="mb-2 text-[0.8125rem] font-semibold text-[var(--ink-2)]">
          {t.rich("cap.vocab.count", { n: <bdi>{data.data.length}</bdi>, max: <bdi>{data.max_terms}</bdi> })}
        </div>
        {data.data.length === 0 ? (
          <p className="text-[0.8125rem] text-[var(--muted)]">{t("cap.vocab.empty")}</p>
        ) : (
          <ul className="flex flex-wrap gap-1.5" aria-label={t("cap.vocab.listAria")}>
            {data.data.map((item) => (
              <li
                key={item.id}
                className="inline-flex items-center gap-1 rounded-full border border-[var(--line)] bg-[var(--surface)] py-1 ps-3 pe-1 text-[0.8125rem] text-[var(--ink)]"
              >
                <bdi>{item.term}</bdi>
                <button
                  type="button"
                  onClick={() =>
                    void act(`del-${item.id}`, `/vocabulary/${item.id}`, { method: "DELETE" }, t("cap.vocab.removed", { term: item.term }))
                  }
                  disabled={busy !== null || locked}
                  aria-label={t("cap.vocab.removeAria", { term: item.term })}
                  className="grid size-6 place-items-center rounded-full text-[var(--muted)] hover:bg-[var(--sunken)] disabled:opacity-50"
                >
                  <Close size={12} />
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>

      {data.suggestions.length > 0 ? (
        <div>
          <div className="mb-2 flex items-center gap-1.5 text-[0.8125rem] font-semibold text-[var(--ink-2)]">
            <Sparkles size={13} />
            {t("cap.vocab.suggestions")}
          </div>
          <p className="mb-2 text-[0.75rem] text-[var(--muted)]">{t("cap.vocab.suggestionsHint")}</p>
          <ul className="space-y-1.5" aria-label={t("cap.vocab.suggestionsAria")}>
            {data.suggestions.map((s) => (
              <li key={s.id} className="flex items-center gap-2 text-[0.8125rem]">
                <span className="min-w-0 flex-1 truncate text-[var(--ink)]">
                  <bdi>{s.term}</bdi>
                  <span className="ms-2 text-[0.75rem] text-[var(--muted)]">
                    {s.source === "calendar" ? t("cap.vocab.fromCalendar") : t("cap.vocab.fromCorrection")}
                    {s.occurrences > 1 ? (
                      <>
                        {" · "}
                        {t.rich("cap.vocab.times", { n: <bdi>{s.occurrences}</bdi> })}
                      </>
                    ) : null}
                  </span>
                </span>
                <Button
                  size="sm"
                  variant="soft"
                  disabled={busy !== null || locked}
                  onClick={() =>
                    void act(
                      `acc-${s.id}`,
                      `/vocabulary/suggestions/${s.id}/accept`,
                      { method: "POST", json: {} },
                      t("cap.vocab.added", { term: s.term }),
                    )
                  }
                >
                  {t("cap.common.add")}
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy !== null}
                  onClick={() =>
                    void act(`dis-${s.id}`, `/vocabulary/suggestions/${s.id}/dismiss`, { method: "POST", json: {} }, t("cap.vocab.dismissed"))
                  }
                >
                  {t("cap.vocab.ignore")}
                </Button>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}
