"use client";

import { createContext, useRef, useState, type ReactNode } from "react";
import { Close, CreditCard } from "@/components/icons";
import { useDialogBehaviour } from "@/components/ui/Modal";
import { useT } from "@/lib/i18n/client";

/**
 * The payment dialog's frame: Wiss's cloud header, a body that scrolls, and a
 * footer that does not — the pay button lives there, so it stays in reach
 * however long the summary and the card form get. On a phone it is a
 * full-height sheet; from `sm` up, a centred panel no taller than the window.
 *
 * The footer is a slot. Whatever is rendered inside the body can put its
 * action there through SheetFooterContext (PaymentForm's pay button, the
 * plan-change button), so the action belongs to the component that knows its
 * state while sitting where the thumb is. Outside a sheet the context is null
 * and those components render their action in place.
 *
 * Dialog behaviour is the shared one (useDialogBehaviour: scroll lock, Escape,
 * focus trap, focus returned). The provider's card fields are iframes, and
 * Tab pressed inside one never reaches the document, so focus guards at the
 * panel's edges wrap it, as in Modal.
 */

export const SheetFooterContext = createContext<HTMLElement | null>(null);

const FOCUSABLE =
  'a[href],button:not([disabled]),input:not([disabled]),select,textarea,iframe:not([tabindex="-1"]),[tabindex]:not([tabindex="-1"]):not([data-focus-guard])';

export function CheckoutSheet({
  open,
  onClose,
  title,
  subtitle,
  children,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  subtitle?: ReactNode;
  children: ReactNode;
}) {
  const t = useT();
  const panelRef = useRef<HTMLDivElement>(null);
  const [footer, setFooter] = useState<HTMLDivElement | null>(null);
  // Closes only on a click that starts and ends on the backdrop, as Modal does.
  const downOnBackdrop = useRef(false);
  useDialogBehaviour(open, onClose, panelRef);

  if (!open) return null;

  const focusIn = (edge: "first" | "last") => {
    const list = Array.from(panelRef.current?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? []);
    (edge === "first" ? list[0] : list[list.length - 1])?.focus();
  };

  return (
    <div
      className="fixed inset-0 z-[60] flex items-stretch justify-center animate-fade-in sm:items-center sm:p-4"
      style={{ background: "var(--overlay)" }}
      onMouseDown={(e) => {
        downOnBackdrop.current = e.target === e.currentTarget;
      }}
      onClick={(e) => {
        if (downOnBackdrop.current && e.target === e.currentTarget) onClose();
        downOnBackdrop.current = false;
      }}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="checkout-sheet-title"
        tabIndex={-1}
        data-checkout-sheet=""
        className="flex h-dvh w-full flex-col overflow-hidden bg-[var(--surface)] shadow-[var(--shadow-pop)] outline-none animate-pop-in sm:h-auto sm:max-h-[min(92dvh,56rem)] sm:max-w-lg sm:rounded-2xl"
      >
        <span tabIndex={0} data-focus-guard aria-hidden="true" onFocus={() => focusIn("last")} />
        <header className="bg-clouds relative flex shrink-0 items-center gap-3 px-5 py-4 sm:px-6">
          <span className="grid size-9 shrink-0 place-items-center rounded-xl bg-[var(--tint-brand)] text-[var(--accent-brand)]">
            <CreditCard size={17} />
          </span>
          <div className="min-w-0 flex-1">
            <h2 id="checkout-sheet-title" className="text-[1.0625rem] font-extrabold text-[var(--ink)]">
              {title}
            </h2>
            {subtitle ? <p className="mt-0.5 text-[0.8125rem] text-[var(--ink-2)]">{subtitle}</p> : null}
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={t("common.close")}
            className="grid size-8 shrink-0 place-items-center rounded-full bg-[var(--on-clouds-chip)] text-[var(--ink-2)] transition hover:text-[var(--ink)] focus-visible:outline-2 focus-visible:outline-[var(--color-brand-500)]"
          >
            <Close size={16} />
          </button>
        </header>

        <SheetFooterContext.Provider value={footer}>
          <div className="min-h-0 flex-1 overflow-y-auto px-5 py-5 sm:px-6">{children}</div>
        </SheetFooterContext.Provider>

        {/* The action slot. Empty, it takes no room. */}
        <div
          ref={setFooter}
          className="shrink-0 border-t border-[var(--line)] bg-[var(--surface)] px-5 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] empty:hidden sm:px-6 sm:pb-4"
        />
        <span tabIndex={0} data-focus-guard aria-hidden="true" onFocus={() => focusIn("first")} />
      </div>
    </div>
  );
}
