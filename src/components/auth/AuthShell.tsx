"use client";

import Link from "next/link";
import type { ReactNode } from "react";
import { BrandLockup } from "@/lib/brand";
import { GoogleG } from "@/components/icons/brands";
import { useT } from "@/lib/i18n/client";
import { LocaleSwitch } from "./LocaleSwitch";
import styles from "./AuthShell.module.css";

/**
 * The signed-out frame of the reference captures (signin1/2, signup1/2): the
 * cloud photograph, the lockup, a heading and a line under it, one white card,
 * and the three legal links beneath it.
 */
export function AuthShell({
  heading,
  sub,
  children,
}: {
  heading: string;
  sub: ReactNode;
  children: ReactNode;
}) {
  const t = useT();
  return (
    <main id="main" className={`${styles.shell} bg-clouds-light relative min-h-dvh`}>
      {/* C22: the interface-language switch for signed-out pages. The
          reference footer has only the three legal links, so it sits in the corner. */}
      <div className="absolute end-4 top-4 z-10">
        <LocaleSwitch className="bg-white/70 text-[#334155] backdrop-blur-sm" />
      </div>

      <div className="flex min-h-dvh flex-col items-center justify-center px-4 py-12">
        <div className="w-full max-w-[26.875rem] animate-fade-up">
          <div className="flex justify-center">
            <Link href="/" aria-label="Home" className="rounded-lg focus-visible:outline-2 focus-visible:outline-[var(--color-brand-500)]">
              <BrandLockup size={74} variant="light" priority />
            </Link>
          </div>

          <h1 className="mt-5 text-center text-[1.55rem] font-extrabold leading-8 tracking-tight text-[#0f172a]">
            {heading}
          </h1>
          <p className="mx-auto mt-1.5 max-w-[26rem] text-center text-[0.875rem] leading-6 text-[#334155]">{sub}</p>

          <div className="mt-6 rounded-xl bg-white p-8 shadow-[0_8px_30px_-14px_rgba(15,23,42,0.28)]">{children}</div>

          <nav
            aria-label={t("common.legalNav")}
            className="mt-5 flex flex-wrap items-center justify-center gap-2 text-[0.75rem] text-[#475569]"
          >
            <Link href="/privacy" className="hover:underline">
              {t("common.privacy")}
            </Link>
            <span aria-hidden>·</span>
            <Link href="/terms" className="hover:underline">
              {t("common.terms")}
            </Link>
            <span aria-hidden>·</span>
            <Link href="/accessibility" className="hover:underline">
              {t("common.accessibility")}
            </Link>
          </nav>
        </div>
      </div>
    </main>
  );
}

export function GoogleButton({
  label,
  onClick,
  disabled,
}: {
  label: string;
  onClick?: () => void;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className="flex min-h-12 w-full items-center justify-center gap-3 rounded-xl border border-[var(--line)] bg-[var(--surface)] px-4 py-3 text-[0.875rem] font-medium text-[var(--ink)] transition hover:bg-[var(--sunken)] focus-visible:outline-2 focus-visible:outline-[var(--color-brand-500)] active:translate-y-px disabled:cursor-not-allowed disabled:opacity-60"
    >
      <span className="grid place-items-center">
        <GoogleG size={19} />
      </span>
      {label}
    </button>
  );
}

/** One alert box, the same on every auth screen. */
export function AuthAlert({ tone = "error", children }: { tone?: "error" | "ok" | "info"; children: ReactNode }) {
  const tones = {
    error: "bg-[#fef2f2] text-[#b91c1c]",
    ok: "bg-[#f0fdf4] text-[#166534]",
    info: "bg-[#eff6ff] text-[#1e3a8a]",
  };
  return (
    <p
      role={tone === "error" ? "alert" : "status"}
      className={`mb-3 rounded-lg px-3 py-2 text-center text-[0.8125rem] leading-5 ${tones[tone]}`}
    >
      {children}
    </p>
  );
}

/**
 * The reference's "כניסה" / "יצירת חשבון" button: pale with dark text until
 * the form can be sent, then the brand blue.
 */
export function authSubmitClass(enabled: boolean): string {
  return `h-11 w-full rounded-xl border text-[0.9375rem] font-medium transition focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-brand-500)] ${
    enabled
      ? "border-transparent bg-[var(--color-brand-600)] text-white hover:bg-[var(--color-brand-700)]"
      : "cursor-not-allowed border-[var(--line)] bg-[var(--sunken)] text-[var(--muted)]"
  }`;
}
