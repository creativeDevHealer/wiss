"use client";

import Link from "next/link";
import { Menu } from "@/components/icons";
import { BrandLockup } from "@/lib/brand";
import { useT } from "@/lib/i18n/client";

export function MobileBrandHeader({ onOpenMenu }: { onOpenMenu: () => void }) {
  const t = useT();
  return (
    <div className="sticky top-0 z-30 h-[var(--mobile-header-height)] shrink-0 border-b border-[var(--line)] bg-[var(--surface)] pt-[env(safe-area-inset-top,0px)] lg:hidden print:hidden">
      <div className="relative flex h-full items-center justify-center">
        <button
          type="button"
          onClick={onOpenMenu}
          aria-label={t("cap.topBar.openMenu")}
          data-tour="menu"
          className="absolute start-3 grid size-11 place-items-center rounded-xl text-[var(--ink-2)] transition hover:bg-[var(--sunken)]"
        >
          <Menu size={20} />
        </button>
        <Link
          href="/dashboard"
          aria-label={t("plat.common.backToDashboard")}
          className="flex min-h-11 items-center rounded-lg px-3"
        >
          <BrandLockup size={32} />
        </Link>
      </div>
    </div>
  );
}
