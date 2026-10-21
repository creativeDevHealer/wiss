import { BrandMark } from "@/lib/brand";
import { MeetMark, TeamsMark, ZoomMark } from "@/components/icons/brands";

/** Platform identity is independent of whether Wiss joined or recorded. */
export function MeetingIcon({ platform }: { platform?: string | null }) {
  const brand =
    platform === "meet" ? { Mark: MeetMark, label: "Google Meet" } :
    platform === "zoom" ? { Mark: ZoomMark, label: "Zoom" } :
    platform === "teams" ? { Mark: TeamsMark, label: "Microsoft Teams" } : null;

  if (brand) {
    return (
      <span role="img" aria-label={brand.label} title={brand.label}>
        <brand.Mark size={20} />
      </span>
    );
  }
  return <BrandMark size={24} />;
}
