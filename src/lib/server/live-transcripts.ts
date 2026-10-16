import "server-only";
import type { Db } from "./db";
import { decodeBotId, type ProviderTranscript } from "./adapters/bot";
import type { MeetstreamLivePhrase } from "./adapters/meetstream-live";
import { normaliseForStorage } from "./hebrew";
import type { SessionRow } from "./sessions";
import { liveInsights } from "../live-insights";

export interface StoredLiveSegment {
  id: string;
  start_ms: number;
  end_ms: number;
  text: string;
  speaker: string | null;
}

export async function storeLivePhrase(db: Db, sessionId: string, phrase: MeetstreamLivePhrase): Promise<boolean> {
  return (await storeLivePhrases(db, sessionId, [phrase])) === 1;
}

export async function storeLivePhrases(db: Db, sessionId: string, phrases: MeetstreamLivePhrase[]): Promise<number> {
  if (!phrases.length) return 0;
  const session = await db.maybe<SessionRow>(
    "select * from app.sessions where id = $1 and deleted_at is null for share", [sessionId],
  );
  const handle = session?.external_bot_id ? decodeBotId(session.external_bot_id) : null;
  // Providers that push committed phrases: MeetStream's streaming webhook, Attendee's transcript.update.
  if (!session || !session.live_transcript_enabled || !handle || !["meetstream", "attendee"].includes(handle.provider) ||
      phrases.some(phrase => handle.meetingId !== phrase.botId) ||
      !["joining", "waiting_room", "capturing"].includes(session.status)) return 0;
  const origin = new Date(session.started_at ?? session.created_at).getTime();
  let stored = 0;
  for (const phrase of phrases) {
    const start = phrase.startMs ?? Math.max(0, (phrase.atMs ?? origin) - origin);
    const end = phrase.endMs ?? start + Math.max(1, phrase.durationMs ?? 1);
    if (start < 0 || end <= start || end > 86400000) continue;
    await db.query(
      `insert into app.live_transcript_segments
         (session_id, workspace_id, bot_id, event_key, start_ms, end_ms, speaker, text)
       values ($1,$2,$3,$4,$5,$6,$7,$8)
       on conflict (session_id, bot_id, event_key) do update
         set text = excluded.text, speaker = excluded.speaker,
             start_ms = excluded.start_ms, end_ms = excluded.end_ms, updated_at = now()
         where (live_transcript_segments.text, live_transcript_segments.speaker,
                live_transcript_segments.start_ms, live_transcript_segments.end_ms)
           is distinct from (excluded.text, excluded.speaker, excluded.start_ms, excluded.end_ms)`,
      [session.id, session.workspace_id, phrase.botId, phrase.key, start, end, phrase.speaker, normaliseForStorage(phrase.text)],
    );
    stored++;
  }
  return stored;
}

export async function readLiveSegments(db: Db, session: SessionRow, limit: number | null = 400): Promise<StoredLiveSegment[]> {
  const botId = session.external_bot_id ? decodeBotId(session.external_bot_id)?.meetingId : null;
  if (!botId) return [];
  const result = await db.query<StoredLiveSegment>(
    `select event_key as id, start_ms, end_ms, text, speaker from app.live_transcript_segments
      where session_id = $1 and workspace_id = $2 and bot_id = $3
      order by start_ms desc, end_ms desc, event_key desc limit $4`,
    [session.id, session.workspace_id, botId, limit],
  );
  return result.rows.reverse();
}

/** Full-meeting totals must not shrink as the bounded caption preview rolls forward. */
export async function readLiveFeed(db: Db, session: SessionRow, includeInsights: boolean) {
  const segments = await readLiveSegments(db, session, includeInsights ? null : 400);
  return {
    segments: segments.slice(-400),
    ...(includeInsights ? { insights: liveInsights(segments, session) } : {}),
  };
}

/** The full committed feed also supplies speaker attribution for batch transcription. */
export async function readLiveSnapshot(db: Db, session: SessionRow): Promise<ProviderTranscript> {
  const rows = await readLiveSegments(db, session, 100000);
  return {
    segments: rows.map(row => ({ ...row, confidence: null, language: session.language })),
    startedAt: session.started_at ? new Date(session.started_at).toISOString() : null,
    endedAt: session.ended_at ? new Date(session.ended_at).toISOString() : null,
  };
}
