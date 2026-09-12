"use client";

import { useId, useState } from "react";
import { ChevronDown, Sparkles } from "@/components/icons";
import { useT } from "@/lib/i18n/client";
import type { TKey } from "@/lib/i18n/translate";

/**
 * Per-meeting assistant settings, chosen when a meeting is started. FR-RTA-016
 *
 * The assistant profile is the account's default; this overrides it for one
 * session only (sessions.assistant_override, contract C2) — a sales call
 * booked between two internal syncs should not need the profile edited twice.
 * Empty fields fall back to the profile. Values match the server's lists in
 * lib/server/realtime/pipeline.ts.
 */

export interface AssistantOverrideValue {
  meeting_type?: string;
  style?: string;
  objective?: string;
}

const MEETING_TYPES = ["general", "sales", "interviewee", "interviewer", "negotiation", "support", "team", "custom"];
const STYLES = ["professional", "warm", "assertive", "empathetic"];

/** The body field to send, or undefined when nothing was changed (the profile applies). */
export function overridePayload(value: AssistantOverrideValue): AssistantOverrideValue | undefined {
  const out: AssistantOverrideValue = {};
  if (value.meeting_type) out.meeting_type = value.meeting_type;
  if (value.style) out.style = value.style;
  if (value.objective?.trim()) out.objective = value.objective.trim().slice(0, 1000);
  return Object.keys(out).length ? out : undefined;
}

export function AssistantOverride({
  value,
  onChange,
  disabled = false,
}: {
  value: AssistantOverrideValue;
  onChange: (next: AssistantOverrideValue) => void;
  disabled?: boolean;
}) {
  const t = useT();
  const id = useId();
  const [open, setOpen] = useState(() => !!overridePayload(value));
  const changed = !!overridePayload(value);

  const select =
    "w-full rounded-lg border border-[var(--line-strong)] bg-[var(--surface)] px-3 py-2 text-[0.8125rem] text-[var(--ink)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-brand-600)] disabled:opacity-60";

  return (
    <div className="rounded-xl border border-[var(--line)] bg-[var(--sunken)]">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={`${id}-body`}
        onClick={() => setOpen((o) => !o)}
        className="flex w-full items-center gap-2 px-3.5 py-2.5 text-start text-[0.8125rem] font-semibold text-[var(--ink)]"
      >
        <Sparkles size={15} className="shrink-0 text-[var(--color-brand-600)]" />
        <span className="flex-1">
          {t("cap.override.heading")}
          <span className="ms-2 font-normal text-[var(--muted)]">
            {changed ? t("cap.override.changed") : t("cap.override.usual")}
          </span>
        </span>
        <ChevronDown size={15} className={`shrink-0 transition ${open ? "rotate-180" : ""}`} />
      </button>

      {open ? (
        <div id={`${id}-body`} className="space-y-3 border-t border-[var(--line)] px-3.5 py-3">
          <p className="text-[0.75rem] leading-5 text-[var(--muted)]">{t("cap.override.intro")}</p>
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="block text-[0.75rem] font-semibold text-[var(--ink-2)]" htmlFor={`${id}-type`}>
              {t("cap.override.type")}
              <select
                id={`${id}-type`}
                className={`mt-1 ${select}`}
                value={value.meeting_type ?? ""}
                disabled={disabled}
                onChange={(e) => onChange({ ...value, meeting_type: e.target.value || undefined })}
              >
                <option value="">{t("cap.override.useDefault")}</option>
                {MEETING_TYPES.map((v) => (
                  <option key={v} value={v}>
                    {t(`cap.override.types.${v}` as TKey)}
                  </option>
                ))}
              </select>
            </label>
            <label className="block text-[0.75rem] font-semibold text-[var(--ink-2)]" htmlFor={`${id}-style`}>
              {t("cap.override.style")}
              <select
                id={`${id}-style`}
                className={`mt-1 ${select}`}
                value={value.style ?? ""}
                disabled={disabled}
                onChange={(e) => onChange({ ...value, style: e.target.value || undefined })}
              >
                <option value="">{t("cap.override.useDefault")}</option>
                {STYLES.map((v) => (
                  <option key={v} value={v}>
                    {t(`cap.assistant.styles.${v}.label` as TKey)}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <label className="block text-[0.75rem] font-semibold text-[var(--ink-2)]" htmlFor={`${id}-objective`}>
            {t("cap.override.objective")} <span className="font-normal text-[var(--muted)]">{t("common.optional")}</span>
            <textarea
              id={`${id}-objective`}
              rows={2}
              maxLength={1000}
              className={`mt-1 resize-y ${select}`}
              value={value.objective ?? ""}
              disabled={disabled}
              placeholder={t("cap.override.objectivePlaceholder")}
              onChange={(e) => onChange({ ...value, objective: e.target.value })}
            />
          </label>
        </div>
      ) : null}
    </div>
  );
}
