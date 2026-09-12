"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { CircleCheck, TriangleAlert } from "@/components/icons";
import { Spinner } from "@/components/ui/Spinner";
import { ApiError } from "@/lib/store";
import { useT } from "@/lib/i18n/client";
import { problemKey } from "@/lib/i18n/problem";

/**
 * Visible save confirmation. FR-SET-003: a change either saves explicitly or
 * autosaves with a visible "saved" — never silently, and a failure is said out
 * loud rather than reverted without a word.
 *
 *   const save = useSaveState();
 *   await save.run(() => api("/profile", { method: "PATCH", json }));
 *   <SaveStatus state={save.state} message={save.message} />
 */

export type SaveState = "idle" | "saving" | "saved" | "error";

export function useSaveState(savedForMs = 2500) {
  const t = useT();
  const [state, setState] = useState<SaveState>("idle");
  const [message, setMessage] = useState<string | null>(null);
  const timer = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (timer.current) window.clearTimeout(timer.current);
    },
    [],
  );

  const run = useCallback(
    async <T,>(fn: () => Promise<T>): Promise<T | undefined> => {
      if (timer.current) window.clearTimeout(timer.current);
      setState("saving");
      setMessage(null);
      try {
        const result = await fn();
        setState("saved");
        timer.current = window.setTimeout(() => setState("idle"), savedForMs);
        return result;
      } catch (err) {
        setState("error");
        setMessage(t(problemKey(err instanceof ApiError ? err.code : "network")));
        return undefined;
      }
    },
    [savedForMs, t],
  );

  const fail = useCallback((text: string) => {
    setState("error");
    setMessage(text);
  }, []);

  const reset = useCallback(() => {
    setState("idle");
    setMessage(null);
  }, []);

  return { state, message, run, fail, reset };
}

export function SaveStatus({
  state,
  message,
  className = "",
}: {
  state: SaveState;
  message?: string | null;
  className?: string;
}) {
  const t = useT();
  return (
    // Always mounted, so screen readers announce each change of state.
    <span role="status" aria-live="polite" className={`inline-flex min-h-5 items-center gap-1.5 text-[0.75rem] ${className}`}>
      {state === "saving" ? (
        <>
          <Spinner size={12} label="" />
          <span className="text-[var(--muted)]">{t("save.saving")}</span>
        </>
      ) : state === "saved" ? (
        <>
          <CircleCheck size={14} className="text-[var(--color-ok)]" />
          <span className="text-[var(--color-ok)]">{t("save.saved")}</span>
        </>
      ) : state === "error" ? (
        <>
          <TriangleAlert size={14} className="text-[var(--color-danger)]" />
          <span className="text-[var(--color-danger)]">
            {t("save.error")}
            {message ? ` · ${message}` : ""}
          </span>
        </>
      ) : null}
    </span>
  );
}
