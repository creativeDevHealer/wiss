"use client";

import { useLayoutEffect, type RefObject } from "react";

/** Preserve the reference's 48px scroll entrance without adding layout wrappers. */
export function useLandingMotion(root: RefObject<HTMLDivElement | null>) {
  useLayoutEffect(() => {
    const shell = root.current;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
    if (!shell || reduced.matches || !window.IntersectionObserver) return;
    const targets = new Set<HTMLElement>();
    const observer = new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const element = entry.target as HTMLElement;
        element.dataset.revealState = "visible";
        observer.unobserve(element);
      }
    }, { threshold: 0.06 });
    const register = () => {
      for (const element of shell.querySelectorAll<HTMLElement>("[data-reveal]")) {
        // A whole card enters once; its own children must not move twice.
        if (targets.has(element) || element.parentElement?.closest("[data-reveal]")) continue;
        targets.add(element);
        element.dataset.revealState = "waiting";
        observer.observe(element);
      }
    };
    register();
    // Plan cards arrive from the live catalogue after the initial render.
    const additions = new MutationObserver(register);
    additions.observe(shell, { childList: true, subtree: true });
    const revealAll = () => {
      if (!reduced.matches) return;
      observer.disconnect();
      additions.disconnect();
      for (const element of targets) delete element.dataset.revealState;
    };
    reduced.addEventListener("change", revealAll);
    return () => {
      observer.disconnect();
      additions.disconnect();
      reduced.removeEventListener("change", revealAll);
      for (const element of targets) delete element.dataset.revealState;
    };
  }, [root]);
}
