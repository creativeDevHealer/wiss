"use client";

import { createContext, useCallback, useContext, useRef, useState, type ButtonHTMLAttributes, type ReactNode } from "react";
import { Close } from "@/components/icons";
import { Spinner } from "@/components/ui/Spinner";
import { useDialogBehaviour } from "@/components/ui/Modal";
import { useT } from "@/lib/i18n/client";

/**
 * The payment dialogs' frame: a single compact card, no wider than 460px, in
 * Wiss's tokens. The header is the title at the start with one muted line
 * under it (the total, or what today costs), and one round close button at
 * the opposite corner — the only way out besides Escape and the backdrop.
 * There is no separate "back": it did the same as close, twice over.
 *
 * On a phone it rises from the bottom edge as a sheet; with `fullOnMobile` (a
 * plan's checkout, which carries a payment form) it fills the screen, and the
 * form keeps its pay button pinned at the bottom of the scrolling body.
 *
 * While a payment is being confirmed the frame cannot be dismissed — not by
 * Escape, the backdrop or close — since the customer could not tell whether
 * that cancelled the charge or only hid it. Whatever confirms says so through
 * useFrameBusy().
 *
 * Dialog behaviour is the shared one (useDialogBehaviour: scroll lock, focus
 * trap, focus returned). The provider's fields are iframes, and Tab pressed in
 * one never reaches the document, so focus guards at the panel's edges wrap it.
 */

const FrameBusyContext = createContext<(busy: boolean) => void>(() => {});

/** Marks the enclosing frame busy (not dismissible) while a payment is confirmed. */
export function useFrameBusy() {
  return useContext(FrameBusyContext);
}

const FOCUSABLE =
  'a[href],button:not([disabled]),input:not([disabled]),select,textarea,summary,iframe:not([tabindex="-1"]),[tabindex]:not([tabindex="-1"]):not([data-focus-guard])';

export function CheckoutFrame({
  onClose,
  title,
  subtitle,
  fullOnMobile = false,
  children,
}: {
  onClose: () => void;
  title: string;
  /** The line under the title: the total, or what today costs. */
  subtitle?: ReactNode;
  /** A phone shows it full height rather than as a bottom sheet. */
  fullOnMobile?: boolean;
  children: ReactNode;
}) {
  const t = useT();
  const panelRef = useRef<HTMLDivElement>(null);
  const [busy, setBusy] = useState(false);
  const dismiss = useCallback(() => {
    if (!busy) onClose();
  }, [busy, onClose]);
  // Closes only on a click that starts and ends on the backdrop, as Modal does.
  const downOnBackdrop = useRef(false);
  useDialogBehaviour(true, dismiss, panelRef);

  const focusIn = (edge: "first" | "last") => {
    const list = Array.from(panelRef.current?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? []);
    (edge === "first" ? list[0] : list[list.length - 1])?.focus();
  };

  return (
    <div
      className={`fixed inset-0 z-[60] flex justify-center animate-fade-in sm:items-center sm:p-4 ${fullOnMobile ? "items-stretch" : "items-end"}`}
      style={{ background: "var(--overlay)" }}
      onMouseDown={(e) => {
        downOnBackdrop.current = e.target === e.currentTarget;
      }}
      onClick={(e) => {
        if (downOnBackdrop.current && e.target === e.currentTarget) dismiss();
        downOnBackdrop.current = false;
      }}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="checkout-frame-title"
        tabIndex={-1}
        data-checkout-frame=""
        className={`flex w-full flex-col overflow-hidden bg-[var(--surface)] shadow-[var(--shadow-pop)] outline-none animate-pop-in sm:max-h-[min(92dvh,56rem)] sm:max-w-[460px] sm:rounded-3xl ${
          fullOnMobile ? "h-full sm:h-auto" : "max-h-[92dvh] rounded-t-3xl"
        }`}
      >
        <span tabIndex={0} data-focus-guard aria-hidden="true" onFocus={() => focusIn("last")} />
        {/* The title at the start, the one close control at the end. */}
        <header className="flex shrink-0 items-start justify-between gap-3 border-b border-[var(--line)] px-5 pt-[max(1rem,env(safe-area-inset-top))] pb-3.5 sm:pt-4">
          <div className="min-w-0">
            <h2 id="checkout-frame-title" className="text-[1.0625rem] font-bold text-[var(--ink)]">
              {title}
            </h2>
            {subtitle ? <p className="mt-0.5 text-[0.8125rem] leading-5 text-[var(--muted)]">{subtitle}</p> : null}
          </div>
          <button
            type="button"
            onClick={dismiss}
            disabled={busy}
            aria-label={t("common.close")}
            className="grid size-9 shrink-0 place-items-center rounded-full bg-[var(--sunken)] text-[var(--muted)] transition hover:text-[var(--ink)] focus-visible:outline-2 focus-visible:outline-[var(--color-brand-500)] disabled:opacity-40"
          >
            <Close size={18} />
          </button>
        </header>
        <FrameBusyContext.Provider value={setBusy}>
          <div className="min-h-0 flex-1 overflow-y-auto px-5 pt-4 pb-[max(1rem,env(safe-area-inset-bottom))]">{children}</div>
        </FrameBusyContext.Provider>
        <span tabIndex={0} data-focus-guard aria-hidden="true" onFocus={() => focusIn("first")} />
      </div>
    </div>
  );
}

/** The frames' own buttons: a full-width pill, filled or outlined. */
export function PillButton({
  tone = "primary",
  busy = false,
  children,
  className = "",
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { tone?: "primary" | "outline"; busy?: boolean }) {
  const tones = {
    primary:
      "bg-[var(--color-brand-600)] text-white shadow-[var(--shadow-lift)] hover:bg-[var(--color-brand-700)] disabled:bg-[var(--color-brand-300)] disabled:shadow-none",
    outline: "border border-[var(--line-strong)] bg-[var(--surface)] text-[var(--ink)] hover:bg-[var(--sunken)]",
  };
  return (
    <button
      type="button"
      aria-busy={busy || undefined}
      className={`inline-flex h-12 w-full items-center justify-center gap-2 rounded-full text-[0.9375rem] font-bold transition focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-brand-500)] disabled:cursor-not-allowed disabled:opacity-70 ${tones[tone]} ${className}`}
      {...rest}
    >
      {busy ? <Spinner size={16} /> : null}
      {children}
    </button>
  );
}
