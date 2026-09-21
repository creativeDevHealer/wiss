import "server-only";
import { withUser } from "./db";
import { llm } from "./adapters/llm";
import { env } from "./env";
import { CALENDAR_TZ, dayDate, dayKey, isJoinable, platformName, timeOfDay, zonedToUtc } from "@/lib/calendar";
import { formatDayHeading } from "@/lib/format";
import { translate } from "@/lib/i18n/translate";
import type { AnswerResult } from "./retrieval";

/**
 * Questions about the calendar, asked in the box that answers from meetings.
 *
 * "Is there a meeting today?" and "when is my next call?" are the most natural
 * things to type on the dashboard, and the retrieval behind it — a search over
 * what was said in meetings that already happened — can only say it found
 * nothing. The calendar is already synced, so these are answered from it:
 * one small classifier call decides whether a question is about the schedule
 * and which days it covers, and the answer is then composed from the rows
 * themselves, never by a model — a listed meeting is always a real one.
 */

export const SCHEDULE_CLASSIFY_VERSION = "ask/schedule_classify.v1";
export const SCHEDULE_ANSWER_VERSION = "ask/schedule.v1";

/** How far "the next meeting" looks, when the question names no day. */
const NEXT_MEETING_DAYS = 14;

export const ASK_SCOPE_SCHEMA = {
  name: "ask_scope",
  schema: {
    type: "object",
    required: ["kind", "from", "to"],
    additionalProperties: false,
    properties: {
      kind: { type: "string", enum: ["schedule", "content"] },
      from: { type: ["string", "null"], pattern: "^\\d{4}-\\d{2}-\\d{2}$" },
      to: { type: ["string", "null"], pattern: "^\\d{4}-\\d{2}-\\d{2}$" },
    },
  },
} as const;

const DAY_KEY = /^\d{4}-\d{2}-\d{2}$/;

function weekdayName(day: string): string {
  return new Intl.DateTimeFormat("en-US", { weekday: "long", timeZone: "UTC" }).format(dayDate(day));
}

function shiftDay(day: string, days: number): string {
  const d = dayDate(day);
  d.setUTCDate(d.getUTCDate() + days);
  return dayKey(d, "UTC");
}

/**
 * The days a schedule question covers, or null when it is about what was
 * said in meetings. Today is the Jerusalem day (the calendar's own zone).
 */
export async function scheduleScope(
  question: string,
  language: "he" | "en",
  now: Date = new Date(),
): Promise<{ from: string; to: string } | null> {
  const today = dayKey(now, CALENDAR_TZ);
  const text = [
    `Today is ${weekdayName(today)}, ${today} (Asia/Jerusalem). The user asked, in ${language === "he" ? "Hebrew" : "English"}:`,
    `"${question.replace(/\s+/g, " ").trim().slice(0, 500)}"`,
    "",
    "Is this a question about the user's calendar — which meetings are scheduled",
    "or coming up, whether there is a meeting on some day, when the next one is —",
    "or about what was said in meetings that already happened?",
    "",
    'For the calendar, answer kind "schedule" with the days it covers as from and',
    `to (YYYY-MM-DD, inclusive). "Today" is ${today}. A week runs Sunday to Saturday.`,
    `"The next meeting", with no day named, is ${today} to ${shiftDay(today, NEXT_MEETING_DAYS)}.`,
    'Otherwise answer kind "content" with from and to null.',
  ].join("\n");

  let scope: { kind: string; from: string | null; to: string | null };
  try {
    const result = await llm().structured<typeof scope>([{ role: "user", content: text }], ASK_SCOPE_SCHEMA, {
      model: env.llmTriggerModel,
      temperature: 0,
    });
    scope = result.value;
  } catch {
    // The classifier is a convenience: without it the question goes to the
    // meetings, which is where it always went.
    return null;
  }
  if (scope.kind !== "schedule") return null;
  const from = scope.from && DAY_KEY.test(scope.from) ? scope.from : today;
  const to = scope.to && DAY_KEY.test(scope.to) ? scope.to : from;
  return from <= to ? { from, to } : { from: to, to: from };
}

