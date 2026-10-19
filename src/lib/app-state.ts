import { demoCalendarEvents, demoSessions } from "./mock";
import type {
  AppUser,
  AssistantProfile,
  CalendarEvent,
  Integration,
  IntegrationKind,
  MeetingSession,
  TranscriptLang,
} from "./types";

export type Theme = "light" | "dark" | "system";
export type RecipientMode = "owner_only" | "owner_and_organiser" | "all_participants";
export type JoinMode = "all" | "none";

export interface MeetingSettings {
  autoTranscribe: boolean;
  autoSummarise: boolean;
  speakerId: boolean;
  language: TranscriptLang;
  joinMode: JoinMode;
  recipients: RecipientMode;
}

export interface DeliveryPrefs {
  email: boolean;
  whatsapp: boolean;
  phone: string;
}

export interface NotificationPrefs {
  email: Record<string, boolean>;
  inApp: Record<string, boolean>;
}

export interface AppNotification {
  id: string;
  title: string;
  body: string;
  at: string;
  read: boolean;
  kind: "ready" | "joined" | "failed" | "billing" | "shared";
}

export interface AppState {
  hydrated: boolean;
  theme: Theme;
  user: AppUser;
  onboardingDone: boolean;
  tourDone: boolean;
  integrations: Record<IntegrationKind, Integration>;
  meetingSettings: MeetingSettings;
  delivery: DeliveryPrefs;
  notifications: NotificationPrefs;
  notificationFeed: AppNotification[];
  assistant: AssistantProfile;
  kbFiles: { id: string; name: string; size: number }[];
  sessions: MeetingSession[];
  calendarEvents: CalendarEvent[];
  quotaUsed: number;
  quotaTotal: number;
  navWidth: number;
  railWidth: number;
}

export const NAV_WIDTH_DEFAULT = 230;
export const NAV_WIDTH_MIN = 196;
export const NAV_WIDTH_MAX = 360;
export const RAIL_WIDTH_DEFAULT = 248;
export const RAIL_WIDTH_MIN = 208;
export const RAIL_WIDTH_MAX = 400;

export const defaultState: AppState = {
  hydrated: false,
  theme: "system",
  user: {
    // Empty, never a sample person. This is what renders before /me resolves and
    // whenever it fails, so any name here is shown to a real user as their own.
    id: "",
    displayName: "",
    email: "",
    avatarUrl: null,
    role: null,
    companyName: "",
    companyDoes: "",
    recurringTopics: "",
    plan: "trial",
  },
  onboardingDone: false,
  tourDone: false,
  integrations: {
    google_calendar: { kind: "google_calendar", connected: false },
    zoom: { kind: "zoom", connected: false },
    microsoft: { kind: "microsoft", connected: false },
    whatsapp: { kind: "whatsapp", connected: false },
  },
  meetingSettings: {
    autoTranscribe: true,
    autoSummarise: true,
    speakerId: true,
    language: "he",
    joinMode: "all",
    recipients: "owner_only",
  },
  delivery: { email: true, whatsapp: false, phone: "" },
  notifications: {
    email: { transcript_ready: true, summary_ready: false, meeting_reminder: false },
    inApp: {
      summary_ready: true,
      bot_joined: true,
      bot_failed: true,
      shared_with_you: true,
      new_tasks: true,
      billing: true,
    },
  },
  notificationFeed: [],
  assistant: {
    meetingType: "general",
    businessContext: "",
    contextIsDraft: false,
    objective: "",
    objectiveIsDraft: false,
    style: "professional",
    maxSuggestionsPer5Min: 3,
  },
  kbFiles: [],
  sessions: [],
  calendarEvents: [],
  quotaUsed: 0,
  quotaTotal: 5,
  navWidth: NAV_WIDTH_DEFAULT,
  railWidth: RAIL_WIDTH_DEFAULT,
};

export function demoState(): Partial<AppState> {
  return {
    sessions: demoSessions,
    calendarEvents: demoCalendarEvents,
    quotaUsed: 2,
    notificationFeed: [
      {
        id: "n1",
        kind: "ready",
        title: "הסיכום מוכן",
        body: "סיכום פגישה · סקירת ממשק CRM מוכן לצפייה",
        at: "2026-09-01T10:24:00+03:00",
        read: false,
      },
      {
        id: "n2",
        kind: "joined",
        title: "הבוט הצטרף לפגישה",
        body: "שיחת מכירה · לקוח חדש",
        at: "2026-08-31T14:01:00+03:00",
        read: false,
      },
      {
        id: "n3",
        kind: "failed",
        title: "ההקלטה נכשלה",
        body: "הקלטה מהדפדפן · הקובץ שהתקבל ריק",
        at: "2026-08-30T11:16:00+03:00",
        read: true,
      },
    ],
  };
}
