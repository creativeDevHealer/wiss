"use client";

import { usePathname, useSearchParams } from "next/navigation";
import { useEffect, useState } from "react";

/**
 * A thin progress bar along the top edge during client-side navigation.
 *
 * The App Router keeps the old page on screen until the new one is ready, and
 * shows nothing while it waits. In development, where a route compiles on its
 * first visit, that silence lasts seconds and reads as a dead click. This bar
 * starts the instant an internal link is pressed and completes when the new
 * URL has rendered.
 *
 * Clicks are caught in the capture phase because <Link> calls preventDefault
 * in its own handler, so by the bubble phase every client-side navigation
 * looks cancelled. The cost: an anchor whose own handler cancels navigation
 * would start the bar with nothing to finish it — hence the safety timeout.
 */
type Phase = "idle" | "running" | "finishing";

export function NavigationProgress() {
  const pathname = usePathname();
  // A string, not the params object: an unstable object in the dependency list
  // would "finish" the bar on the very render that started it.
  const search = useSearchParams().toString();
  const [phase, setPhase] = useState<Phase>("idle");

  // The router has rendered a new URL: finish.
  useEffect(() => {
    setPhase((p) => (p === "running" ? "finishing" : p));
  }, [pathname, search]);

  useEffect(() => {
    if (phase === "finishing") {
      const t = setTimeout(() => setPhase("idle"), 400);
      return () => clearTimeout(t);
    }
    if (phase === "running") {
      // A navigation that never commits must not leave a bar stuck on screen.
      const t = setTimeout(() => setPhase("finishing"), 15_000);
      return () => clearTimeout(t);
    }
  }, [phase]);

  useEffect(() => {
    function onClick(e: MouseEvent) {
      if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      const a = (e.target as Element | null)?.closest("a");
      if (!a || !a.href || a.hasAttribute("download")) return;
      if (a.target && a.target !== "_self") return;

      const url = new URL(a.href, window.location.href);
      if (url.origin !== window.location.origin) return;
      // Full-page hops — the OAuth start routes — are the browser's to show.
      if (url.pathname.startsWith("/api/")) return;
      // The same page, including in-page anchors such as the skip link.
      if (url.pathname === window.location.pathname && url.search === window.location.search) return;

      setPhase("running");
    }
    document.addEventListener("click", onClick, true);
    return () => document.removeEventListener("click", onClick, true);
  }, []);

  return (
    <div aria-hidden className="pointer-events-none fixed inset-x-0 top-0 z-[200] h-[2.5px] print:hidden">
      <div className={`nav-progress nav-progress-${phase} h-full bg-[var(--color-brand-500)]`} />
    </div>
  );
}