export interface ScheduleEvent {
  title: string | null;
  starts_at: Date;
  ends_at: Date | null;
  is_all_day: boolean;
  platform: string | null;
  join_intent: boolean;
  join_cancelled_at: Date | null;
  dispatched_session_id: string | null;
}

/**
 * The answer's text, from the rows alone. Pure, so the wording is tested in
 * both languages without a database.
 */
export function composeSchedule(input: {
  events: ScheduleEvent[];
  anyEvents: boolean;
  language: "he" | "en";
  from: string;
  to: string;
  today: string;
}): string {
  const { events, language, from, to, today } = input;
  const t = (key: string, vars?: Record<string, string | number>) => translate(language, key as never, vars);
  const dayName = (day: string) => formatDayHeading(dayDate(day), language, "UTC");

  const when =
    from === to
      ? from === today
        ? t("mtg.ask.schedule.whenToday")
        : from === shiftDay(today, 1)
          ? t("mtg.ask.schedule.whenTomorrow")
          : t("mtg.ask.schedule.whenOn", { date: dayName(from) })
      : t("mtg.ask.schedule.whenBetween", { from: dayName(from), to: dayName(to) });

  if (!input.anyEvents) return t("mtg.ask.schedule.noCalendar");
  if (!events.length) return t("mtg.ask.schedule.none", { when });

  const lines = events.map((e) => {
    const time = e.is_all_day
      ? t("mtg.ask.schedule.allDay")
      : `${timeOfDay(e.starts_at, CALENDAR_TZ)}${e.ends_at ? `–${timeOfDay(e.ends_at, CALENDAR_TZ)}` : ""}`;
    const datePrefix = from === to ? "" : `${dayName(dayKey(e.starts_at, CALENDAR_TZ))}, `;
    const title = (e.title ?? "").trim() || t("mtg.ask.schedule.untitled");
    // What the bot will do, in the terms the calendar screen uses.
    const platform = platformName(e.platform) ?? "";
    const bot = !isJoinable(e.platform)
      ? t("mtg.ask.schedule.noLink")
      : e.dispatched_session_id || (e.join_intent && !e.join_cancelled_at)
        ? t("mtg.ask.schedule.botJoins", { platform })
        : t("mtg.ask.schedule.botOff", { platform });
    return `• ${datePrefix}${time} · ${title} — ${bot}`;
  });
  const heading =
    events.length === 1 ? t("mtg.ask.schedule.one", { when }) : t("mtg.ask.schedule.some", { count: events.length, when });
  return [heading, ...lines].join("\n");
}

export async function answerSchedule(input: {
  userId: string;
  workspaceId: string;
  language: "he" | "en";
  from: string;
  to: string;
  now?: Date;
}): Promise<AnswerResult> {
  const { from, to } = input;
  const startAt = zonedToUtc(from, "00:00", CALENDAR_TZ);
  const endAt = zonedToUtc(shiftDay(to, 1), "00:00", CALENDAR_TZ);

  const { events, anyEvents } = await withUser(input.userId, async (db) => {
    const rows = await db.query<ScheduleEvent>(
      `select title, starts_at, ends_at, is_all_day, platform, join_intent, join_cancelled_at, dispatched_session_id
         from app.calendar_events
        where user_id = $1 and workspace_id = $2 and starts_at >= $3::timestamptz and starts_at < $4::timestamptz
        order by starts_at`,
      [input.userId, input.workspaceId, startAt, endAt],
    );
    const any =
      rows.rows.length > 0 ||
      (await db.maybe<{ one: number }>("select 1 as one from app.calendar_events where user_id = $1 limit 1", [input.userId])) !== null;
    return { events: rows.rows, anyEvents: any };
  });

  return {
    answer: composeSchedule({
      events,
      anyEvents,
      language: input.language,
      from,
      to,
      today: dayKey(input.now ?? new Date(), CALENDAR_TZ),
    }),
    citations: [],
    sources: [],
    found: true,
    searched: { sessions: 0, from, to },
    model: null,
    promptVersion: SCHEDULE_ANSWER_VERSION,
  };
}
