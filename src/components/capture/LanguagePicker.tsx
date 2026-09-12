"use client";

import { LANGUAGE_POLICY } from "@/lib/language-policy";
import { useT } from "@/lib/i18n/client";
import type { TranscriptLang } from "@/lib/types";

/**
 * The per-session transcription language (FR-ASR-002), defaulting to the
 * account's (FR-ASR-001), with the language policy stated beneath it in the
 * one wording every surface uses (FR-ASR-004) — in the interface language.
 */
export function LanguagePicker({
  value,
  onChange,
  label,
  showPolicy = true,
  disabled,
}: {
  value: TranscriptLang;
  onChange: (lang: TranscriptLang) => void;
  label?: string;
  showPolicy?: boolean;
  disabled?: boolean;
}) {
  const t = useT();
  const options: { v: TranscriptLang; label: string }[] = [
    { v: "he", label: t("cap.language.he") },
    { v: "en", label: t("cap.language.en") },
  ];
  return (
    <div className="space-y-1.5">
      <span id="capture-language-label" className="block text-[0.8125rem] font-medium text-[var(--ink-2)]">
        {label ?? t("cap.language.label")}
      </span>
      <div role="radiogroup" aria-labelledby="capture-language-label" className="grid grid-cols-2 gap-2">
        {options.map((o) => (
          <button
            key={o.v}
            type="button"
            role="radio"
            aria-checked={value === o.v}
            disabled={disabled}
            // A label written in the other language says so, for screen readers.
            lang={o.v === "en" && t.locale === "he" ? "en" : undefined}
            onClick={() => onChange(o.v)}
            onKeyDown={(e) => {
              if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
                e.preventDefault();
                onChange(value === "he" ? "en" : "he");
              }
            }}
            className={`h-10 rounded-xl border text-[0.875rem] font-bold transition focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-brand-500)] disabled:opacity-60 ${
              value === o.v
                ? "border-[var(--color-brand-400)] bg-[var(--tint-brand)] text-[var(--accent-brand-strong)]"
                : "border-[var(--line-strong)] bg-[var(--surface)] text-[var(--ink)] hover:border-[var(--color-brand-200)]"
            }`}
          >
            {o.label}
          </button>
        ))}
      </div>
      {showPolicy ? <p className="text-[0.75rem] leading-5 text-[var(--muted)]">{LANGUAGE_POLICY[t.locale]}</p> : null}
    </div>
  );
}
