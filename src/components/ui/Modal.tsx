"use client";

import { useEffect, useRef, type ReactNode, type RefObject } from "react";
import {
  Close,
} from "@/components/icons";
import { useT } from "@/lib/i18n/client";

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

  useEffect(() => {
    if (!open) return;
    openerRef.current = document.activeElement as HTMLElement | null;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";

    const focusables = () =>
      Array.from(
        panelRef.current?.querySelectorAll<HTMLElement>(
          'a[href],button:not([disabled]),input:not([disabled]),select,textarea,[tabindex]:not([tabindex="-1"])',
        ) ?? [],
      );

    // Focus the panel, not the close button — landing on "close" reads as if
    // dismissing were the primary action, and it flashes a focus ring on open.
    panelRef.current?.focus();

    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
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
      document.body.style.overflow = prevOverflow;
      openerRef.current?.focus?.();
    };
  }, [open, onClose, panelRef]);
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
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  subtitle?: string;
  children: ReactNode;
  footer?: ReactNode;
  width?: "sm" | "md" | "lg";
}) {
  const t = useT();
  const panelRef = useRef<HTMLDivElement>(null);
  useDialogBehaviour(open, onClose, panelRef);

  if (!open) return null;

  const widths = { sm: "max-w-sm", md: "max-w-md", lg: "max-w-2xl" };

  return (
    <div
      className="fixed inset-0 z-50 grid place-items-center overflow-y-auto p-4 animate-fade-in"
      style={{ background: "var(--overlay)" }}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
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
        <div className="bg-clouds relative flex items-start justify-between gap-4 px-6 py-4">
          <div className="min-w-0">
            <h2 className="text-[1.0625rem] font-extrabold text-[var(--ink)]">{title}</h2>
            {subtitle ? (
              <p className="mt-0.5 text-[0.8125rem] text-[var(--ink-2)]">{subtitle}</p>
            ) : null}
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={t("common.close")}
            className="grid size-7 shrink-0 place-items-center rounded-full text-[var(--ink-2)] transition hover:bg-[var(--on-clouds-chip)]"
          >
            <Close size={18} />
          </button>
        </div>

        <div className="px-6 py-5">{children}</div>

        {footer ? (
          <div className="flex items-center gap-3 px-6 pb-6">{footer}</div>
        ) : null}
      </div>
    </div>
  );
}
