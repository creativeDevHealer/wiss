import { LoadingRegion, Skeleton, SkeletonText } from "@/components/ui/Skeleton";

/**
 * Page-shaped loading states.
 *
 * Each mirrors the page it stands in for — the same containers, paddings and
 * column split — so the swap to real content moves nothing but the content.
 * That is the whole value of a skeleton over a spinner, and it decays the
 * moment a page's layout changes without its skeleton. Change them together.
 *
 * Hook-free, like the Skeleton primitives: route-level loading.tsx files
 * render these from the server. The announced label is a dictionary key.
 */

/* ---------------------------------------------------------------- meetings */

// Varied, so a list reads as a list rather than a stack of identical bars.
const TITLE_WIDTHS = ["58%", "44%", "66%", "50%", "38%", "61%", "47%", "55%"];

/** One MeetingRow: source tile, title over a meta line, status pill. */
export function MeetingRowSkeleton({ index = 0 }: { index?: number }) {
  return (
    <li className="flex items-center gap-3.5 px-5 py-3.5">
      <Skeleton w={36} h={36} r={12} />
      <span className="flex min-w-0 flex-1 flex-col gap-2">
        <Skeleton h={12} w={TITLE_WIDTHS[index % TITLE_WIDTHS.length]} />
        <Skeleton h={9} w="34%" />
      </span>
      <Skeleton w={64} h={22} circle />
    </li>
  );
}

/** A meetings list, as it sits inside a `surface` card. `label` overrides the announcement. */
export function MeetingListSkeleton({
  rows = 4,
  label,
}: {
  rows?: number;
  label?: string;
}) {
  return (
    <LoadingRegion label={label} labelKey="plat.skeletons.meetings">
      <ul className="divide-y divide-[var(--line)]">
        {Array.from({ length: rows }, (_, i) => (
          <MeetingRowSkeleton key={i} index={i} />
        ))}
      </ul>
    </LoadingRegion>
  );
}

/** The meetings page below its header: the title-and-filters card, then the list. */
export function MeetingsPageSkeleton() {
  return (
    <LoadingRegion labelKey="plat.skeletons.meetings">
      <div className="surface p-5">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="flex items-start gap-3">
            <Skeleton w={40} h={40} r={12} />
            <div className="pt-1">
              <Skeleton w={96} h={14} />
              <Skeleton w={200} h={10} className="mt-2.5" />
            </div>
          </div>
          <Skeleton w={124} h={40} r={12} />
        </div>
        {/* Search, then the AI and filter toggles — all 2.6rem tall. */}
        <div className="mt-4 flex flex-wrap items-center gap-2">
          <span className="min-w-[16rem] flex-1">
            <Skeleton h="2.6rem" r={8} />
          </span>
          <Skeleton w={64} h="2.6rem" r={12} />
          <Skeleton w={84} h="2.6rem" r={12} />
        </div>
      </div>
      <div className="surface mt-6 overflow-hidden">
        <ul className="divide-y divide-[var(--line)]">
          {Array.from({ length: 6 }, (_, i) => (
            <MeetingRowSkeleton key={i} index={i} />
          ))}
        </ul>
      </div>
    </LoadingRegion>
  );
}

/* --------------------------------------------------------------- dashboard */

/** DashboardBody: greeting, the ask box and its suggestions, recent meetings. */
export function DashboardSkeleton() {
  return (
    <LoadingRegion labelKey="plat.skeletons.dashboard" className="pb-16">
      <div className="mx-auto max-w-[42rem] px-5">
        <div className="pb-6 pt-8">
          <Skeleton h={28} w="46%" r={8} />
          <Skeleton h={12} w="28%" className="mt-3" />
        </div>

        <div className="surface overflow-hidden">
          <div className="flex items-center gap-2 px-4 py-3">
            <Skeleton w={32} h={32} circle />
            <span className="min-w-0 flex-1">
              <Skeleton h={14} w="52%" />
            </span>
            <Skeleton w={32} h={32} r={8} />
          </div>
          <div className="flex flex-wrap items-center gap-2 border-t border-[var(--line)] px-4 py-3">
            <Skeleton w={28} h={28} r={8} />
            {[118, 96, 134].map((w) => (
              <Skeleton key={w} w={w} h={28} circle />
            ))}
          </div>
        </div>

        <div className="surface mt-6 overflow-hidden">
          <div className="flex items-center gap-3 px-5 py-4">
            <Skeleton w={40} h={40} r={12} />
            <Skeleton h={14} w="32%" />
          </div>
          <div className="border-t border-[var(--line)]">
            <ul className="divide-y divide-[var(--line)]">
              {Array.from({ length: 4 }, (_, i) => (
                <MeetingRowSkeleton key={i} index={i} />
              ))}
            </ul>
          </div>
        </div>
      </div>
    </LoadingRegion>
  );
}

