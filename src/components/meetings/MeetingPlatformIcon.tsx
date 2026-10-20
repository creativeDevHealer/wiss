import { CloudUpload, Mic, Video } from "@/components/icons";
import { MeetMark, TeamsMark, ZoomMark } from "@/components/icons/brands";
import type { SessionSource } from "@/lib/types";

/** Use the recorded platform, never the calendar provider or meeting title. */
export function MeetingPlatformIcon({
  platform,
  source = "bot",
}: {
  platform?: string | null;
  source?: SessionSource;
}) {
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

  const Icon = source === "browser" ? Mic : source === "upload" ? CloudUpload : Video;
  return <Icon size={18} aria-hidden />;
}
