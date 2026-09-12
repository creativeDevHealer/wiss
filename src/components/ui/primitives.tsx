"use client";

import type { ReactNode, InputHTMLAttributes, TextareaHTMLAttributes } from "react";
import {
  Check,
} from "@/components/icons";

/* ----------------------------------------------------------------
   Card with an icon badge, title and subtitle — the settings /
   assistant section header used throughout the product.
   ---------------------------------------------------------------- */

export function IconBadge({
  children,
  tone = "brand",
  size = "md",
}: {
  children: ReactNode;
  tone?: "brand" | "danger" | "ok" | "neutral";
  size?: "sm" | "md" | "lg";
}) {
  const tones = {
    brand: "bg-[var(--tint-brand)] text-[var(--accent-brand)]",
    danger: "bg-[var(--color-danger-soft)] text-[var(--color-danger)]",
    ok: "bg-[var(--color-ok-soft)] text-[var(--color-ok)]",
    neutral: "bg-[var(--sunken)] text-[var(--muted)]",
  };
  const sizes = { sm: "size-8 rounded-lg", md: "size-10 rounded-xl", lg: "size-12 rounded-2xl" };
  return (
    <span className={`grid shrink-0 place-items-center ${tones[tone]} ${sizes[size]}`}>
      {children}
    </span>
  );
}

export function SectionCard({
  icon,
  title,
  subtitle,
  action,
  tone = "brand",
  children,
  className = "",
}: {
  icon?: ReactNode;
  title: string;
  subtitle?: string;
  action?: ReactNode;
  tone?: "brand" | "danger";
  children?: ReactNode;
  className?: string;
}) {
  const danger = tone === "danger";
  return (
    <section
      className={`surface overflow-hidden ${
        danger
          ? "border-[color-mix(in_oklab,var(--color-danger)_28%,transparent)] bg-[color-mix(in_oklab,var(--color-danger)_4%,var(--surface))]"
          : ""
      } ${className}`}
    >
      <header className="flex items-start gap-3 px-6 pt-5 pb-4">
        {icon ? <IconBadge tone={danger ? "danger" : "brand"}>{icon}</IconBadge> : null}
        <div className="min-w-0 flex-1">
          <h2
            className={`text-[0.95rem] font-bold leading-6 ${
              danger ? "text-[var(--color-danger)]" : "text-[var(--ink)]"
            }`}
          >
            {title}
          </h2>
          {subtitle ? (
            <p className="mt-0.5 text-[0.8125rem] leading-5 text-[var(--muted)]">{subtitle}</p>
          ) : null}
        </div>
        {action}
      </header>
      {children}
    </section>
  );
}

/** A label / description on the start side, a control on the end side. */
export function SettingRow({
  title,
  description,
  control,
  last,
}: {
  title: string;
  description?: string;
  control: ReactNode;
  last?: boolean;
}) {
  return (
    <div
      className={`flex items-center gap-6 px-6 py-4 ${
        last ? "" : "border-b border-[var(--line)]"
      }`}
    >
      <div className="min-w-0 flex-1">
        <div className="text-[0.9rem] font-semibold text-[var(--ink)]">{title}</div>
        {description ? (
          <p className="mt-0.5 text-[0.8125rem] leading-5 text-[var(--muted)]">{description}</p>
        ) : null}
      </div>
      <div className="shrink-0">{control}</div>
    </div>
  );
}

/* ----------------------------------------------------------------
   Switch
   ---------------------------------------------------------------- */

export function Toggle({
  checked,
  onChange,
  label,
  disabled,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  label: string;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={`relative h-6 w-11 shrink-0 rounded-full transition-colors disabled:opacity-50 ${
        checked ? "bg-[var(--color-brand-500)]" : "bg-[var(--line-strong)]"
      }`}
    >
      <span
        className={`absolute top-0.5 size-5 rounded-full bg-white shadow transition-[inset-inline-start] ${
          checked ? "start-[1.375rem]" : "start-0.5"
        }`}
      />
    </button>
  );
}

/* ----------------------------------------------------------------
   Fields
   ---------------------------------------------------------------- */

export function Field({
  label,
  hint,
  children,
  id,
}: {
  label?: string;
  hint?: string;
  children: ReactNode;
  id?: string;
}) {
  return (
    <div className="space-y-1.5">
      {label ? (
        <label htmlFor={id} className="block text-[0.8125rem] font-medium text-[var(--ink-2)]">
          {label}
        </label>
      ) : null}
      {children}
      {hint ? <p className="text-[0.75rem] text-[var(--muted)]">{hint}</p> : null}
    </div>
  );
}

export function Input({ className = "", ...rest }: InputHTMLAttributes<HTMLInputElement>) {
  return <input className={`field ${className}`} {...rest} />;
}

export function Textarea({ className = "", ...rest }: TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return <textarea className={`field ${className}`} {...rest} />;
}

/* ----------------------------------------------------------------
   Chip — the selectable pill used for roles, filters, attribution
   ---------------------------------------------------------------- */

export function Chip({
  selected,
  onClick,
  children,
  showCheck = true,
}: {
  selected?: boolean;
  onClick?: () => void;
  children: ReactNode;
  showCheck?: boolean;
}) {
  return (
    <button type="button" onClick={onClick} data-selected={selected} className="chip">
      {selected && showCheck ? (
        <Check size={15} variant="Bold" className="text-[var(--accent-brand)]" />
      ) : null}
      {children}
    </button>
  );
}

