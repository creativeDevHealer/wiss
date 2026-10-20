"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { usePathname, useRouter } from "next/navigation";
import { Close } from "@/components/icons";
import { NavSidebar, QuotaBanner } from "./NavSidebar";
import { UtilityRail } from "./UtilityRail";
import { TopBar } from "./TopBar";
import { MobileBottomNav } from "./MobileBottomNav";
import { ModalHost, type ModalKey } from "@/components/modals";
import { GuidedTour } from "@/components/tour/GuidedTour";
import { ResizeHandle } from "./ResizeHandle";
import { ShellMenuContext } from "./chromeRoutes";
import { useDialogBehaviour } from "@/components/ui/Modal";
import { useT } from "@/lib/i18n/client";
import {
  NAV_WIDTH_DEFAULT,
  NAV_WIDTH_MAX,
  NAV_WIDTH_MIN,
  RAIL_WIDTH_DEFAULT,
  RAIL_WIDTH_MAX,
  RAIL_WIDTH_MIN,
  useStore,
} from "@/lib/store";

/**
 * The application chrome. NFR-013
 *
 * Mounted once, by AppChrome in the root layout, around every signed-in page.
 * It used to wrap /dashboard only, which left the rest of the product with a
 * bare <main>: no navigation landmark, no top bar, no route to the capture
 * controls or the notification centre. Because it lives in the root layout it
 * persists across navigations — moving between pages swaps the content column
 * and nothing else.
 *
 * Landmarks, in reading order: the navigation column (<nav>, NavSidebar), the
 * top bar (<header>, the banner), the page's own <main id="main"> — the shell
 * never renders one, every page does exactly once — the dashboard's rail
 * (<aside>), and the legal footer (<footer>).
 */
