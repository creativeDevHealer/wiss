import { DashboardSkeleton } from "@/components/skeletons";

/** Rendered inside the persistent shell (layout.tsx) while the route loads. */
export default function Loading() {
  return <DashboardSkeleton />;
}