/* ----------------------------------------------------------------
   Selectable card — meeting type, speaking style, audio source
   ---------------------------------------------------------------- */

export function ChoiceCard({
  icon,
  title,
  description,
  selected,
  onClick,
}: {
  icon?: ReactNode;
  title: string;
  description?: string;
  selected?: boolean;
  onClick?: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={selected}
      className={`relative flex flex-col items-center gap-2 rounded-2xl border p-4 text-center transition-all ${
        selected
          ? "border-[var(--color-brand-400)] bg-[var(--tint-brand)] shadow-[0_0_0_3px_var(--tint-brand-strong)]"
          : "border-[var(--line)] bg-[var(--surface)] hover:border-[var(--color-brand-200)]"
      }`}
    >
      {selected ? (
        <Check
          size={20}
          variant="Bold"
          className="absolute -top-2.5 start-1/2 -translate-x-1/2 rounded-full bg-[var(--surface)] text-[var(--accent-brand)] rtl:translate-x-1/2"
        />
      ) : null}
      {icon ? <span className="text-[var(--accent-brand)]">{icon}</span> : null}
      <span className="text-[0.875rem] font-bold text-[var(--ink)]">{title}</span>
      {description ? (
        <span className="text-[0.75rem] leading-4 text-[var(--muted)]">{description}</span>
      ) : null}
    </button>
  );
}

/* ----------------------------------------------------------------
   Radio card — delivery channels in onboarding / summary prefs
   ---------------------------------------------------------------- */

export function RadioCard({
  icon,
  title,
  description,
  selected,
  onClick,
  tone = "brand",
}: {
  icon: ReactNode;
  title: string;
  description: string;
  selected: boolean;
  onClick: () => void;
  tone?: "brand" | "green";
}) {
  // Mixed from the theme's own tokens: the fixed pastel this used before stayed
  // light in dark theme, under text that had turned light too.
  const ring =
    tone === "green"
      ? "border-[color-mix(in_oklab,var(--color-ok)_45%,var(--surface))] bg-[color-mix(in_oklab,var(--color-ok)_10%,var(--surface))]"
      : "border-[var(--color-brand-300)] bg-[var(--tint-brand)]";
  return (
    <button
      type="button"
      role="radio"
      aria-checked={selected}
      onClick={onClick}
      className={`flex w-full items-center gap-3 rounded-2xl border p-3.5 text-start transition-all ${
        selected ? ring : "border-[var(--line)] bg-[var(--surface)] hover:border-[var(--line-strong)]"
      }`}
    >
      <span
        className={`grid size-5 shrink-0 place-items-center rounded-full border-2 ${
          selected ? "border-[var(--color-brand-600)]" : "border-[var(--line-strong)]"
        }`}
      >
        {selected ? <span className="size-2.5 rounded-full bg-[var(--color-brand-600)]" /> : null}
      </span>
      <span className="min-w-0 flex-1">
        <span className="block text-[0.9rem] font-bold text-[var(--ink)]">{title}</span>
        <span className="block text-[0.8125rem] text-[var(--muted)]">{description}</span>
      </span>
      <span className="shrink-0">{icon}</span>
    </button>
  );
}

/* ----------------------------------------------------------------
   Misc
   ---------------------------------------------------------------- */

export function Pill({
  children,
  tone = "brand",
}: {
  children: ReactNode;
  tone?: "brand" | "ok" | "warn" | "neutral" | "danger";
}) {
  const tones = {
    brand: "bg-[var(--tint-brand)] text-[var(--accent-brand-strong)]",
    ok: "bg-[var(--color-ok-soft)] text-[var(--color-ok)]",
    warn: "bg-[var(--color-warn-soft)] text-[var(--color-warn)]",
    danger: "bg-[var(--color-danger-soft)] text-[var(--color-danger)]",
    neutral: "bg-[var(--sunken)] text-[var(--muted)]",
  };
  return (
    <span
      className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[0.75rem] font-bold ${tones[tone]}`}
    >
      {children}
    </span>
  );
}

export function EmptyState({
  icon,
  title,
  description,
  action,
}: {
  icon: ReactNode;
  title: string;
  description?: string;
  action?: ReactNode;
}) {
  return (
    <div className="flex flex-col items-center gap-3 px-6 py-16 text-center">
      <IconBadge size="lg">{icon}</IconBadge>
      <h3 className="text-[1.0625rem] font-bold text-[var(--ink)]">{title}</h3>
      {description ? (
        <p className="max-w-sm text-[0.875rem] leading-6 text-[var(--muted)]">{description}</p>
      ) : null}
      {action ? <div className="mt-2">{action}</div> : null}
    </div>
  );
}

export function Divider({ label }: { label?: string }) {
  if (!label) return <hr className="border-t border-[var(--line)]" />;
  return (
    <div className="flex items-center gap-3">
      <hr className="flex-1 border-t border-[var(--line)]" />
      <span className="text-[0.75rem] text-[var(--muted)]">{label}</span>
      <hr className="flex-1 border-t border-[var(--line)]" />
    </div>
  );
}