export function AppShell({ children, footer }: { children: ReactNode; footer?: ReactNode }) {
  const t = useT();
  const pathname = usePathname();
  const router = useRouter();
  const onDashboard = pathname === "/dashboard";
  const { tourDone, ready, signedIn, navWidth, railWidth, set, completeTour } = useStore();
  const [modal, setModal] = useState<ModalKey>(null);
  const [drawer, setDrawer] = useState(false);
  const [tourOpen, setTourOpen] = useState(false);
  const [tourPending, setTourPending] = useState(false);
  const drawerRef = useRef<HTMLDivElement>(null);
  // Stable, so the page headers that read it do not re-render with the shell.
  const openMenu = useCallback(() => setDrawer(true), []);

  // The navigation sits at the inline start: on the right under RTL, where its
  // inner border is on its left and dragging left widens it; on the left under
  // LTR, the mirror image. The rail is the opposite of the navigation.
  const navGrow = t.dir === "rtl" ? "left" : "right";
  const railGrow = t.dir === "rtl" ? "right" : "left";

  // The mobile drawer is a dialog: focus moves in, Tab stays in, Escape closes,
  // and focus returns to the menu button (NFR-011).
  useDialogBehaviour(drawer, () => setDrawer(false), drawerRef);

  // A navigation closes the drawer; the shell persists, so it would otherwise
  // stay open over the next page.
  useEffect(() => {
    setDrawer(false);
  }, [pathname]);

  // /dashboard?open=join opens the join-by-link dialog — the meetings page's
  // empty state links here (FR-MTG-022). Read from window rather than
  // useSearchParams, which would force a Suspense boundary on every page the
  // shell wraps; keyed on the path because the shell no longer remounts.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get("open") !== "join") return;
    setModal("join");
    params.delete("open");
    const qs = params.toString();
    window.history.replaceState(null, "", window.location.pathname + (qs ? `?${qs}` : ""));
  }, [pathname]);

  // The tour spotlights dashboard regions. Restarting it from another page
  // goes to the dashboard first and opens it there.
  useEffect(() => {
    if (tourPending && onDashboard) {
      setTourPending(false);
      setTourOpen(true);
    }
  }, [tourPending, onDashboard]);

  const restartTour = () => {
    if (onDashboard) setTourOpen(true);
    else {
      setTourPending(true);
      router.push("/dashboard");
    }
  };

  // First arrival at the dashboard runs the tour once (FR-ONB-020). It waits for
  // `ready`, not `hydrated`: the tour spotlights [data-tour] elements, and until
  // the first load completes the page is a skeleton that has none of them.
  // `signedIn` too: signing out resets the store to its defaults (tourDone
  // false) a moment before the browser leaves for /login.
  const showTour = tourOpen || (onDashboard && signedIn && ready && !tourDone);

  const closeTour = () => {
    setTourOpen(false);
    // Finishing, skipping, Escape and a click outside all mean "seen". Saved on
    // the server, so it holds on the next sign-in and on another device. A
    // replay from the top bar changes nothing that is already recorded.
    if (!tourDone) void completeTour();
  };

  return (
    <div className="app-shell flex min-h-dvh">
      {/* Navigation on every application page: persistent on large screens, a
          drawer below (opened from the top bar on the home page, from the page
          header everywhere else). It used to be the home page's alone, which
          made every other page read as a separate site with only a back arrow. */}
      <div
        data-tour="nav"
        style={{ width: navWidth }}
        className="relative hidden shrink-0 border-e border-[var(--line)] lg:block print:hidden"
      >
        <div className="sticky top-0 h-dvh">
          <NavSidebar />
        </div>
        <ResizeHandle
          side="inline-end"
          grow={navGrow}
          width={navWidth}
          min={NAV_WIDTH_MIN}
          max={NAV_WIDTH_MAX}
          defaultWidth={NAV_WIDTH_DEFAULT}
          onResize={(w) => set("navWidth", w)}
          label={t("plat.shell.resizeNav")}
        />
      </div>

      {drawer ? (
        <div className="fixed inset-0 z-50 lg:hidden">
          <div
            className="absolute inset-0 animate-fade-in"
            style={{ background: "var(--overlay)" }}
            onClick={() => setDrawer(false)}
          />
          <div
            ref={drawerRef}
            role="dialog"
            aria-modal="true"
            aria-label={t("plat.shell.drawer")}
            tabIndex={-1}
            className="absolute inset-y-0 start-0 w-[260px] animate-fade-up bg-[var(--page)] shadow-2xl outline-none"
          >
            <button
              type="button"
              onClick={() => setDrawer(false)}
              aria-label={t("plat.shell.closeDrawer")}
              className="absolute end-2 top-2 z-10 grid size-8 place-items-center rounded-lg text-[var(--muted)] hover:bg-[var(--sunken)]"
            >
              <Close size={18} />
            </button>
            <NavSidebar onNavigate={() => setDrawer(false)} />
          </div>
        </div>
      ) : null}

      <div className="flex min-w-0 flex-1 flex-col">
        {/* The top bar belongs to the home page, as in the existing app. Every
            other page has its own header (PageHeader), which carries the menu
            button on small screens. */}
        {onDashboard ? (
          <header className="print:hidden">
            <TopBar
              onJoinLink={() => setModal("join")}
              onRestartTour={restartTour}
              onOpenMenu={openMenu}
            />
          </header>
        ) : null}
        {/* A block, not a flex column: pages centre themselves with mx-auto and
            a max width, which a column's stretch alignment would shrink-wrap. */}
        <div className="min-w-0 flex-1">
          {/* FR-BIL-005: the 80% / exhausted quota warning above every application page. */}
          <QuotaBanner />
          <ShellMenuContext.Provider value={openMenu}>{children}</ShellMenuContext.Provider>
        </div>
        {footer}
      </div>

      {onDashboard ? (
        <aside
          aria-label={t("plat.shell.rail")}
          style={{ width: railWidth }}
          className="relative hidden shrink-0 border-s border-[var(--line)] xl:block print:hidden"
        >
          <div className="sticky top-0 max-h-dvh overflow-y-auto scroll-thin">
            <UtilityRail onOpen={setModal} />
          </div>
          <ResizeHandle
            side="inline-start"
            grow={railGrow}
            width={railWidth}
            min={RAIL_WIDTH_MIN}
            max={RAIL_WIDTH_MAX}
            defaultWidth={RAIL_WIDTH_DEFAULT}
            onResize={(w) => set("railWidth", w)}
            label={t("plat.shell.resizeRail")}
          />
        </aside>
      ) : null}

      <MobileBottomNav />
      <ModalHost modal={modal} onClose={() => setModal(null)} />
      <GuidedTour open={showTour} onClose={closeTour} />
    </div>
  );
}
