import { ApiError, api } from "@/lib/store";
import type { TKey } from "@/lib/i18n/translate";

/** One transcript line an answer rests on. The shape POST /ask returns (§11.3). */
export interface AskCitation {
  session_id: string;
  utterance_id: string;
  start_ms: number;
  quote: string;
  /** FR-ASK-002: the meeting it came from, named by the server. */
  session_title?: string | null;
  session_date?: string | null;
}

/** C17: a knowledge-base document a meeting-chat answer drew on. */
export interface AskSource {
  label: string;
  document_id: string;
  filename: string;
}

export interface AskResult {
  answer: string;
  citations: AskCitation[];
  sources?: AskSource[];
  /** False is a distinct outcome from an empty answer: nothing relevant was found. */
  found: boolean;
  searched: { sessions: number; from: string | null; to: string | null };
}

export interface AskFilters {
  /** ISO instants; the server compares them with when each meeting happened. */
  from?: string;
  to?: string;
  /** A participant's name or email. */
  participant?: string;
}

/**
 * Cross-meeting question. FR-ASK-001.
 *
 * The filters narrow the set of meetings retrieval may touch *before* the model
 * sees anything (FR-ASK-005), so a date range is a scope, not a hint.
 */
export function askMeetings(question: string, filters: AskFilters = {}): Promise<AskResult> {
  return api<AskResult>("/ask", {
    method: "POST",
    json: {
      question,
      ...(filters.from ? { from: filters.from } : {}),
      ...(filters.to ? { to: filters.to } : {}),
      ...(filters.participant ? { participant: filters.participant } : {}),
    },
  });
}

/**
 * A failed question, in words (C22: as a dictionary key, rendered with t()).
 * The archive and the dashboard word the plan gate slightly differently.
 */
export function askErrorKey(err: unknown, surface: "archive" | "dashboard"): TKey {
  if (err instanceof ApiError && err.code === "rate_limited") return "mtg.ask.errRateLimited";
  // A deployment without an LLM key must say so, not "try again in a moment"
  // — retrying cannot help. Same copy the meeting chat shows.
  if (err instanceof ApiError && err.code === "not_configured") return "mtg.chat.errNotConfigured";
  if (err instanceof ApiError && err.code === "plan_required") {
    return surface === "archive" ? "mtg.ask.errPlanArchive" : "mtg.ask.errPlanDashboard";
  }
  return "mtg.ask.errGeneric";
}
