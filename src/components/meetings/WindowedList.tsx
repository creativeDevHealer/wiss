"use client";

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";

/**
 * Windowed rendering for the archive. NFR-021: the list stays responsive at
 * 5,000 meetings because only the rows in view (plus a margin) are in the
 * DOM; the rest are represented by padding of the exact height they would
 * take.
 *
 * That padding is exact because the list is told what each item takes, never
 * because every item is the same: `rowHeight` is what a row takes, and
 * `itemHeight` — where the caller has items of more than one kind, such as a
 * recency heading among the meetings — gives each its own. A heading is then
 * as small as it reads instead of being padded out to a row.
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

/** The item at `y` pixels down the list: the last one that starts at or before it. */
function indexAt(offsets: number[], y: number): number {
  let low = 0;
  let high = offsets.length - 2; // offsets holds one more entry than there are items.
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if (offsets[mid] <= y) low = mid;
    else high = mid - 1;
  }
  return Math.max(0, low);
}

export function WindowedList<T>({
  items,
  rowHeight,
  itemHeight,
  overscan = 10,
  render,
  onNearEnd,
  label,
}: {
  items: T[];
  rowHeight: number;
  /**
   * What one item takes, where they differ. Must be stable (useCallback) and
   * must agree with what `render` draws, or the padding would be off by the
   * difference.
   */
  itemHeight?: (item: T, index: number) => number;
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

  // Where each item starts, and — in the last entry — the list's whole height.
  const offsets = useMemo(() => {
    const out = new Array<number>(items.length + 1);
    out[0] = 0;
    for (let i = 0; i < items.length; i++) out[i + 1] = out[i] + (itemHeight ? itemHeight(items[i], i) : rowHeight);
    return out;
  }, [items, rowHeight, itemHeight]);

  useEffect(() => {
    const el = list.current;
    if (!el) return;
    const parent = scrollParent(el);
    const target: HTMLElement | Window = parent ?? window;
    const count = offsets.length - 1;

    const compute = () => {
      const top = el.getBoundingClientRect().top - (parent ? parent.getBoundingClientRect().top : 0);
      const viewport = parent ? parent.clientHeight : window.innerHeight;
      const hidden = Math.max(0, -top);
      const start = Math.max(0, indexAt(offsets, hidden) - overscan);
      const end = Math.min(count, indexAt(offsets, hidden + viewport - Math.max(0, top)) + 1 + overscan);
      setRange((r) => (r.start === start && r.end === end ? r : { start, end }));
      if (end >= count - overscan) nearEnd.current?.();
    };

    compute();
    target.addEventListener("scroll", compute, { passive: true });
    window.addEventListener("resize", compute);
    return () => {
      target.removeEventListener("scroll", compute);
      window.removeEventListener("resize", compute);
    };
  }, [offsets, overscan]);

  const start = Math.min(range.start, items.length);
  const end = Math.min(Math.max(range.end, start), items.length);

  return (
    <ul
      ref={list}
      aria-label={label}
      className="divide-y divide-[var(--line)]"
      style={{ paddingTop: offsets[start], paddingBottom: offsets[items.length] - offsets[end] }}
    >
      {items.slice(start, end).map((item, i) => render(item, start + i))}
    </ul>
  );
}
