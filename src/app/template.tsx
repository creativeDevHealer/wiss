import type { ReactNode } from "react";

/**
 * Route entry.
 *
 * A template re-mounts on every navigation, unlike a layout, which makes it the
 * place for the fade a route arrives with — the difference between a page that
 * cuts in and one that settles in.
 *
 * Opacity only, never transform. A transformed ancestor becomes the containing
 * block for every position:fixed descendant — the modals, the mobile drawer,
 * the guided tour — so a slide here would pin them to this div for as long as
 * it animated. And no fill-mode, so once the fade ends no animation stays in
 * effect and no stacking context is left behind.
 */
export default function Template({ children }: { children: ReactNode }) {
  return <div className="route-enter">{children}</div>;
}