/* ---------------------------------------------------------- meeting detail */

/** The meeting workspace: meta strip, transcript, and the summary/tasks/chat panel. */
export function MeetingDetailSkeleton() {
  return (
    <LoadingRegion labelKey="plat.skeletons.meeting">
      <div className="surface mb-5 flex flex-wrap items-center gap-x-5 gap-y-2 px-5 py-4">
        <Skeleton w={72} h={22} circle />
        <Skeleton w={92} h={11} />
        <Skeleton w={54} h={11} />
        <Skeleton w={64} h={11} />
        <div className="ms-auto flex items-center gap-1.5">
          {[0, 1, 2, 3].map((i) => (
            <Skeleton key={i} w={32} h={32} r={8} />
          ))}
        </div>
      </div>

      <div className="flex flex-col gap-5 lg:flex-row">
        {/* Transcript — inline-start (right in RTL) */}
        <div className="surface flex min-w-0 flex-1 flex-col overflow-hidden">
          <div className="flex items-center gap-2 border-b border-[var(--line)] px-4 py-3">
            <Skeleton w={52} h={13} />
            <Skeleton w={224} h={32} r={8} className="ms-auto" />
          </div>
          <div className="space-y-5 p-4">
            {Array.from({ length: 6 }, (_, i) => (
              <div key={i} className="flex gap-3">
                <Skeleton w={28} h={28} circle />
                <div className="min-w-0 flex-1">
                  <Skeleton w={i % 2 ? 72 : 96} h={10} />
                  <SkeletonText
                    lines={i % 3 === 1 ? 1 : 2}
                    last={i % 2 ? "48%" : "70%"}
                    className="mt-2.5"
                  />
                </div>
              </div>
            ))}
          </div>
        </div>

        {/* Summary / tasks / chat — inline-end (left in RTL) */}
        <div className="lg:w-[24rem] lg:shrink-0">
          <div className="surface overflow-hidden">
            <div className="flex border-b border-[var(--line)]">
              {[0, 1, 2].map((i) => (
                <div key={i} className="flex flex-1 justify-center py-3.5">
                  <Skeleton w={52} h={12} />
                </div>
              ))}
            </div>
            <div className="space-y-5 p-5">
              <div>
                <Skeleton w="36%" h={13} />
                <SkeletonText lines={4} className="mt-3" />
              </div>
              <div>
                <Skeleton w="30%" h={13} />
                <div className="mt-3 space-y-2.5">
                  {["82%", "68%", "74%"].map((w) => (
                    <div key={w} className="flex items-center gap-2">
                      <Skeleton w={8} h={8} circle />
                      <Skeleton w={w} h={10} />
                    </div>
                  ))}
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </LoadingRegion>
  );
}

/* ---------------------------------------------------------------- settings */

/** A SectionCard: icon badge, title and subtitle, then setting rows. */
function SectionCardSkeleton({ rows }: { rows: number }) {
  return (
    <div className="surface overflow-hidden">
      <div className="flex items-start gap-3 px-6 pb-4 pt-5">
        <Skeleton w={40} h={40} r={12} />
        <div className="min-w-0 flex-1 pt-1">
          <Skeleton w="34%" h={14} />
          <Skeleton w="56%" h={10} className="mt-2.5" />
        </div>
      </div>
      {Array.from({ length: rows }, (_, i) => (
        // As SettingRow: a rule under every row but the last, none above the first.
        <div
          key={i}
          className={`flex items-center gap-6 px-6 py-4 ${
            i < rows - 1 ? "border-b border-[var(--line)]" : ""
          }`}
        >
          <div className="min-w-0 flex-1">
            <Skeleton w={["30%", "38%", "26%"][i % 3]} h={12} />
            <Skeleton w={["52%", "44%", "58%"][i % 3]} h={9} className="mt-2" />
          </div>
          <Skeleton w={44} h={24} circle />
        </div>
      ))}
    </div>
  );
}

/** A settings tab's cards. The caller keeps the page header and the tab strip. */
export function SettingsSkeleton() {
  return (
    <LoadingRegion labelKey="plat.skeletons.settings" className="space-y-5">
      <SectionCardSkeleton rows={3} />
      <SectionCardSkeleton rows={2} />
    </LoadingRegion>
  );
}

/** The tab strip, for the moment before useSearchParams resolves. */
export function SettingsTabsSkeleton() {
  return (
    <div aria-hidden className="border-b border-[var(--line)] bg-[var(--surface)]">
      <div className="mx-auto flex max-w-5xl gap-5 overflow-hidden px-6 py-[1.0625rem]">
        {[64, 84, 72, 80, 60, 70, 66].map((w, i) => (
          <Skeleton key={i} w={w} h={13} />
        ))}
      </div>
    </div>
  );
}

