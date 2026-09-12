"use client";

import { useEffect } from "react";
import { Close, TriangleAlert } from "@/components/icons";
import { useStore } from "@/lib/store";
import { useT } from "@/lib/i18n/client";
import { problemKey } from "@/lib/i18n/problem";

/**
 * The global half of FR-SET-003. The store reverts a failed optimistic write
 * and records its problem code in `error` — which nothing displayed, so a
 * toggle snapped back without a word. This says what happened, wherever the
 * write came from, and clears itself.
 *
 * Mounted once, inside StoreProvider, by the root layout.
 */
export function StoreErrorToast() {
  const { error, clearError } = useStore();
  const t = useT();

  useEffect(() => {
    if (!error) return;
    const timer = window.setTimeout(clearError, 8000);
    return () => window.clearTimeout(timer);
  }, [error, clearError]);

  // A second-factor prompt is a redirect in progress, not a failure to report.
  if (!error || error === "mfa_required") return null;

  return (
    <div
      role="alert"
      aria-live="assertive"
      className="fixed bottom-4 start-4 end-4 z-[90] mx-auto flex max-w-md items-start gap-3 rounded-2xl border border-[color-mix(in_oklab,var(--color-danger)_35%,transparent)] bg-[var(--surface)] px-4 py-3 shadow-[var(--shadow-pop)] animate-pop-in sm:end-auto"
    >
      <TriangleAlert size={18} className="mt-0.5 shrink-0 text-[var(--color-danger)]" />
      <div className="min-w-0 flex-1">
        <p className="text-[0.8125rem] font-bold text-[var(--ink)]">{t("errors.toastTitle")}</p>
        <p className="mt-0.5 text-[0.8125rem] leading-5 text-[var(--ink-2)]">{t(problemKey(error))}</p>
      </div>
      <button
        type="button"
        onClick={clearError}
        aria-label={t("common.dismiss")}
        className="grid size-7 shrink-0 place-items-center rounded-full text-[var(--muted)] transition hover:bg-[var(--sunken)] hover:text-[var(--ink)] focus-visible:outline-2 focus-visible:outline-[var(--color-brand-500)]"
      >
        <Close size={16} />
      </button>
    </div>
  );
}
