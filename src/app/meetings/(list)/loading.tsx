import { MeetingsRouteLoading } from "@/components/skeletons/routes";

/**
 * Inside the (list) group on purpose. At meetings/loading.tsx it would also
 * wrap meetings/[id], and a click from the dashboard straight into a meeting —
 * which changes both segments at once — would flash the list skeleton before
 * the detail one. The group scopes it to the list alone; the URL is unchanged.
 */
export default function Loading() {
  return <MeetingsRouteLoading />;
}
