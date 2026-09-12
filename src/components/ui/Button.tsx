"use client";

import type { ButtonHTMLAttributes, ReactNode } from "react";
import Link from "next/link";

type Variant =
  | "primary"
  | "secondary"
  | "ghost"
  | "soft"
  | "sky"
  | "amber"
  | "danger"
  | "outline";
type Size = "sm" | "md" | "lg";

const variants: Record<Variant, string> = {
  primary:
    "bg-[var(--color-brand-600)] text-white hover:bg-[var(--color-brand-700)] shadow-[var(--shadow-lift)] disabled:bg-[var(--color-brand-300)] disabled:shadow-none",
  secondary:
    "bg-[var(--surface)] text-[var(--ink)] border border-[var(--line-strong)] hover:border-[var(--color-brand-300)] hover:text-[var(--accent-brand-strong)]",
  outline:
    "bg-transparent text-[var(--accent-brand-strong)] border border-[var(--color-brand-300)] hover:bg-[var(--tint-brand)]",
  ghost: "bg-transparent text-[var(--muted)] hover:bg-[var(--sunken)] hover:text-[var(--ink)]",
  soft: "bg-[var(--tint-brand)] text-[var(--accent-brand-strong)] hover:bg-[var(--tint-brand-strong)]",
  // Basic's CTA on /pricing: a filled tint of its own card, not a white
  // outline. A variant rather than a className override, because two arbitrary
  // `bg-` utilities resolve by stylesheet order, not by attribute order.
  sky: "bg-[color-mix(in_oklab,#7fc4f0_16%,var(--sunken))] text-[var(--ink)] hover:bg-[color-mix(in_oklab,#7fc4f0_28%,var(--sunken))]",
  // Dark text on amber: white on #f59e0b is 2.1:1, well under NFR-012's 4.5:1;
  // --color-ink (the fixed light-theme ink) is 8.3:1 and stays put in dark theme.
  amber: "bg-[var(--color-amber-cta)] text-[var(--color-ink)] hover:brightness-95 shadow-[0_2px_6px_rgba(245,158,11,0.3)]",
  danger:
    "bg-[var(--surface)] text-[var(--color-danger)] border border-[color-mix(in_oklab,var(--color-danger)_35%,transparent)] hover:bg-[var(--color-danger-soft)]",
};

const sizes: Record<Size, string> = {
  sm: "h-8 px-3 text-[0.75rem] rounded-lg gap-1.5",
  md: "h-10 px-4 text-[0.8125rem] rounded-xl gap-2",
  lg: "h-12 px-5 text-[0.875rem] rounded-xl gap-2",
};

/**
 * `font-medium` rather than semibold: Talent FS ships no weight above 400, so
 * anything from 600 up is synthesised and renders heavier than the design.
 */
const base =
  "inline-flex items-center justify-center font-medium transition-all select-none disabled:cursor-not-allowed disabled:opacity-70 active:translate-y-px";

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: Variant;
  size?: Size;
  block?: boolean;
  icon?: ReactNode;
  iconEnd?: ReactNode;
}

export function Button({
  variant = "primary",
  size = "md",
  block,
  icon,
  iconEnd,
  className = "",
  children,
  ...rest
}: ButtonProps) {
  return (
    <button
      className={`${base} ${variants[variant]} ${sizes[size]} ${block ? "w-full" : ""} ${className}`}
      {...rest}
    >
      {icon}
      {children}
      {iconEnd}
    </button>
  );
}

export function ButtonLink({
  href,
  variant = "primary",
  size = "md",
  block,
  icon,
  iconEnd,
  className = "",
  children,
}: {
  href: string;
  variant?: Variant;
  size?: Size;
  block?: boolean;
  icon?: ReactNode;
  iconEnd?: ReactNode;
  className?: string;
  children: ReactNode;
}) {
  return (
    <Link
      href={href}
      className={`${base} ${variants[variant]} ${sizes[size]} ${block ? "w-full" : ""} ${className}`}
    >
      {icon}
      {children}
      {iconEnd}
    </Link>
  );
}
