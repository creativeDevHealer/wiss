"use client";

import { useEffect, useRef, type ReactNode, type RefObject } from "react";
import {
  Close,
} from "@/components/icons";
import { useT } from "@/lib/i18n/client";

/**
 * The dialogs open right now, oldest first. Only the last one — the dialog on
 * top — answers Escape and Tab, so Escape in a dialog opened from the mobile
 * navigation drawer closes that dialog and leaves the drawer behind it open.
 * Every dialog listens on document for the same keypress, which is why
 * stopPropagation could not tell them apart.
 */
const openDialogs: object[] = [];

/**
 * What Tab can land on inside a dialog. An iframe counts: an embedded form
 * (Stripe's card form) is reachable only if the trap lets focus into it. The
 * focus guards at the panel's edges are not destinations of their own.
 */
const FOCUSABLE =
  'a[href],button:not([disabled]),input:not([disabled]),select,textarea,iframe:not([tabindex="-1"]),[tabindex]:not([tabindex="-1"]):not([data-focus-guard])';

/**
 * Dialog behaviour shared by every modal surface: body scroll lock, Escape to
 * dismiss, a focus trap, and focus restored to the opener on close (NFR-011).
 * Split out so a dialog with its own chrome gets the same handling.
 */
export function useDialogBehaviour(
  open: boolean,
  onClose: () => void,
  panelRef: RefObject<HTMLDivElement | null>,
) {
  const openerRef = useRef<HTMLElement | null>(null);
  // Read through a ref. Callers pass inline functions (the drawer does), and
  // re-running the effect on each render would move focus back to the panel
  // and re-stack the dialog above the one opened from it.
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    if (!open) return;
    const entry = {};
    openDialogs.push(entry);
    openerRef.current = document.activeElement as HTMLElement | null;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";

    const focusables = () =>
      Array.from(
        panelRef.current?.querySelectorAll<HTMLElement>(
          FOCUSABLE,
        ) ?? [],
      );

    // Focus the panel, not the close button — landing on "close" reads as if
    // dismissing were the primary action, and it flashes a focus ring on open.
    panelRef.current?.focus();

    const onKey = (e: KeyboardEvent) => {
      if (openDialogs[openDialogs.length - 1] !== entry) return;
      if (e.key === "Escape") {
        e.preventDefault();
        onCloseRef.current();
        return;
      }
      if (e.key !== "Tab") return;
      const list = focusables();
      if (list.length === 0) return;
      const first = list[0];
      const last = list[list.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    };

    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      const at = openDialogs.indexOf(entry);
      if (at !== -1) openDialogs.splice(at, 1);
      document.body.style.overflow = prevOverflow;
      openerRef.current?.focus?.();
    };
  }, [open, panelRef]);
}

/**
 * Dialog with the cloud header band used by every modal in the product.
 */
export function Modal({
  open,
  onClose,
  title,
  subtitle,
  children,
  footer,
  width = "md",
  icon,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  subtitle?: string;
  children: ReactNode;
  footer?: ReactNode;
  width?: "sm" | "md" | "lg";
  /** A glyph on a brand tile beside the title, at its inline start. */
  icon?: ReactNode;
}) {
  const t = useT();
  const panelRef = useRef<HTMLDivElement>(null);
  // Closes only on a click that starts and ends on the backdrop: pressing the
  // backdrop's scrollbar (a tall dialog scrolls) or finishing a text selection
  // outside the panel must not throw away what was typed.
  const downOnBackdrop = useRef(false);
  useDialogBehaviour(open, onClose, panelRef);

  if (!open) return null;

  // Tab pressed inside an embedded iframe never reaches the document's key
  // handler, so these guards catch focus leaving the panel either way and wrap it.
  const focusIn = (edge: "first" | "last") => {
    const list = Array.from(
      panelRef.current?.querySelectorAll<HTMLElement>(
        FOCUSABLE,
      ) ?? [],
    );
    (edge === "first" ? list[0] : list[list.length - 1])?.focus();
  };

  const widths = { sm: "max-w-sm", md: "max-w-md", lg: "max-w-2xl" };

  return (
    <div
      // Safe centring: a dialog taller than the window starts at its top
      // instead of being centred off the top edge, out of reach.
      className="fixed inset-0 z-50 grid place-items-center-safe overflow-y-auto p-4 animate-fade-in"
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
        aria-label={title}
        tabIndex={-1}
        className={`w-full ${widths[width]} overflow-hidden rounded-2xl bg-[var(--surface)] shadow-[var(--shadow-pop)] outline-none animate-pop-in`}
      >
        <span tabIndex={0} data-focus-guard aria-hidden="true" onFocus={() => focusIn("last")} />
        <div className="bg-clouds relative flex items-start justify-between gap-4 px-6 py-4">
          <div className="flex min-w-0 items-center gap-3">
            {icon ? (
              <span className="grid size-9 shrink-0 place-items-center rounded-xl bg-[var(--tint-brand)] text-[var(--accent-brand)]">
                {icon}
              </span>
            ) : null}
            <div className="min-w-0">
              <h2 className="text-[1.0625rem] font-extrabold text-[var(--ink)]">{title}</h2>
              {subtitle ? (
                <p className="mt-0.5 text-[0.8125rem] text-[var(--ink-2)]">{subtitle}</p>
              ) : null}
            </div>
          </div>
          {/* The reference draws the ✕ on a small grey disc, level with the
              middle of the header band whether the title has one line or
              two. The 28px button around the disc keeps it easy to hit. */}
          <button
            type="button"
            onClick={onClose}
            aria-label={t("common.close")}
            className="group grid size-7 shrink-0 place-items-center self-center rounded-full"
          >
            <span className="grid size-3.5 place-items-center rounded-full bg-[color-mix(in_oklab,var(--line-strong)_45%,var(--surface))] text-[var(--ink-2)] transition group-hover:bg-[color-mix(in_oklab,var(--line-strong)_70%,var(--surface))] group-hover:text-[var(--ink)]">
              <Close size={14} />
            </span>
          </button>
        </div>

        <div className="px-6 py-5">{children}</div>

        {footer ? (
          <div className="flex items-center gap-3 px-6 pb-6">{footer}</div>
        ) : null}
        <span tabIndex={0} data-focus-guard aria-hidden="true" onFocus={() => focusIn("first")} />
      </div>
    </div>
  );
}
