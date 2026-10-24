"use client";

import { Suspense } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { SettingsSkeleton } from "@/components/skeletons";
import { SettingsRouteLoading } from "@/components/skeletons/routes";
import {
  Bell,
  CreditCard,
  Settings as SettingsIcon,
  ShieldTick,
  User,
  UserPlus,
  UsersRound,
} from "@/components/icons";
import { PageHeader } from "@/components/shell/PageHeader";
import { useStore } from "@/lib/store";
import { useT } from "@/lib/i18n/client";
import type { TKey } from "@/lib/i18n/translate";
import { GeneralTab } from "./tabs/GeneralTab";
import { MeetingsTab } from "./tabs/MeetingsTab";
import { IntegrationsTab } from "./tabs/IntegrationsTab";
import { NotificationsTab } from "./tabs/NotificationsTab";
import { TeamTab } from "./tabs/TeamTab";
import { BillingTab } from "./tabs/BillingTab";
import { SecurityTab } from "./tabs/SecurityTab";

const TABS = [
  { key: "general", icon: User },
  { key: "meetings", icon: UsersRound },
  { key: "integrations", icon: SettingsIcon },
  { key: "notifications", icon: Bell },
  { key: "team", icon: UserPlus },
  { key: "billing", icon: CreditCard },
  { key: "security", icon: ShieldTick },
] as const;

type TabKey = (typeof TABS)[number]["key"];

export default function SettingsPage() {
  return (
    <Suspense fallback={<SettingsRouteLoading />}>
      <SettingsInner />
    </Suspense>
  );
}

function SettingsInner() {
  const t = useT();
  const router = useRouter();
  const params = useSearchParams();
  const raw = params.get("tab");
  const tab: TabKey = (TABS.find((x) => x.key === raw)?.key ?? "general") as TabKey;
  const { ready } = useStore();

  return (
    <>
      {/* The reference header: "הגדרות חשבון" over the content column. The
          sidebar keeps its short "הגדרות" (settings.title). */}
      <PageHeader title={t("settings.pageTitle")} width="wide" showBack={false} />

      {/* FR-SET-001: every tab is independently addressable by URL. */}
      <nav
        aria-label={t("settings.tabsLabel")}
        className="sticky top-0 z-20 border-b border-[var(--line)] bg-[var(--surface)]/95 backdrop-blur"
      >
        {/* Centred as in the reference; w-max + mx-auto still scrolls from the
            start when the tabs are wider than the screen. */}
        <div className="overflow-x-auto scroll-thin">
          <ul className="mx-auto flex w-max gap-1 px-6">
            {TABS.map(({ key, icon: Icon }) => {
              const active = key === tab;
              return (
                <li key={key}>
                  <button
                    type="button"
                    onClick={() => router.replace(`/settings?tab=${key}`, { scroll: false })}
                    aria-current={active ? "page" : undefined}
                    className={`inline-flex items-center gap-1.5 whitespace-nowrap border-b-2 px-4 py-3.5 text-[0.875rem] transition focus-visible:outline-2 focus-visible:outline-[var(--color-brand-500)] ${
                      active
                        ? "border-[var(--color-brand-600)] font-semibold text-[var(--accent-brand-strong)]"
                        : "border-transparent font-medium text-[var(--ink-2)] hover:text-[var(--ink)]"
                    }`}
                  >
                    <Icon size={15} variant="Bold" className={active ? "" : "text-[var(--muted)]"} />
                    {t(`settings.tabs.${key}` as TKey)}
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      </nav>

      <main id="main" className="mx-auto max-w-[49.5rem] space-y-5 px-6 py-6">
        {/* The tabs read the store, so they wait for the first load; before it
            they would present defaults as though they were this account's. */}
        {!ready ? (
          <SettingsSkeleton />
        ) : (
          <>
            {tab === "general" && <GeneralTab />}
            {tab === "meetings" && <MeetingsTab />}
            {tab === "integrations" && <IntegrationsTab />}
            {tab === "notifications" && <NotificationsTab />}
            {tab === "team" && <TeamTab />}
            {tab === "billing" && <BillingTab />}
            {tab === "security" && <SecurityTab />}
          </>
        )}
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[var(--line)] bg-[var(--surface)] p-4 text-sm">
          <span>{t.locale === "he" ? "צריכים עזרה? אנחנו כאן." : "Need help? We're here."}</span>
          <a href="mailto:office@dply.co" className="rounded font-semibold text-[var(--accent-brand-strong)] underline underline-offset-4 focus-visible:outline-2 focus-visible:outline-[var(--color-brand-500)]"><bdi>office@dply.co</bdi></a>
        </div>
      </main>
    </>
  );
}
