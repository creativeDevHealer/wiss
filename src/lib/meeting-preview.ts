import type { LiveInsights, LiveInsightSegment } from "./live-insights";
import type { LiveNotesSnapshot } from "./live-notes";

export interface MeetingPreview {
  status: string;
  active: boolean;
  view: "summary" | "transcript" | "full";
  notes: LiveNotesSnapshot | null;
  replace: true;
  segments: LiveInsightSegment[];
  insights: LiveInsights | null;
  live_available: boolean;
}
