import "server-only";
import { bot } from "./adapters/bot";
import type { Db } from "./db";
import { normaliseForStorage } from "./hebrew";
import { readLiveFeed, readLiveSegments } from "./live-transcripts";
import type { SessionRow } from "./sessions";
import { liveInsights, type LiveInsightSegment } from "../live-insights";

const holder = globalThis as {
  __wissLive?: Map<string, { at: number; segments: LiveInsightSegment[] }>;
  __wissBotLive?: Map<string, { at: number; segments: LiveInsightSegment[] }>;
};
const browserLive = (holder.__wissLive ??= new Map());
const botLive = (holder.__wissBotLive ??= new Map());
const HISTORY_KEEP = 100_000;

function prune(store: Map<string, { at: number }>) {
  if (store.size < 200) return;
  const cutoff = Date.now() - 3 * 3600_000;
  for (const [key, value] of store) if (value.at < cutoff) store.delete(key);
}

export function rememberBrowserSegments(sessionId: string, segments: LiveInsightSegment[]) {
  const entry = browserLive.get(sessionId) ?? { at: Date.now(), segments: [] };
  entry.segments = [...entry.segments, ...segments].sort((a, b) => a.start_ms - b.start_ms).slice(-HISTORY_KEEP);
  entry.at = Date.now();
  browserLive.set(sessionId, entry);
  prune(browserLive);
}

async function botSegments(session: SessionRow): Promise<LiveInsightSegment[]> {
  if (!bot(session.external_bot_id).supportsLiveTranscript) return [];
  const cached = botLive.get(session.id);
  if (cached && Date.now() - cached.at < 3000) return cached.segments;
  try {
    const transcript = await bot(session.external_bot_id).transcript(session.external_bot_id!);
    const segments = transcript.segments.slice(-HISTORY_KEEP).map(s => ({
      start_ms: s.start_ms, end_ms: s.end_ms, text: normaliseForStorage(s.text), speaker: s.speaker,
    }));
    botLive.set(session.id, { at: Date.now(), segments });
    prune(botLive);
    return segments;
  } catch (err) {
    console.warn(`[live] ${session.id}:`, (err as Error).message);
    return cached?.segments ?? [];
  }
}

/** Full authorized source for meeting Q&A; never accept a transcript from a chat request. */
export async function readLiveContext(db: Db | null, session: SessionRow): Promise<LiveInsightSegment[]> {
  if (session.source === "bot" && session.live_transcript_enabled) {
    if (!db) throw new Error("A stored live preview requires a database reader.");
    return readLiveSegments(db, session, 100_000);
  }
  let segments: LiveInsightSegment[] = [];
  if (session.source === "bot") {
    segments = session.external_bot_id && ["joining", "waiting_room", "capturing"].includes(session.status)
      ? await botSegments(session) : botLive.get(session.id)?.segments ?? [];
  } else if (session.source === "browser") {
    segments = browserLive.get(session.id)?.segments ?? [];
  }
  return segments;
}

/** Caller must authorize this session and transcript visibility before reading. */
export async function readLivePreview(db: Db | null, session: SessionRow, includeInsights: boolean, after = 0) {
  if (session.source === "bot" && session.live_transcript_enabled) {
    if (!db) throw new Error("A stored live preview requires a database reader.");
    const feed = await readLiveFeed(db, session, includeInsights);
    return { status: session.status, source: session.source, live_available: true, replace: true, ...feed };
  }
  const segments = await readLiveContext(db, session);
  return {
    status: session.status, source: session.source,
    live_available: session.source !== "bot" || bot(session.external_bot_id).supportsLiveTranscript,
    segments: segments.filter(s => s.end_ms > after).slice(-400),
    ...(includeInsights ? { insights: liveInsights(segments, session) } : {}),
  };
}
