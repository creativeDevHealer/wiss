import type { CalendarEvent, MeetingSession, Participant } from "./types";

const speakerColors = ["#2563eb", "#0d9488", "#b45309", "#7c3aed", "#be123c"];

function p(id: string, name: string, label: string, i: number, organiser = false): Participant {
  return {
    id,
    displayName: name,
    speakerLabel: label,
    isOrganiser: organiser,
    color: speakerColors[i % speakerColors.length],
  };
}

/**
 * Fixture sessions. The dashboard and the meeting list render the empty state
 * by default (matching the reference capture of a fresh account); flip
 * `seedSessions` in the store to exercise the populated states.
 */
export const demoParticipants: Participant[] = [
  p("pt1", "תמר גולן", "S1", 0, true),
  p("pt2", "ליאור כהן", "S2", 1),
  p("pt3", "Daniel Ross", "S3", 2),
];

export const demoSessions: MeetingSession[] = [
  {
    id: "s_01",
    title: "סיכום פגישה · סקירת ממשק CRM",
    source: "bot",
    platform: "meet",
    language: "he",
    status: "ready",
    startedAt: "2026-09-01T09:30:00+03:00",
    durationSeconds: 3142,
    hasVideo: true,
    participants: demoParticipants,
    utterances: [
      {
        id: "u1",
        seq: 1,
        speakerLabel: "S1",
        startMs: 0,
        endMs: 7400,
        confidence: 0.94,
        text: "בוקר טוב לכולם. היום נעבור על הסקירה של ממשק ה־CRM החדש ועל מה שנשאר לסגור לפני ההשקה.",
      },
      {
        id: "u2",
        seq: 2,
        speakerLabel: "S2",
        startMs: 7400,
        endMs: 18200,
        confidence: 0.91,
        text: "מבחינת ה־onboarding, השלמנו את המסכים הראשונים. מה שחסר זה החיבור ל־Salesforce ובדיקות QA.",
      },
      {
        id: "u3",
        seq: 3,
        speakerLabel: "S3",
        startMs: 18200,
        endMs: 29500,
        confidence: 0.88,
        text: "I can take the Salesforce integration. Give me until Thursday and I will have a working sandbox.",
      },
      {
        id: "u4",
        seq: 4,
        speakerLabel: "S1",
        startMs: 29500,
        endMs: 41000,
        confidence: 0.93,
        text: "מעולה. אז נסכם שדניאל לוקח את האינטגרציה, וליאור מסיים את מסכי ה־onboarding עד סוף השבוע.",
      },
      {
        id: "u5",
        seq: 5,
        speakerLabel: "S2",
        startMs: 41000,
        endMs: 52800,
        confidence: 0.9,
        text: "שאלה פתוחה שנשארה: האם אנחנו משיקים גם למשתמשי Basic או רק ל־Pro? צריך החלטה מהנהלה.",
      },
    ],
    summary: {
      version: 1,
      overview: {
        text: "פגישת סקירה של ממשק ה־CRM לקראת ההשקה. הצוות עבר על מצב מסכי ה־onboarding, חילק אחריות על האינטגרציה ל־Salesforce, והשאיר פתוחה את שאלת היקף ההשקה לפי חבילות.",
        citations: ["u1", "u2", "u4"],
      },
      keyPoints: [
        { text: "מסכי ה־onboarding הראשונים הושלמו; נותרו QA ואינטגרציה.", citations: ["u2"] },
        { text: "סביבת sandbox ל־Salesforce צפויה להיות מוכנה עד יום חמישי.", citations: ["u3"] },
      ],
      decisions: [
        { text: "דניאל אחראי על האינטגרציה ל־Salesforce.", citations: ["u3", "u4"] },
        { text: "ליאור מסיים את מסכי ה־onboarding עד סוף השבוע.", citations: ["u4"] },
      ],
      openQuestions: [
        { text: "האם ההשקה כוללת את משתמשי Basic או רק Pro?", citations: ["u5"] },
      ],
    },
    actionItems: [
      {
        id: "a1",
        text: "להקים סביבת sandbox לאינטגרציה עם Salesforce",
        ownerParticipantId: "pt3",
        dueDate: "2026-09-04",
        status: "open",
        sourceUtteranceId: "u3",
      },
      {
        id: "a2",
        text: "לסיים את מסכי ה־onboarding",
        ownerParticipantId: "pt2",
        dueDate: "2026-09-05",
        status: "open",
        sourceUtteranceId: "u4",
      },
      {
        id: "a3",
        text: "להביא החלטת הנהלה על היקף ההשקה לפי חבילות",
        ownerParticipantId: null,
        dueDate: null,
        status: "open",
        sourceUtteranceId: "u5",
      },
    ],
  },
  {
    id: "s_02",
    title: "שיחת מכירה · לקוח חדש",
    source: "bot",
    platform: "zoom",
    language: "he",
    status: "transcribing",
    startedAt: "2026-08-31T14:00:00+03:00",
    durationSeconds: 1820,
    hasVideo: false,
    participants: demoParticipants.slice(0, 2),
    utterances: [],
    summary: null,
    actionItems: [],
  },
  {
    id: "s_03",
    title: "הקלטה מהדפדפן",
    source: "browser",
    platform: null,
    language: "he",
    status: "failed",
    failureCode: "media_empty",
    startedAt: "2026-08-30T11:15:00+03:00",
    durationSeconds: 0,
    hasVideo: false,
    participants: [],
    utterances: [],
    summary: null,
    actionItems: [],
  },
];

export const demoCalendarEvents: CalendarEvent[] = [
  {
    id: "ce1",
    title: "סנכרון שבועי · מוצר",
    startsAt: "2026-09-03T10:00:00+03:00",
    platform: "meet",
    joinIntent: true,
  },
  {
    id: "ce2",
    title: "Demo · Northwind",
    startsAt: "2026-09-04T16:30:00+03:00",
    platform: "zoom",
    joinIntent: true,
  },
];
