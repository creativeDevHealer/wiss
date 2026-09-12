import type { CSSProperties, ReactNode } from "react";
import type { TKey } from "@/lib/i18n/translate";
import { T } from "./T";

/**
 * Loading placeholders. §18, NFR-013 (progress is announced, not only drawn).
 *
 * The rules these exist to enforce:
 *
 *  - A skeleton has the *shape* of what is coming. A page that shows its empty
 *    state while data loads ("no meetings yet") is not loading, it is wrong —
 *    and that is what every data page did before these existed.
 *  - One announcement per region. Blocks are aria-hidden; the LoadingRegion
 *    around them says "loading" once, politely, and sets aria-busy.
 *  - No flash on a fast load. The region fades in only after 150ms, so data
 *    that arrives inside that window never shows grey at all.
 *  - The sweep is decoration, so under prefers-reduced-motion it stops and the
 *    blocks simply sit still (globals.css).
 *
 * No hooks and no "use client": these render identically on the server and the
 * client, so a route-level loading.tsx can use them unchanged. The one word
 * they speak comes through <T>, a client leaf that reads the interface
 * language (C22).
 */

type Length = number | string;
const css = (v?: Length) => (typeof v === "number" ? `${v}px` : v);

/** One placeholder block. */
export function Skeleton({
  w = "100%",
  h = 12,
  r,
  circle = false,
  strong = false,
  className = "",
  style,
}: {
  w?: Length;
  h?: Length;
  /** Corner radius. Defaults to the 6px of a text line. */
  r?: Length;
  /** Fully rounded — avatars, pills, toggles. */
  circle?: boolean;
  /** For skeletons on --sunken, where the default base all but disappears. */
  strong?: boolean;
  className?: string;
  style?: CSSProperties;
}) {
  return (
    <span
      aria-hidden
      className={`skeleton shrink-0 ${strong ? "skeleton-strong" : ""} ${className}`}
      style={{
        width: css(w),
        height: css(h),
        borderRadius: circle ? "9999px" : css(r),
        ...style,
      }}
    />
  );
}

/** A paragraph: full-width lines, the last one short, the way real text ends. */
export function SkeletonText({
  lines = 3,
  h = 10,
  gap = 9,
  last = "62%",
  strong = false,
  className = "",
}: {
  lines?: number;
  h?: number;
  gap?: number;
  last?: Length;
  strong?: boolean;
  className?: string;
}) {
  return (
    <span aria-hidden className={`flex flex-col ${className}`} style={{ gap }}>
      {Array.from({ length: lines }, (_, i) => (
        <Skeleton
          key={i}
          h={h}
          strong={strong}
          w={lines > 1 && i === lines - 1 ? last : "100%"}
        />
      ))}
    </span>
  );
}

/**
 * Wraps a skeleton so assistive technology hears "loading" once, rather than
 * nothing (a silent grey page) or once per bar. `label` is an already
 * translated override; otherwise `labelKey` names the dictionary entry.
 */
export function LoadingRegion({
  label,
  labelKey = "common.loading",
  className = "",
  children,
}: {
  label?: string;
  labelKey?: TKey;
  className?: string;
  children: ReactNode;
}) {
  return (
    <div role="status" aria-busy="true" aria-live="polite" className={`skeleton-region ${className}`}>
      <span className="sr-only">{label ?? <T k={labelKey} />}</span>
      {children}
    </div>
  );
}
