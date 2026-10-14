import { createContext } from "react";

/**
 * Which pages the application chrome wraps. NFR-013, §14.
 *
 *   app     navigation landmark, top bar (capture controls, notification centre,
 *           tour restart), then the page, then the legal footer
 *   bare    the page and the legal footer only — sign-in, onboarding, the
 *           public documents, share links, recipient landings, 404
 *   print   nothing but the page: a printable view must print as itself
 *
 * Pure, so the rule can be read — and tested — without rendering anything.
 */
export type ChromeMode = "app" | "bare" | "print";

/** Signed-in application routes. Each renders its own <main>; the chrome never adds one. */
export const APP_ROUTES = [
  "/dashboard",
  "/meetings",
  "/tasks",
  "/record",
  "/upload",
  "/assistant",
  "/settings",
  "/checkout",
] as const;

export function chromeFor(pathname: string, signedIn: boolean): ChromeMode {
  const path = pathname.replace(/\/+$/, "") || "/";
  // Any page whose last segment is `print` is a print layout (meetings/[id]/print today).
  if (/(^|\/)print$/.test(path)) return "print";
  // An embedded meeting (/embed/[token]) is framed in someone else's page:
  // nothing around it but itself, like a printout.
  if (path.startsWith("/embed/")) return "print";
  // The live meeting view draws its own full-screen chrome.
  if (path === "/live" || path.startsWith("/live/")) return "bare";
  if (APP_ROUTES.some((p) => path === p || path.startsWith(`${p}/`))) return "app";
  // Pricing is public; a signed-in visitor sees it inside the application.
  if (path === "/pricing" && signedIn) return "app";
  return "bare";
}

/**
 * The mode the current page is rendered in. PageHeader reads it: inside the
 * application the top bar is the page's banner, so a page header must not be
 * a second <header> landmark.
 */
export const AppChromeContext = createContext<ChromeMode>("bare");

/**
 * Opens the navigation drawer, for screens below the large breakpoint where
 * the navigation column is hidden. AppShell provides it, so PageHeader can
 * offer the menu on every application page; outside the application it is null.
 */
export const ShellMenuContext = createContext<(() => void) | null>(null);
