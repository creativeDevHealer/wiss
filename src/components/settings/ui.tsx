"use client";

import type { ButtonHTMLAttributes, ReactNode } from "react";
import Link from "next/link";
import { CircleCheck, TriangleAlert } from "@/components/icons";
import type { SaveState } from "@/components/ui/SaveStatus";
import { Spinner } from "@/components/ui/Spinner";
import { useT } from "@/lib/i18n/client";

/**
 * The settings screens' own card, row and button, drawn to the reference
 * captures (Settings → כללי … אבטחה): a white card with a 16px radius and 24px
 * padding, an icon tile beside a bold title and a grey subtitle, then a divider
 * inset to the card's padding — rows sit inside that padding too, so their
 * separators stop short of the card's edge, as in the reference.
 *
 * Kept here rather than in ui/primitives so the other screens that share
 * SectionCard / SettingRow keep their own layout.
 */

type Tone = "brand" | "danger";

const DANGER_LINE = "border-[color-mix(in_oklab,var(--color-danger)_22%,transparent)]";

export function SettingsCard({
  icon,
  title,
  subtitle,
  action,
  tone = "brand",
  titleId,
  subtitleId,
  children,
  className = "",
}: {
  icon?: ReactNode;
  title: string;
  subtitle?: ReactNode;
  action?: ReactNode;
  tone?: Tone;
  titleId?: string;
  subtitleId?: string;
  children?: ReactNode;
  className?: string;
}) {
  const danger = tone === "danger";
  // A card with nothing under its header (a single switch in the header) has no divider.
  const hasBody = children !== undefined && children !== null && children !== false;
  return (
    <section
      aria-labelledby={titleId}
      className={`surface rounded-2xl p-6 ${
        danger
          ? "border-[color-mix(in_oklab,var(--color-danger)_35%,transparent)] bg-[color-mix(in_oklab,var(--color-danger)_5%,var(--surface))]"
          : ""
      } ${className}`}
    >
      <header
        className={`flex items-center gap-3 ${hasBody ? `border-b pb-3 ${danger ? DANGER_LINE : "border-[var(--line)]"}` : ""}`}
      >
        {icon ? <IconTile tone={tone}>{icon}</IconTile> : null}
        <div className="min-w-0 flex-1">
          <h2
            id={titleId}
            className={`text-[0.9375rem] font-bold leading-6 ${danger ? "text-[var(--color-danger)]" : "text-[var(--ink)]"}`}
          >
            {title}
          </h2>
          {subtitle ? (
            <p id={subtitleId} className="text-[0.75rem] leading-5 text-[var(--muted)]">
              {subtitle}
            </p>
          ) : null}
        </div>
        {action}
      </header>
      {children}
    </section>
  );
}

export function IconTile({
  children,
  tone = "brand",
  size = "md",
}: {
  children: ReactNode;
  tone?: Tone;
  size?: "md" | "lg";
}) {
  return (
    <span
      className={`grid shrink-0 place-items-center border ${size === "lg" ? "size-12 rounded-2xl" : "size-10 rounded-xl"} ${
        tone === "danger"
          ? "border-[color-mix(in_oklab,var(--color-danger)_18%,transparent)] bg-[var(--color-danger-soft)] text-[var(--color-danger)]"
          : "border-[color-mix(in_oklab,var(--color-brand-500)_14%,transparent)] bg-[var(--tint-brand)] text-[var(--accent-brand)]"
      }`}
    >
      {children}
    </span>
  );
}

