"use client";

import { PageHeader } from "@/components/shell/PageHeader";
import { Skeleton } from "@/components/ui/Skeleton";
import { useT } from "@/lib/i18n/client";

/**
 * /live/[id] while it loads — used by loading.tsx on navigation and by the
 * page until the session has been read, so the hand-over moves nothing.
 */
export function LiveRouteLoading() {
  const t = useT();
  return (
    <>
      <PageHeader
        title={
          <>
            <span className="sr-only">{t("cap.live.title")}</span>
            <Skeleton w={220} h={22} r={6} />
          </>
        }
      />
      <main id="main" className="mx-auto max-w-5xl px-6 py-6" aria-busy="true">
        <div className="mb-4">
          <Skeleton w={320} h={18} r={6} />
        </div>
        <div className="surface grid gap-4 p-4 sm:grid-cols-2">
          <div className="space-y-3">
            <Skeleton w={120} h={12} r={4} />
            <Skeleton w={260} h={14} r={4} />
            <Skeleton w={220} h={14} r={4} />
            <Skeleton w={240} h={14} r={4} />
          </div>
          <div className="space-y-3">
            <Skeleton w={160} h={28} r={8} />
            <Skeleton w={260} h={64} r={12} />
          </div>
        </div>
      </main>
    </>
  );
}