/* --------------------------------------------------------------- assistant */

/** One configuration section: header, then a grid of choice tiles or a textarea. */
function AssistantSectionSkeleton({ tiles }: { tiles: number }) {
  return (
    <div className="surface p-5">
      <div className="mb-4 flex items-start gap-3 border-b border-[var(--line)] pb-4">
        <Skeleton w={40} h={40} r={12} />
        <div className="min-w-0 flex-1 pt-1">
          <Skeleton w="42%" h={14} />
          <Skeleton w="62%" h={10} className="mt-2.5" />
        </div>
      </div>
      {tiles > 0 ? (
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          {Array.from({ length: tiles }, (_, i) => (
            <Skeleton key={i} h={88} r={16} />
          ))}
        </div>
      ) : (
        <Skeleton h={96} r={10} />
      )}
    </div>
  );
}

/** The assistant page: configuration sections, and the live preview beside them. */
export function AssistantSkeleton() {
  return (
    <LoadingRegion labelKey="plat.skeletons.assistant">
      <div className="flex flex-col-reverse gap-6 lg:flex-row">
        <div className="min-w-0 flex-1 space-y-5">
          <AssistantSectionSkeleton tiles={4} />
          <AssistantSectionSkeleton tiles={4} />
          <AssistantSectionSkeleton tiles={0} />
        </div>
        <div className="lg:w-[20rem] lg:shrink-0">
          <div className="surface overflow-hidden">
            <div className="flex items-center justify-between border-b border-[var(--line)] px-4 py-3">
              <Skeleton w={110} h={13} />
              <Skeleton w={48} h={10} />
            </div>
            <div className="space-y-3 p-4">
              <Skeleton h={56} w="86%" r={12} />
              <Skeleton h={44} w="72%" r={12} className="ms-auto" />
              <Skeleton h={64} w="90%" r={12} />
            </div>
          </div>
        </div>
      </div>
    </LoadingRegion>
  );
}

/* --------------------------------------------------------- record / upload */

/** The three feature tips that close both the record and the upload page. */
function FeatureTipsSkeleton() {
  return (
    <ul className="mt-8 grid gap-6 sm:grid-cols-3">
      {[0, 1, 2].map((i) => (
        <li key={i}>
          <div className="flex items-center gap-2">
            <Skeleton w={18} h={18} r={6} />
            <Skeleton w="55%" h={12} />
          </div>
          <SkeletonText lines={2} h={9} gap={7} className="mt-2" />
        </li>
      ))}
    </ul>
  );
}

/** Record: the dashed card on the cloud wash — badge, heading, controls — then tips. */
export function RecordPageSkeleton() {
  return (
    <LoadingRegion>
      <div className="bg-clouds-soft rounded-lg border border-dashed border-[var(--color-brand-200)] px-6 py-10">
        <div className="mx-auto flex max-w-sm flex-col items-center gap-4">
          <Skeleton w={56} h={56} r={16} />
          <div className="flex w-full flex-col items-center">
            <Skeleton w="45%" h={20} r={8} />
            <Skeleton w="80%" h={11} className="mt-3" />
          </div>
          {/* The source picker (h-12), the large start button, the hint. */}
          <Skeleton h={48} r={12} />
          <Skeleton h={48} r={12} />
          <Skeleton w="60%" h={9} />
        </div>
      </div>
      <FeatureTipsSkeleton />
    </LoadingRegion>
  );
}

/** Upload: the drop zone — badge, heading, hint, formats — then tips. */
export function UploadPageSkeleton() {
  return (
    <LoadingRegion>
      <div className="bg-clouds-soft rounded-lg border border-dashed border-[var(--color-brand-200)] px-6 py-12">
        <div className="flex flex-col items-center">
          <Skeleton w={56} h={56} r={16} />
          <Skeleton w="42%" h={20} r={8} className="mt-4" />
          <Skeleton w="34%" h={11} className="mt-2.5" />
          <Skeleton w="46%" h={9} className="mt-5" />
        </div>
      </div>
      <FeatureTipsSkeleton />
    </LoadingRegion>
  );
}

/* -------------------------------------------------------------- onboarding */

/** Step content inside OnboardingLayout: heading, one field, the primary button. */
export function OnboardingStepSkeleton() {
  return (
    <LoadingRegion className="space-y-5">
      <div className="flex flex-col items-center">
        <Skeleton w="72%" h={26} r={8} />
        <Skeleton w="40%" h={12} className="mt-3" />
      </div>
      <Skeleton h={44} r={10} />
      <Skeleton h={48} r={12} />
    </LoadingRegion>
  );
}
