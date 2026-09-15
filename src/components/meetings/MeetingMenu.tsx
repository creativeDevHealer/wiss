"use client";

import { Fragment, useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { More } from "@/components/icons";

export interface MeetingMenuItem {
  key: string;
  label: string;
  icon: ReactNode;
  onSelect: () => void;
  danger?: boolean;
  /** A rule above the item, between groups. */
  separatorBefore?: boolean;
}

/**
 * The meeting page's "⋯" menu, at the header's inline end: a small white
 * rounded panel under the button. The existing app shows two items — dark
 * mode and, in red, delete — and the page's other actions join them here.
 *
 * WAI-ARIA menu button: focus moves to the first item on open, the arrow keys,
 * Home and End move between items, Escape closes and returns focus to "⋯", Tab
 * leaves and closes, a press outside closes. Choosing an item returns focus to
 * "⋯" first, so a dialog the item opens returns it there on close.
 */
export function MeetingMenu({ label, items }: { label: string; items: MeetingMenuItem[] }) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);

  const close = useCallback((restoreFocus: boolean) => {
    setOpen(false);
    if (restoreFocus) trigger.current?.focus({ preventScroll: true });
  }, []);

  useEffect(() => {
    if (!open) return;
    panel.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus({ preventScroll: true });
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (panel.current?.contains(target) || trigger.current?.contains(target)) return;
      close(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      close(true);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open, close]);

  function onMenuKey(e: React.KeyboardEvent) {
    if (e.key === "Tab") {
      close(false);
      return;
    }
    const all = Array.from(panel.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? []);
    if (!all.length) return;
    const at = all.indexOf(document.activeElement as HTMLElement);
    const next =
      e.key === "ArrowDown"
        ? (at + 1) % all.length
        : e.key === "ArrowUp"
          ? (at - 1 + all.length) % all.length
          : e.key === "Home"
            ? 0
            : e.key === "End"
              ? all.length - 1
              : -1;
    if (next < 0) return;
    e.preventDefault();
    all[next].focus();
  }

  const item =
    "flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-start text-[0.8125rem] font-medium outline-none transition hover:bg-[var(--sunken)] focus-visible:bg-[var(--sunken)]";

  return (
    <div className="relative shrink-0">
      <button
        ref={trigger}
        type="button"
        onClick={() => (open ? close(false) : setOpen(true))}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        aria-label={label}
        className="grid size-9 place-items-center rounded-lg text-[var(--muted)] transition hover:bg-[var(--sunken)] hover:text-[var(--ink)]"
      >
        <More size={18} />
      </button>

      {open ? (
        <div
          ref={panel}
          id={id}
          role="menu"
          aria-label={label}
          onKeyDown={onMenuKey}
          className="absolute end-0 top-full z-50 mt-1 max-h-[min(32rem,calc(100dvh-5rem))] min-w-52 overflow-y-auto rounded-xl border border-[var(--line)] bg-[var(--surface)] p-1 shadow-[var(--shadow-pop)] animate-pop-in"
        >
          {items.map((x) => (
            <Fragment key={x.key}>
              {x.separatorBefore ? <div role="separator" className="mx-2 my-1 border-t border-[var(--line)]" /> : null}
              <button
                type="button"
                role="menuitem"
                tabIndex={-1}
                onClick={() => {
                  close(true);
                  x.onSelect();
                }}
                className={`${item} ${x.danger ? "text-[var(--color-danger)]" : "text-[var(--ink)]"}`}
              >
                <span aria-hidden className={`shrink-0 ${x.danger ? "" : "text-[var(--faint)]"}`}>
                  {x.icon}
                </span>
                {x.label}
              </button>
            </Fragment>
          ))}
        </div>
      ) : null}
    </div>
  );
}