/** Title and description on the start side, the control on the end side. */
export function SettingsRow({
  title,
  description,
  extra,
  control,
  last,
  tone = "brand",
}: {
  title: ReactNode;
  description?: ReactNode;
  /** Anything that belongs under the description: a note, a secondary control. */
  extra?: ReactNode;
  control?: ReactNode;
  last?: boolean;
  tone?: Tone;
}) {
  return (
    <div
      className={`flex items-center gap-6 py-4 ${
        last ? "" : `border-b ${tone === "danger" ? DANGER_LINE : "border-[var(--line)]"}`
      }`}
    >
      <div className="min-w-0 flex-1">
        <div className="text-[0.875rem] font-bold text-[var(--ink)]">{title}</div>
        {description ? <p className="mt-0.5 text-[0.75rem] leading-5 text-[var(--muted)]">{description}</p> : null}
        {extra}
      </div>
      {control ? <div className="shrink-0">{control}</div> : null}
    </div>
  );
}

/** The heading that sits above a card rather than inside it (Settings → צוות). */
export function SettingsSectionLabel({ icon, children }: { icon?: ReactNode; children: ReactNode }) {
  return (
    <h2 className="flex items-center gap-1.5 px-0.5 text-[0.9375rem] font-bold text-[var(--ink)]">
      {icon ? <span className="text-[var(--accent-brand)]">{icon}</span> : null}
      {children}
    </h2>
  );
}

type PillVariant = "primary" | "outline" | "danger";

const PILL_BASE =
  "inline-flex h-8 shrink-0 select-none items-center justify-center gap-1.5 whitespace-nowrap rounded-full px-3.5 text-[0.8125rem] font-medium transition focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-brand-500)] active:translate-y-px disabled:cursor-not-allowed disabled:opacity-60";

const PILL_VARIANTS: Record<PillVariant, string> = {
  primary: "bg-[var(--color-brand-600)] text-white hover:bg-[var(--color-brand-700)] disabled:bg-[var(--color-brand-300)]",
  outline:
    "border border-[var(--line-strong)] bg-[var(--surface)] text-[var(--ink)] hover:border-[var(--color-brand-300)] hover:text-[var(--accent-brand-strong)]",
  danger:
    "border border-[color-mix(in_oklab,var(--color-danger)_45%,transparent)] bg-[var(--surface)] text-[var(--color-danger)] hover:bg-[var(--color-danger-soft)]",
};

export function pillClass(variant: PillVariant = "outline") {
  return `${PILL_BASE} ${PILL_VARIANTS[variant]}`;
}

/** The small rounded buttons of the settings rows (החלפה, חבר, שינוי, הפעלה…). */
export function PillButton({
  variant = "outline",
  icon,
  className = "",
  children,
  type = "button",
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: PillVariant; icon?: ReactNode }) {
  return (
    <button type={type} className={`${pillClass(variant)} ${className}`} {...rest}>
      {icon}
      {children}
    </button>
  );
}

export function PillLink({
  href,
  variant = "outline",
  className = "",
  children,
}: {
  href: string;
  variant?: PillVariant;
  className?: string;
  children: ReactNode;
}) {
  return (
    <Link href={href} className={`${pillClass(variant)} ${className}`}>
      {children}
    </Link>
  );
}

/**
 * A polite status line that takes no room while it is empty, so a card whose
 * save has not happened yet ends where the reference card ends.
 */
export function StatusLine({ tone, text }: { tone?: "ok" | "error" | "busy"; text?: string | null }) {
  return (
    <p
      role={tone === "error" ? "alert" : "status"}
      aria-live="polite"
      className={`pt-2 text-[0.75rem] empty:pt-0 ${
        tone === "ok" ? "text-[var(--color-ok)]" : tone === "error" ? "text-[var(--color-danger)]" : "text-[var(--muted)]"
      }`}
    >
      {text ?? ""}
    </p>
  );
}

/**
 * ui/SaveStatus's words and glyphs (FR-SET-003: a save is said out loud), in a
 * region that stays mounted for screen readers but has no height while idle —
 * the reference rows have no reserved status line.
 */
export function InlineSaveStatus({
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
    <span role="status" aria-live="polite" className={`inline-flex items-center gap-1.5 text-[0.75rem] ${className}`}>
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
