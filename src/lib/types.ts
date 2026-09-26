export type SessionSource = "bot" | "browser" | "upload";
export type Platform = "zoom" | "meet" | "teams" | "other";

/** All thirteen states of §7's machine (contract C14). */
export type SessionStatus =
  | "scheduled"
  | "joining"
  | "capturing"
  | "transcribing"
  | "summarising"
  | "ready"
  | "failed"
  // [meetings] C14: the rest of the machine, so no status renders as another.
  | "dispatching"
  | "waiting_room"
  | "captured"
  | "transcribed"
  | "cancelled"
  | "deleted";

/** [meetings] C14 — every status, in pipeline order. */
export const SESSION_STATUSES: readonly SessionStatus[] = [
  "scheduled",
  "dispatching",
  "joining",
  "waiting_room",
  "capturing",
  "captured",
  "transcribing",
  "transcribed",
  "summarising",
  "ready",
  "failed",
  "cancelled",
  "deleted",
];

export type TranscriptLang = "he" | "en";

export interface Participant {
  id: string;
  displayName: string;
  email?: string;
  speakerLabel: string;
  isOrganiser?: boolean;
  color: string;
}

export interface Utterance {
  id: string;
  seq: number;
  speakerLabel: string;
  startMs: number;
  endMs: number;
  text: string;
  confidence: number;
}

export interface SummaryBlock {
  text: string;
  citations: string[];
}

export interface Summary {
  /** The summaries row — what PATCH /summaries/:id addresses. */
  id?: string;
  overview: SummaryBlock;
  keyPoints: SummaryBlock[];
  decisions: SummaryBlock[];
  openQuestions: SummaryBlock[];
  version: number;
}

export interface ActionItem {
  id: string;
  text: string;
  ownerParticipantId: string | null;
  dueDate: string | null;
  status: "open" | "done" | "dismissed";
  sourceUtteranceId: string;
}

export interface MeetingSession {
  id: string;
  title: string;
  source: SessionSource;
  platform: Platform | null;
  language: TranscriptLang;
  status: SessionStatus;
  failureCode?: string;
  /** Still 'capturing', but the bot is gone and the recording is being stored. */
  savingRecording?: boolean;
  startedAt: string;
  durationSeconds: number;
  hasVideo: boolean;
  participants: Participant[];
  utterances: Utterance[];
  summary: Summary | null;
  actionItems: ActionItem[];
  /** FR-MTG-006. Optional so sample and detail data need not carry them. */
  folderId?: string | null;
  tags?: string[];
  favorite?: boolean;
  /** FR-MTG-005: timestamped comments on the meeting. */
  commentCount?: number;
  /**
   * The row menu's actions, decided by the server: delete for the owner or a
   * workspace admin (never a viewer), share for them too when the meeting is
   * in the workspace they are acting in.
   */
  canManage?: boolean;
  canShare?: boolean;
}

export interface CalendarEvent {
  id: string;
  title: string;
  startsAt: string;
  platform: Platform;
  joinIntent: boolean;
}

export type IntegrationKind = "google_calendar" | "zoom" | "microsoft" | "whatsapp";

export interface Integration {
  kind: IntegrationKind;
  connected: boolean;
  account?: string;
}

// [billing] "trial" ("התנסות") is the entry plan and the floor a lapsed
// subscription returns to (0043); "free" is a hidden legacy row kept only so
// old values still type-check.
export type PlanCode = "free" | "trial" | "basic" | "pro" | "business";

export interface AssistantProfile {
  meetingType: string;
  businessContext: string;
  contextIsDraft: boolean;
  objective: string;
  objectiveIsDraft: boolean;
  style: string;
  maxSuggestionsPer5Min: number;
}

export interface AppUser {
  /** The account's own id, for "is this me?" — a participant carries the same. */
  id: string;
  displayName: string;
  email: string;
  avatarUrl: string | null;
  role: string | null;
  companyName: string;
  companyDoes: string;
  recurringTopics: string;
  plan: PlanCode;
}
