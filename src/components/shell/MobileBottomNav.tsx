"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { FileText, Home, MessageSquare, Mic, Settings } from "@/components/icons";
import { useT } from "@/lib/i18n/client";
import type { TKey } from "@/lib/i18n/translate";

const ITEMS: { href: string; label: TKey; icon: typeof Home }[] = [
  { href: "/dashboard", label: "cap.nav.dashboard", icon: Home },
  { href: "/meetings", label: "cap.nav.mobileMeetings", icon: FileText },
  { href: "/record", label: "cap.topBar.record", icon: Mic },
  { href: "/assistant", label: "cap.nav.mobileAssistant", icon: MessageSquare },
  { href: "/settings", label: "settings.title", icon: Settings },
];

export function MobileBottomNav() {
  const t = useT();
  const pathname = usePathname();

  return (
    <nav
      aria-label={t("cap.nav.mainNav")}
      className="mobile-bottom-nav fixed inset-x-0 bottom-0 z-40 border-t border-[var(--line)] bg-[var(--surface)] lg:hidden print:hidden"
    >
      <ul className="mx-auto grid h-[68px] max-w-lg grid-cols-5 items-center gap-1 px-2">
        {ITEMS.map(({ href, label, icon: Icon }) => {
          const active = pathname === href || pathname.startsWith(`${href}/`);
          return (
            <li key={href} className="min-w-0">
              <Link
                href={href}
                aria-current={active ? "page" : undefined}
                className={`flex min-h-14 flex-col items-center justify-center gap-1 rounded-xl px-1 text-[0.6875rem] font-medium transition-colors ${
                  active
                    ? "bg-[var(--tint-brand)] text-[var(--accent-brand)]"
                    : "text-[var(--muted)] hover:bg-[var(--sunken)]"
                }`}
              >
                <Icon size={22} variant={active ? "Bold" : "Linear"} aria-hidden />
                <span className="max-w-full truncate">{t(label)}</span>
              </Link>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
