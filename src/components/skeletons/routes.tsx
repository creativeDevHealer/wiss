"use client";

import Link from "next/link";
import { ArrowLeft } from "@/components/icons";
import { OnboardingLayout } from "@/components/onboarding/OnboardingChrome";
import { PageHeader } from "@/components/shell/PageHeader";
import { Skeleton } from "@/components/ui/Skeleton";
import { brand } from "@/lib/brand";
import { useT } from "@/lib/i18n/client";
import {
  AssistantSkeleton,
  MeetingDetailSkeleton,
  MeetingListSkeleton,
  MeetingsPageSkeleton,
  OnboardingStepSkeleton,
  RecordPageSkeleton,
  SettingsSkeleton,
  SettingsTabsSkeleton,
  UploadPageSkeleton,
} from "./index";

/**
 * Whole-route loading states.
 *
 * Each is used twice: by the route's loading.tsx, which Next.js shows the
 * instant the route is navigated to — before its code or data has arrived —
 * and by the page itself while its data loads. One definition for both means
 * the hand-over from one to the other cannot move anything: the same header
 * with the same title, the same <main>, the same skeleton.
 *
 * A client module because PageHeader and OnboardingLayout are rendered from
 * client pages everywhere else; keeping them on one side of the boundary is
 * simpler than proving each server-safe.
 */

export function MeetingsRouteLoading() {
  const t = useT();
  return (
    <>
      <PageHeader title={t("plat.skeletons.meetingsTitle")} showBack={false} />
      <main id="main" className="mx-auto max-w-5xl px-6 py-8">
        <MeetingsPageSkeleton />
      </main>
    </>
  );
}

/** The meeting page's own header and columns (app/meetings/[id]/page.tsx) — change them together. */
export function MeetingDetailRouteLoading() {
  const t = useT();
  return (
    <div className="flex flex-col lg:h-dvh">
      {/* The title is a skeleton, but the back link stays live: nobody should
          have to wait for a load to finish in order to leave it. */}
      <div className="flex h-16 shrink-0 items-center gap-3 border-b border-[var(--line)] px-4 lg:px-6">
        <Link
          href="/meetings"
          aria-label={t("mtg.workspace.backToList")}
          title={t("mtg.workspace.backToList")}
          className="grid size-9 shrink-0 place-items-center rounded-lg text-[var(--ink-2)] transition hover:bg-[var(--sunken)] hover:text-[var(--ink)]"
        >
          <ArrowLeft size={22} className="rtl:rotate-180" />
        </Link>
        <div className="flex min-w-0 flex-1 flex-col gap-2">
          <span className="sr-only">{t("plat.skeletons.meetingTitle")}</span>
          <Skeleton w={220} h={15} r={6} />
          <Skeleton w={140} h={10} />
        </div>
        <Skeleton w={32} h={32} r={8} />
      </div>
      <main id="main" className="flex min-h-0 flex-1 flex-col">
        <MeetingDetailSkeleton />
      </main>
    </div>
  );
}

export function SettingsRouteLoading() {
  const t = useT();
  return (
    <>
      <PageHeader title={t("plat.skeletons.settingsTitle")} showBack={false} />
      <SettingsTabsSkeleton />
      <main id="main" className="mx-auto max-w-3xl space-y-5 px-6 py-8">
        <SettingsSkeleton />
      </main>
    </>
  );
}

export function AssistantRouteLoading() {
  const t = useT();
  return (
    <>
      <PageHeader title={brand.name} subtitle={t("plat.skeletons.assistantSubtitle")} showBack={false} />
      <main id="main" className="mx-auto max-w-[62rem] px-6 py-8">
        <AssistantSkeleton />
      </main>
    </>
  );
}

// Record and upload load no data, so only their loading.tsx uses these — they
// cover the moment a route's code is still arriving. The titles repeat the
// pages' own PageHeader props; change them together.
export function RecordRouteLoading() {
  const t = useT();
  return (
    <>
      <PageHeader
        title={t("plat.skeletons.recordTitle")}
        subtitle={t("plat.skeletons.recordSubtitle")}
        width="narrow"
      />
      <main id="main" className="mx-auto max-w-[39rem] px-6 py-9">
        <RecordPageSkeleton />
      </main>
    </>
  );
}

export function UploadRouteLoading() {
  const t = useT();
  return (
    <>
      <PageHeader
        title={t("plat.skeletons.uploadTitle")}
        subtitle={t("plat.skeletons.uploadSubtitle")}
        width="narrow"
        showBack={false}
      />
      <main id="main" className="mx-auto max-w-[39rem] px-6 py-9">
        <UploadPageSkeleton />
      </main>
    </>
  );
}

export function TasksRouteLoading() {
  const t = useT();
  return (
    <>
      <PageHeader title={t("plat.skeletons.tasksTitle")} subtitle={t("plat.skeletons.tasksSubtitle")} />
      <main id="main" className="mx-auto max-w-4xl px-6 py-8">
        <div className="mb-4 flex gap-2">
          <Skeleton w={72} h={30} r={999} />
          <Skeleton w={72} h={30} r={999} />
          <Skeleton w={60} h={30} r={999} />
        </div>
        <section className="surface overflow-hidden">
          <MeetingListSkeleton rows={6} />
        </section>
      </main>
    </>
  );
}

export function OnboardingRouteLoading() {
  return (
    <OnboardingLayout step={1} art={null}>
      <OnboardingStepSkeleton />
    </OnboardingLayout>
  );
}
