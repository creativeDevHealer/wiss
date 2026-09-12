"use client";

import { Suspense } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { SettingsSkeleton } from "@/components/skeletons";
import { SettingsRouteLoading } from "@/components/skeletons/routes";
import {
  Bell,
  CreditCard,
  Settings as SettingsIcon,
  Shield,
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
  { key: "security", icon: Shield },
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
      <PageHeader title={t("settings.title")} />

      {/* FR-SET-001: every tab is independently addressable by URL. */}
      <nav
        aria-label={t("settings.tabsLabel")}
        className="sticky top-0 z-20 border-b border-[var(--line)] bg-[var(--surface)]/95 backdrop-blur"
      >
        <ul className="mx-auto flex max-w-5xl gap-1 overflow-x-auto px-6 scroll-thin">
          {TABS.map(({ key, icon: Icon }) => {
            const active = key === tab;
            return (
              <li key={key}>
                <button
                  type="button"
                  onClick={() => router.replace(`/settings?tab=${key}`, { scroll: false })}
                  aria-current={active ? "page" : undefined}
                  className={`inline-flex items-center gap-1.5 whitespace-nowrap border-b-2 px-3.5 py-3.5 text-[0.875rem] font-semibold transition focus-visible:outline-2 focus-visible:outline-[var(--color-brand-500)] ${
                    active
                      ? "border-[var(--color-brand-600)] text-[var(--accent-brand-strong)]"
                      : "border-transparent text-[var(--muted)] hover:text-[var(--ink)]"
                  }`}
                >
                  <Icon size={15} />
                  {t(`settings.tabs.${key}` as TKey)}
                </button>
              </li>
            );
          })}
        </ul>
      </nav>

      <main id="main" className="mx-auto max-w-3xl space-y-5 px-6 py-8">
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
      </main>
    </>
  );
}
