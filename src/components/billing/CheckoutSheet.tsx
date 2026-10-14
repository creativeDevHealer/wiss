"use client";

import { createContext, useCallback, useContext, useRef, useState, type ButtonHTMLAttributes, type ReactNode } from "react";
import { ArrowLeft, Close } from "@/components/icons";
import { Spinner } from "@/components/ui/Spinner";
import { useDialogBehaviour } from "@/components/ui/Modal";
import { useT } from "@/lib/i18n/client";

/**
 * The payment dialogs' two frames, after the reference the owner chose
 * (LabelCRM's StripeCheckoutDialog and TrialCheckoutDialog), in Wiss's tokens.
 *
 * Compact — a single card no wider than 440px: a header that is only the title
 * and one line under it (the total), a close button, and the body. For a
 * payment with nothing to explain (hours, a plan switch, a result). On a phone
 * it rises from the bottom edge as a sheet.
 *
 * Wide — up to 1000px, the order on two columns: a sticky header with back at
 * the start, the title in the centre and close at the end. For buying a plan.
 * On a phone it fills the screen.
 *
 * While a payment is being confirmed the frame cannot be dismissed — not by
 * Escape, the backdrop, back or close — since the customer could not tell
 * whether that cancelled the charge or only hid it. Whatever confirms says so
 * through useFrameBusy().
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
  'a[href],button:not([disabled]),input:not([disabled]),select,textarea,iframe:not([tabindex="-1"]),[tabindex]:not([tabindex="-1"]):not([data-focus-guard])';

export function CheckoutFrame({
  layout,
  onClose,
  title,
  subtitle,
  children,
}: {
  layout: "compact" | "wide";
  onClose: () => void;
  title: string;
  /** Compact only: the line under the title — the total. */
  subtitle?: ReactNode;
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
  // The backdrop is every element marked data-backdrop (the wide frame's
  // centring wrapper covers the overlay), never the panel.
  const onBackdrop = (e: React.MouseEvent) => (e.target as HTMLElement).hasAttribute("data-backdrop");
  const backdrop = {
    "data-backdrop": "",
    onMouseDown: (e: React.MouseEvent) => {
      downOnBackdrop.current = onBackdrop(e);
    },
    onClick: (e: React.MouseEvent) => {
      if (downOnBackdrop.current && onBackdrop(e)) dismiss();
      downOnBackdrop.current = false;
    },
  };
  const closeButton = (
    <button
      type="button"
      onClick={dismiss}
      disabled={busy}
      aria-label={t("common.close")}
      className="grid size-9 shrink-0 place-items-center rounded-full text-[var(--muted)] transition hover:bg-[var(--sunken)] hover:text-[var(--ink)] focus-visible:outline-2 focus-visible:outline-[var(--color-brand-500)] disabled:opacity-40"
    >
      <Close size={18} />
    </button>
  );
  const panel = (inner: ReactNode, className: string) => (
    <div
      ref={panelRef}
      role="dialog"
      aria-modal="true"
      aria-labelledby="checkout-frame-title"
      tabIndex={-1}
      data-checkout-frame={layout}
      className={`bg-[var(--surface)] shadow-[var(--shadow-pop)] outline-none animate-pop-in ${className}`}
    >
      <span tabIndex={0} data-focus-guard aria-hidden="true" onFocus={() => focusIn("last")} />
      <FrameBusyContext.Provider value={setBusy}>{inner}</FrameBusyContext.Provider>
      <span tabIndex={0} data-focus-guard aria-hidden="true" onFocus={() => focusIn("first")} />
    </div>
  );

  if (layout === "compact") {
    return (
      <div
        className="fixed inset-0 z-[60] flex items-end justify-center animate-fade-in sm:items-center sm:p-4"
        style={{ background: "var(--overlay)" }}
        {...backdrop}
      >
        {panel(
          <>
            <header className="flex shrink-0 items-center justify-between gap-3 border-b border-[var(--line)] px-5 py-3.5">
              <div className="min-w-0">
                <h2 id="checkout-frame-title" className="text-[1rem] font-bold text-[var(--ink)]">
                  {title}
                </h2>
                {subtitle ? <p className="mt-0.5 text-[0.8125rem] text-[var(--muted)]">{subtitle}</p> : null}
              </div>
              {closeButton}
            </header>
            <div className="min-h-0 flex-1 overflow-y-auto px-5 pt-4 pb-[max(1rem,env(safe-area-inset-bottom))]">
              {children}
            </div>
          </>,
          "flex max-h-[92dvh] w-full flex-col overflow-hidden rounded-t-3xl sm:max-w-[440px] sm:rounded-3xl",
        )}
      </div>
    );
  }

  return (
    <div className="fixed inset-0 z-[60] overflow-y-auto animate-fade-in sm:p-6" style={{ background: "var(--overlay)" }} {...backdrop}>
      <div className="flex min-h-full items-stretch justify-center sm:items-center" data-backdrop="">
        {panel(
          <>
            {/* Back (start), title (centre), close (end). */}
            <header className="sticky top-0 z-10 grid grid-cols-[1fr_auto_1fr] items-center gap-2 border-b border-[var(--line)] bg-[var(--surface)] px-4 pb-3 pt-[max(0.75rem,env(safe-area-inset-top))] sm:static sm:rounded-t-[28px] sm:px-7 sm:py-4">
              <button
                type="button"
                onClick={dismiss}
                disabled={busy}
                className="inline-flex items-center gap-1.5 justify-self-start rounded-lg px-1 py-1 text-[0.84rem] text-[var(--ink-2)] transition hover:text-[var(--ink)] focus-visible:outline-2 focus-visible:outline-[var(--color-brand-500)] disabled:opacity-40"
              >
                <ArrowLeft size={16} className="rtl:rotate-180" />
                {t("plat.common.back")}
              </button>
              <h2 id="checkout-frame-title" className="text-[1rem] font-bold text-[var(--ink)] sm:text-[1.0625rem]">
                {title}
              </h2>
              <span className="justify-self-end">{closeButton}</span>
            </header>
            <div className="flex-1 p-4 pb-[max(1rem,env(safe-area-inset-bottom))] sm:p-7">{children}</div>
          </>,
          "relative flex w-full flex-col sm:max-w-[1000px] sm:rounded-[28px]",
        )}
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
