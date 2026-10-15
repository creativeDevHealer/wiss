"use client";

import Link from "next/link";
import { useContext, type ReactNode } from "react";
import { ArrowLeft, Menu } from "@/components/icons";
import { useT } from "@/lib/i18n/client";
import { AppChromeContext, ShellMenuContext } from "./chromeRoutes";

/**
 * The cloud band that tops every page except the dashboard.
 *
 * Inside the application chrome the top bar is the page's banner, so this
 * renders as a plain block; on a public page (docs, legal) it is the banner
 * itself. One <header> landmark per page either way (NFR-013).
 *
 * The arrow is a logical back control: `ArrowLeft` points left, which is
 * "back" in English, and mirrors to point right under `dir="rtl"`, which is
 * "back" in Hebrew.
 *
 * Inside the application, below the large breakpoint where the navigation
 * column is hidden, a menu button opens the navigation drawer — the same one
 * the dashboard's top bar opens — so every page can reach every other.
 */
export function PageHeader({
  title,
  subtitle,
  width = "wide",
  action,
  backHref = "/dashboard",
  backLabel,
  showBack = true,
}: {
  title: ReactNode;
  subtitle?: string;
  width?: "wide" | "narrow";
  action?: ReactNode;
  backHref?: string;
  backLabel?: string;
  showBack?: boolean;
}) {
  const t = useT();
  const inApp = useContext(AppChromeContext) === "app";
  const openMenu = useContext(ShellMenuContext);
  const Tag = inApp ? "div" : "header";
  const max = width === "wide" ? "max-w-5xl" : "max-w-3xl";
  const label = backLabel ?? t(backHref === "/dashboard" ? "plat.common.backToDashboard" : "plat.common.back");
  return (
    <Tag className="bg-clouds-soft border-b border-[var(--line)] print:border-0">
      <div className={`mx-auto ${max} px-6 py-6 print:px-0`}>
        <div className="flex items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            {openMenu ? (
              <button
                type="button"
                onClick={openMenu}
                aria-label={t("cap.topBar.openMenu")}
                className="grid size-8 shrink-0 place-items-center rounded-lg bg-[var(--on-clouds-chip)] text-[var(--ink-2)] backdrop-blur transition hover:bg-[var(--on-clouds-chip-hover)] lg:hidden print:hidden"
              >
                <Menu size={18} />
              </button>
            ) : null}
            {showBack ? (
              <Link
                href={backHref}
                aria-label={label}
                className="grid size-8 shrink-0 place-items-center rounded-lg bg-[var(--on-clouds-chip)] text-[var(--ink-2)] backdrop-blur transition hover:bg-[var(--on-clouds-chip-hover)] print:hidden"
              >
                {/* Iconsax draws this arrow small inside its box; 22 matches the reference. */}
                <ArrowLeft size={22} className="rtl:rotate-180" />
              </Link>
            ) : null}
            <div>
              <h1 className="text-[1.375rem] font-extrabold leading-7 tracking-tight text-[var(--ink)]">
                {title}
              </h1>
              {subtitle ? (
                <p className="mt-0.5 text-[0.8125rem] text-[var(--ink-2)]">{subtitle}</p>
              ) : null}
            </div>
          </div>
          {action}
        </div>
      </div>
    </Tag>
  );
}
