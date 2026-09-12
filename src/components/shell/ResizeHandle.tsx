"use client";

import { useCallback, useEffect, useRef } from "react";

const STEP = 16;

/**
 * Drag handle for a sidebar's inner border.
 *
 * `grow` says which pointer direction widens the panel. The nav sits at the
 * inline-start (the right, under RTL) so its border is on its left and dragging
 * left widens it; the utility rail is the mirror image. Passing the direction
 * explicitly keeps the maths independent of `dir`, so an LTR locale needs no
 * special case.
 *
 * Exposed as an ARIA separator so it is operable from the keyboard: arrow keys
 * nudge by 16px, Home/End jump to the limits, and double-click resets.
 */
export function ResizeHandle({
  side,
  grow,
  width,
  min,
  max,
  defaultWidth,
  onResize,
  label,
}: {
  /** Which edge of the panel the handle sits on. */
  side: "inline-start" | "inline-end";
  /** Pointer direction that makes the panel wider. */
  grow: "left" | "right";
  width: number;
  min: number;
  max: number;
  defaultWidth: number;
  onResize: (next: number) => void;
  label: string;
}) {
  const drag = useRef<{ startX: number; startWidth: number } | null>(null);

  const clamp = useCallback((n: number) => Math.min(max, Math.max(min, Math.round(n))), [min, max]);

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 && e.pointerType === "mouse") return;
    e.preventDefault();
    drag.current = { startX: e.clientX, startWidth: width };
    e.currentTarget.setPointerCapture(e.pointerId);
    // Suppress selection and keep the resize cursor while the pointer is down,
    // even when it strays outside the handle.
    document.body.style.userSelect = "none";
    document.body.style.cursor = "col-resize";
  };

  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d) return;
    const delta = grow === "left" ? d.startX - e.clientX : e.clientX - d.startX;
    onResize(clamp(d.startWidth + delta));
  };

  const endDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!drag.current) return;
    drag.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    document.body.style.userSelect = "";
    document.body.style.cursor = "";
  };

  // A drag interrupted by a lost pointer (tab switch, devtools) must still
  // release the body styles.
  useEffect(
    () => () => {
      document.body.style.userSelect = "";
      document.body.style.cursor = "";
    },
    [],
  );

  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const wider = grow === "left" ? "ArrowLeft" : "ArrowRight";
    const narrower = grow === "left" ? "ArrowRight" : "ArrowLeft";
    if (e.key === wider) onResize(clamp(width + STEP));
    else if (e.key === narrower) onResize(clamp(width - STEP));
    else if (e.key === "Home") onResize(min);
    else if (e.key === "End") onResize(max);
    else return;
    e.preventDefault();
  };

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-valuenow={width}
      aria-valuemin={min}
      aria-valuemax={max}
      tabIndex={0}
      onKeyDown={onKeyDown}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onLostPointerCapture={endDrag}
      onDoubleClick={() => onResize(defaultWidth)}
      title={label}
      className={`group absolute inset-y-0 z-20 w-2.5 cursor-col-resize touch-none ${
        side === "inline-start" ? "start-0 -ms-1" : "end-0 -me-1"
      }`}
    >
      {/* The full-height line only lights up on interaction… */}
      <span
        aria-hidden
        className="absolute inset-y-0 start-1/2 w-0.5 -translate-x-1/2 bg-[var(--color-brand-500)] opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100 rtl:translate-x-1/2"
      />
      {/* …but the grip is always visible, so the edge reads as draggable
          without having to discover it by hovering. */}
      <span
        aria-hidden
        className="absolute start-1/2 top-1/2 h-10 w-1 -translate-x-1/2 -translate-y-1/2 rounded-full bg-[var(--faint)] transition-all group-hover:h-14 group-hover:bg-[var(--color-brand-500)] group-focus-visible:h-14 group-focus-visible:bg-[var(--color-brand-500)] rtl:translate-x-1/2"
      />
    </div>
  );
}
