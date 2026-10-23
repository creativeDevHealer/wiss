"use client";

import { useLayoutEffect, type RefObject } from "react";

/** The published Framer spring: mass 3, damping 100, stiffness 500.
 * Sample the physical response for WAAPI, avoiding a second animation runtime.
 * Step cards use the reference's softer mass 2 / damping 20 / stiffness 120.
 */
function entranceFrames(element: HTMLElement): Keyframe[] {
  const soft = element.dataset.motionSpring === "soft";
  const mass = soft ? 2 : 3;
  const damping = soft ? 20 : 100;
  const stiffness = soft ? 120 : 500;
  const alpha = damping / (2 * mass);
  const omega2 = stiffness / mass;
  const y = Number(element.dataset.motionY ?? 48);
  return Array.from({ length: 91 }, (_, i) => {
    const time = i / 60;
    let remaining: number;
    if (alpha * alpha > omega2) {
      const root = Math.sqrt(alpha * alpha - omega2);
      const a = -alpha + root, b = -alpha - root;
      remaining = (-b * Math.exp(a * time) + a * Math.exp(b * time)) / (a - b);
    } else {
      const omega = Math.sqrt(omega2 - alpha * alpha);
      remaining = Math.exp(-alpha * time) * (Math.cos(omega * time) + alpha / omega * Math.sin(omega * time));
    }
    if (i === 90) remaining = 0;
    return {
      offset: i / 90,
      opacity: Math.max(0, Math.min(1, 1 - remaining)),
      translate: `0 ${y * remaining}px`,
      ...(element.hasAttribute("data-motion-word") ? { filter: `blur(${Math.max(0, remaining * 4)}px)` } : {}),
    };
  });
}

export function useLandingMotion(root: RefObject<HTMLDivElement | null>) {
  useLayoutEffect(() => {
    const shell = root.current;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
    if (!shell || reduced.matches || !window.IntersectionObserver || !Element.prototype.animate) return;
    const targets = new Set<HTMLElement>();
    const animations = new Set<Animation>();
    const reveal = (element: HTMLElement) => {
      // No retained fill: text and focus remain visible even after cancellation.
      element.dataset.revealState = "visible";
      const animation = element.animate(entranceFrames(element), {
        duration: element.hasAttribute("data-reveal-load") ? 650 : 1500,
        delay: Number(element.dataset.motionDelay ?? 100),
        fill: "backwards",
        easing: "linear",
      });
      animations.add(animation);
      animation.finished.then(() => animations.delete(animation)).catch(() => {});
    };
    const observer = new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const element = entry.target as HTMLElement;
        reveal(element);
        observer.unobserve(element);
      }
    }, { threshold: 0.5 });
    const register = () => {
      for (const element of shell.querySelectorAll<HTMLElement>("[data-reveal], [data-reveal-load]")) {
        if (targets.has(element) || element.parentElement?.closest("[data-reveal], [data-reveal-load]")) continue;
        targets.add(element);
        if (element.hasAttribute("data-reveal-load")) reveal(element);
        else {
          element.dataset.revealState = "waiting";
          observer.observe(element);
        }
      }
    };
    register();
    const additions = new MutationObserver(register);
    additions.observe(shell, { childList: true, subtree: true });
    const clear = () => {
      observer.disconnect();
      additions.disconnect();
      for (const animation of animations) animation.cancel();
      for (const element of targets) delete element.dataset.revealState;
    };
    const reduce = () => { if (reduced.matches) clear(); };
    reduced.addEventListener("change", reduce);
    return () => { clear(); reduced.removeEventListener("change", reduce); };
  }, [root]);
}
