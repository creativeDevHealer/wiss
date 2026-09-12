"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";

/**
 * Windowed rendering for the archive. NFR-021: the list stays responsive at
 * 5,000 meetings because only the rows in view (plus a margin) are in the
 * DOM; the rest are represented by padding of the exact height they would
 * take. Rows are a fixed height, which is what makes that padding exact.
 *
 * Works whether the page scrolls the window or a container of the app shell:
 * it listens to the nearest scrolling ancestor.
 */

function scrollParent(el: HTMLElement | null): HTMLElement | null {
  let node = el?.parentElement ?? null;
  while (node) {
    const style = getComputedStyle(node);
    if (/(auto|scroll|overlay)/.test(style.overflowY) && node.scrollHeight > node.clientHeight) return node;
    node = node.parentElement;
  }
  return null;
}

export function WindowedList<T>({
  items,
  rowHeight,
  overscan = 10,
  render,
  onNearEnd,
  label,
}: {
  items: T[];
  rowHeight: number;
  overscan?: number;
  render: (item: T, index: number) => ReactNode;
  /** Called as the window nears the end of what is loaded, to fetch more. */
  onNearEnd?: () => void;
  label: string;
}) {
  const list = useRef<HTMLUListElement>(null);
  const [range, setRange] = useState({ start: 0, end: Math.min(items.length, 40) });
  const nearEnd = useRef(onNearEnd);
  nearEnd.current = onNearEnd;

  useEffect(() => {
    const el = list.current;
    if (!el) return;
    const parent = scrollParent(el);
    const target: HTMLElement | Window = parent ?? window;

    const compute = () => {
      const top = el.getBoundingClientRect().top - (parent ? parent.getBoundingClientRect().top : 0);
      const viewport = parent ? parent.clientHeight : window.innerHeight;
      const hidden = Math.max(0, -top);
      const start = Math.max(0, Math.floor(hidden / rowHeight) - overscan);
      const end = Math.min(items.length, Math.ceil((hidden + viewport - Math.max(0, top)) / rowHeight) + overscan);
      setRange((r) => (r.start === start && r.end === end ? r : { start, end }));
      if (end >= items.length - overscan) nearEnd.current?.();
    };

    compute();
    target.addEventListener("scroll", compute, { passive: true });
    window.addEventListener("resize", compute);
    return () => {
      target.removeEventListener("scroll", compute);
      window.removeEventListener("resize", compute);
    };
  }, [items.length, rowHeight, overscan]);

  const start = Math.min(range.start, items.length);
  const end = Math.min(Math.max(range.end, start), items.length);

  return (
    <ul
      ref={list}
      aria-label={label}
      className="divide-y divide-[var(--line)]"
      style={{ paddingTop: start * rowHeight, paddingBottom: (items.length - end) * rowHeight }}
    >
      {items.slice(start, end).map((item, i) => render(item, start + i))}
    </ul>
  );
}
