"use client";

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
      <PageHeader title={t("plat.skeletons.meetingsTitle")} />
      <main id="main" className="mx-auto max-w-5xl px-6 py-8">
        <MeetingsPageSkeleton />
      </main>
    </>
  );
}

export function MeetingDetailRouteLoading() {
  const t = useT();
  return (
    <>
      {/* The title is a skeleton, but the back link stays live: nobody should
          have to wait for a load to finish in order to leave it. */}
      <PageHeader
        title={
          <>
            <span className="sr-only">{t("plat.skeletons.meetingTitle")}</span>
            <Skeleton w={220} h={22} r={6} />
          </>
        }
        backHref="/meetings"
      />
      <main id="main" className="mx-auto max-w-6xl px-6 py-6">
        <MeetingDetailSkeleton />
      </main>
    </>
  );
}

export function SettingsRouteLoading() {
  const t = useT();
  return (
    <>
      <PageHeader title={t("plat.skeletons.settingsTitle")} />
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
      <PageHeader title={brand.name} subtitle={t("plat.skeletons.assistantSubtitle")} />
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
