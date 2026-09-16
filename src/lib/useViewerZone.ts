"use client";

import { useEffect, useState } from "react";
import { CALENDAR_TZ } from "./calendar";

/**
 * The time zone a person reads times in. §18.3, the owner's decision.
 *
 * Everything the server decides stays Asia/Jerusalem — when a bot is
 * dispatched, when a job runs, a quota period, the calendar sync window, the
 * ranges GET /calendar/events is asked for — and only what is read on screen
 * follows the viewer's own clock: the recency headings, a row's date, the
 * meeting page's header, and the rail calendar's days.
 */

/** The browser's own zone, or Jerusalem where there is none to read (server code, a locked-down engine). */
export function viewerTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || CALENDAR_TZ;
  } catch {
    return CALENDAR_TZ;
  }
}

/**
 * The viewer's zone, once the component is on their machine.
 *
 * Asia/Jerusalem until then: a client component is rendered on the server too,
 * where the browser's zone cannot be known, and the first client render has to
 * produce the very markup the server sent or React discards it. So the zone
 * arrives on mount and the dates re-render in it — rather than
 * suppressHydrationWarning, which would leave the server's Jerusalem text on
 * screen (React keeps the server's HTML for a suppressed mismatch) until
 * something else happened to re-render the row.
 */
export function useViewerZone(): string {
  const [zone, setZone] = useState(CALENDAR_TZ);
  // Once: the zone cannot change under a running page (a laptop carried across
  // one keeps the times it was opened with until the next load).
  useEffect(() => {
    const viewer = viewerTimeZone();
    setZone((current) => (viewer === current ? current : viewer));
  }, []);
  return zone;
}
