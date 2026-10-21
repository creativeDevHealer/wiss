import "server-only";
import { withService, withWorkspace } from "../db";
import { enqueue, idempotencyKey, QUEUES, type JobRow } from "../jobs";
import { failSession, transition, type SessionRow } from "../sessions";
import { consume as consumeQuota } from "../quota";
import { BUCKETS, getObject, getVerified } from "../storage";
import {
  asr,
  asrFallback,
  AsrError,
  assignSpeakersByOverlap,
  assignSpeakersByText,
  assignSingleParticipant,
  excludeSilentSegments,
  mergeProviderTranscript,
  mergeTimedProviderTranscript,
  groupIntoUtterances,
  isFallbackWorthy,
  type AsrOptions,
  type AsrResult,
  type AsrSegment,
} from "../adapters/asr";
import { bot, botDisplayNameFor, type ProviderParticipant, type ProviderSegment } from "../adapters/bot";
import { looksLikeBot } from "../adapters/attendee";
import { detectSilences, isNearDigitalSilence, MediaError, toCanonical } from "../media";
import { env } from "../env";
import { normaliseForStorage } from "../hebrew";
import { calendarAttendees, mergeRoster, writeParticipants } from "../participants";
import { vocabularyForSession } from "../vocabulary";
import { notify } from "../notify";
import { SUMMARY_PROMPT_VERSION } from "../prompts";
import type { FailureCode } from "../problem";
import type { Handler, HandlerMap } from "./types";

/**
 * Transcription: batch ASR, speaker attribution, participants. §9
 *
 *   media   ← media-canonical (mono 16 kHz FLAC, written at ingest)
 *   vocab   ← custom vocabulary (plans with custom_vocab)
 *             ∪ participant names ∪ workspace name and product nouns   §9.2
 *   result  ← recogniser.transcribe(media, language, diarize ← speaker_id, vocab)
 *             — or §24's secondary recogniser when the primary is out
 *   speakers← the bot provider's attribution, by time overlap         §9.3
 *   insert utterances (paragraphs; seq in time order), participants (C15)
 *   status → transcribed; enqueue summarise + embed
 *   consume quota — once, now that a usable transcript exists, at the
 *   probed duration (FR-BIL-007)
 *
 * A bot meeting whose provider never produced a recording skips the recogniser:
 * the provider's own segments, with their speaker names, are the transcript of
 * record, and transcript_provenance says so.
 */

export interface ProviderSnapshot {
  provider?: string;
  segments?: ProviderSegment[];
  participants?: ProviderParticipant[];
  timing?: "recording";
  final?: boolean;
}

/** A completed, audio-timed bot transcript keeps its original speaker turns. */
export function hasRecordedSpeakerTurns(snapshot: ProviderSnapshot | null): boolean {
  return snapshot?.provider === "skribby" && snapshot.timing === "recording" && snapshot.final === true &&
    !!snapshot.segments?.length && snapshot.segments.every(s =>
      Number.isFinite(s.start_ms) && Number.isFinite(s.end_ms) && s.start_ms >= 0 && s.end_ms > s.start_ms,
    );
}

/**
 * A bot meeting that came out silent because nobody else was in it: its
 * provider lists everyone who came in, listed no one (notetakers aside), and
 * no one was heard live either. Said as that, not as "no speech".
 */
export function nobodyJoined(session: SessionRow, snapshot: ProviderSnapshot | null): boolean {
  if (session.source !== "bot" || !snapshot || !session.external_bot_id) return false;
  if (!bot(session.external_bot_id).reportsWhoJoined) return false;
  if (session.humans_seen_at && new Date(session.humans_seen_at) >= new Date(session.started_at ?? session.created_at)) return false;
  return (snapshot.participants ?? []).every((p) => looksLikeBot(p.name)) && (snapshot.segments ?? []).length === 0;
}

/** "No speech", or why: nobody came. */
function emptyOutcome(session: SessionRow, snapshot: ProviderSnapshot | null, detail: string): { code: FailureCode; detail: string } {
  return nobodyJoined(session, snapshot)
    ? { code: "no_one_joined", detail: "nobody else was in the meeting while the bot was there" }
    : { code: "media_empty", detail };
}

type TranscribeSession = SessionRow & {
  features: Record<string, boolean> | null;
  speaker_id: boolean | null;
  auto_summarise: boolean | null;
  owner_display_name: string | null;
};

type Recognised = { result: AsrResult; fallbackFrom: string | null } | { failure: FailureCode; detail: string };

/** Primary recogniser; the secondary when the primary is out (§24). Retryable errors throw. */
async function recognise(audio: Buffer, options: AsrOptions, job: JobRow): Promise<Recognised> {
  const primary = asr();
  try {
    return { result: await primary.transcribe(audio, options), fallbackFrom: null };
  } catch (err) {
    const fallback = asrFallback();
    const lastAttempt = job.attempts >= job.max_attempts;
    const hardDown = err instanceof AsrError && !err.retryable && err.code === "asr_failed";
    if (fallback && isFallbackWorthy(err) && (lastAttempt || hardDown)) {
      console.warn(`[asr] ${primary.name} failed (${(err as Error).message}); trying ${fallback.name}`);
      try {
        return { result: await fallback.transcribe(audio, options), fallbackFrom: primary.name };
      } catch (fallbackErr) {
        return classify(fallbackErr);
      }
    }
    return classify(err);
  }
}

function classify(err: unknown): Recognised {
  if (err instanceof AsrError && !err.retryable) return { failure: err.code, detail: err.message };
  if (err instanceof MediaError && err.code !== "transcoder_missing") return { failure: err.code, detail: err.message };
  throw err; // retryable: the queue's backoff rides it; the dead letter maps to asr_failed
}

/**
 * The bot provider's own transcript as the record: when no recording came, or
 * when the recogniser could not read the one that did. null when it is empty.
 */
function providerTranscript(session: TranscribeSession, snapshot: ProviderSnapshot | null, diarize: boolean): AsrResult | null {
  const segments: AsrSegment[] = (snapshot?.segments ?? [])
    .map((s) => ({
      start_ms: s.start_ms,
      end_ms: Math.max(s.start_ms, s.end_ms),
      text: normaliseForStorage(s.text),
      speaker_label: diarize && !(snapshot?.provider === "skribby" && /^S\d+$/.test(s.speaker ?? "")) ? s.speaker : null,
      confidence: s.confidence ?? null,
    }))
    .filter((s) => s.text.length > 0);
  if (!segments.length) return null;
  return {
    language: session.language,
    duration_seconds: Math.round(Math.max(...segments.map((s) => s.end_ms)) / 1000),
    segments,
    model: `provider/${snapshot?.provider ?? "bot"}`,
    diarized: segments.some((s) => s.speaker_label !== null),
  };
}

const transcribe: Handler = async (payload, job) => {
  const sessionId = payload.session_id!;

  // Tenant predicate: the session's primary key from the job payload.
  const session = await withService((db) =>
    db.maybe<TranscribeSession>(
      `select s.*, p.features, pr.speaker_id, pr.auto_summarise, u.display_name as owner_display_name
         from app.sessions s
         join app.workspaces w on w.id = s.workspace_id
         join app.plans p on p.code = w.plan_code
         join app.users u on u.id = s.owner_user_id
         left join app.user_preferences pr on pr.user_id = s.owner_user_id
        where s.id = $1`,
      [sessionId],
    ),
  );
  if (!session) return { skipped: "session_gone" };
  if (session.status !== "transcribing") return { skipped: session.status };

  // What the bot provider saw: speaker names, the participant list, and — when
  // no recording came — the transcript of record.
  let snapshot: ProviderSnapshot | null = null;
  if (session.provider_transcript_key) {
    try {
      snapshot = JSON.parse((await getObject(BUCKETS.raw, session.provider_transcript_key)).toString("utf8")) as ProviderSnapshot;
    } catch (err) {
      if (!session.media_key) throw err; // it is the only source; retry
      console.warn(`[asr] ${sessionId}: provider snapshot unreadable:`, (err as Error).message);
    }
  }

  // FR-ASR-011 / settings: the speaker-identification switch is the diarize flag.
  const diarize = session.speaker_id !== false;
  let result: AsrResult;
  const provenance: Record<string, unknown> = { ...(session.transcript_provenance ?? {}) };

  if (!session.media_key) {
    const only = providerTranscript(session, snapshot, diarize);
    if (!only) {
      const empty = emptyOutcome(session, snapshot, "no recording and no provider transcript");
      await failSession(sessionId, empty.code, empty.detail);
      return { failed: empty.code };
    }
    result = only;
    provenance.source = "provider_transcript";
  } else {
    // §9.2: names are where Hebrew recognisers fail most visibly. They come
    // from the meeting itself (the provider) — never from the invitation.
    // Tenant predicate: workspace_id on every statement (vocabulary and assistant profile are the session's own).
    const vocabulary = await withWorkspace(session.workspace_id, async (db) => {
      const names = [
        ...(snapshot?.participants ?? []).map((p) => p.name),
        ...(snapshot?.segments ?? []).map((s) => s.speaker ?? ""),
      ].filter(Boolean);
      return vocabularyForSession(db, session, { includeCustom: !!session.features?.custom_vocab, names });
    });

    // The canonical copy is what the recogniser reads. Sessions ingested before
    // canonical copies existed are transcoded here from the verified original.
    let audio: Buffer;
    try {
      audio = session.canonical_key
        ? await getObject(BUCKETS.canonical, session.canonical_key)
        : (await toCanonical(await getVerified(BUCKETS.raw, session.media_key, session.media_sha256))).body;
    } catch (err) {
      if (err instanceof MediaError && err.code !== "transcoder_missing") {
        await failSession(sessionId, err.code, err.message);
        return { failed: err.code };
      }
      throw err;
    }

    // A provider can emit malformed/hallucinated text even for digital
    // silence. Check the actual recording before ASR or provider fallback;
    // preserve the media and do not charge quota for an unusable transcript.
    if (await isNearDigitalSilence(audio)) {
      const empty = emptyOutcome(session, snapshot, "recording contains no audible audio (near digital silence)");
      await failSession(sessionId, empty.code, empty.detail);
      return { failed: empty.code };
    }

    if (hasRecordedSpeakerTurns(snapshot)) {
      // A second text-only recogniser loses turn boundaries and estimates
      // sentence times. Do not replace measured speech with that reconstruction.
      result = providerTranscript(session, snapshot, diarize)!;
      provenance.source = "provider_transcript";
      provenance.timing = "provider_recording";
      provenance.speaker_attribution = "provider_turns";
      provenance.recogniser = result.model;
      provenance.approximate_timing_segments = 0;
    } else {
      const recognised = await recognise(
        audio,
        { language: session.language, filename: `${sessionId}.flac`, mime: "audio/flac", diarize, vocabulary },
        job,
      );
      if ("failure" in recognised) {
        // The recogniser refused the recording (a request it rejects, audio it
        // cannot read), but the bot's own transcript is stored: that is the
        // record, rather than a meeting failed for want of a second transcript.
        const only = session.source === "bot" ? providerTranscript(session, snapshot, diarize) : null;
        if (!only) {
          const failure = recognised.failure === "media_empty"
            ? emptyOutcome(session, snapshot, recognised.detail)
            : { code: recognised.failure, detail: recognised.detail };
          await failSession(sessionId, failure.code, failure.detail);
          return { failed: failure.code };
        }
        console.warn(`[asr] ${sessionId}: recogniser failed (${recognised.failure}); keeping the provider transcript`);
        result = only;
        provenance.source = "provider_transcript";
        provenance.recogniser_failed = recognised.failure;
      } else {
        // The recogniser's confidence alone does not exclude hallucinations on silence.
        const silences = await detectSilences(audio, { noiseDb: -55, minSeconds: 1 });
        const audible = excludeSilentSegments(recognised.result.segments, silences);
        provenance.silence_segments_removed = recognised.result.segments.length - audible.length;
        result = { ...recognised.result, segments: audible };
        provenance.source = provenance.source ?? "asr";
        provenance.recogniser = result.model;
        provenance.approximate_timing_segments = result.segments.filter(s => s.approximate_timing).length;
        provenance.vocabulary_terms = vocabulary.length;
        if (recognised.fallbackFrom) provenance.fallback_from = recognised.fallbackFrom;

        // §9.3 provider attribution: the bot knows who spoke, and what they said.
        // Lagging provider timestamps cannot identify speakers when word
        // alignment fails. Keep recogniser labels for those unmatched segments.
        // A provider that times each line from the speaker's own audio (Attendee)
        // is matched by time; one whose times lag is matched by words.
        const exactTimes = !!snapshot && !!session.external_bot_id &&
          !!bot(session.external_bot_id).exactTranscriptTimes && snapshot.provider === bot(session.external_bot_id).name;
        if (diarize && snapshot?.segments?.length) {
          const lines = snapshot.segments.map((s) => ({ start_ms: s.start_ms, end_ms: s.end_ms, speaker: s.speaker, text: s.text }));
          if (exactTimes && !result.segments.some(s => s.approximate_timing)) {
            const named = assignSpeakersByOverlap(result.segments, lines);
            if (named.mapped > 0) result = { ...result, segments: named.segments, diarized: true };
            provenance.speaker_attribution = named.mapped > 0 ? "provider_time" : result.diarized ? "recogniser" : "none";
          } else {
            const named = assignSpeakersByText(result.segments, lines);
            if (named.mapped > 0) result = { ...result, segments: named.segments, diarized: true };
            provenance.speaker_attribution = named.mapped > 0 ? "provider_text" : result.diarized ? "recogniser" : "none";
          }
        } else {
          provenance.speaker_attribution = result.diarized ? "recogniser" : "none";
        }

        // The live transcript as the record, timed by the recogniser (env.ts
        // transcriptSource; mergeProviderTranscript says what is kept from each).
        if (env.transcriptSource === "provider" && session.source === "bot" && snapshot?.segments?.length) {
          const lines = snapshot.segments.map((s) => ({
            start_ms: s.start_ms,
            end_ms: s.end_ms,
            speaker: diarize ? s.speaker : null,
            text: normaliseForStorage(s.text),
            confidence: s.confidence ?? null,
          }));
          const merged = exactTimes ? mergeTimedProviderTranscript(result.segments, lines) : mergeProviderTranscript(result.segments, lines);
          if (merged) {
            result = { ...result, segments: merged.segments, diarized: merged.segments.some((s) => s.speaker_label !== null) };
            provenance.source = "provider_transcript";
            provenance.timing = exactTimes ? "provider" : "recogniser";
            provenance.provider_lines_matched = merged.matched;
            provenance.filled_from_recogniser = merged.filled;
          } else {
            provenance.provider_transcript = "unaligned";
          }
        }
      }
    }
  }

  if (diarize && session.source === "bot" && snapshot?.participants?.length) {
    const named = assignSingleParticipant(result.segments, snapshot.participants, botDisplayNameFor(session.owner_display_name));
    if (named.mapped) {
      result = { ...result, segments: named.segments, diarized: true };
      provenance.speaker_attribution = "single_provider_participant";
    }
  }
  if (!diarize) result = { ...result, segments: result.segments.map((s) => ({ ...s, speaker_label: null })), diarized: false };

  // FR-ASR-016: paragraphs, not a line per recogniser segment.
  const utterances = groupIntoUtterances(result.segments);
  if (!utterances.length) {
    const empty = emptyOutcome(session, snapshot, "recogniser returned no speech");
    await failSession(sessionId, empty.code, empty.detail);
    return { failed: empty.code };
  }
  const durationSeconds = session.duration_seconds ?? result.duration_seconds;

  // Tenant predicate: session_id and workspace_id on child rows; the session by primary key.
  await withWorkspace(session.workspace_id, async (db) => {
    // Replacing rather than appending: a re-transcription after a recogniser
    // change must not leave both versions interleaved.
    await db.query("delete from app.utterances where session_id = $1 and workspace_id = $2", [
      sessionId,
      session.workspace_id,
    ]);

    // C15: speakers, the provider's participants and the invitation's
    // attendees (emails and the organiser flag, no names), matched to
    // workspace members by email.
    const cal = await calendarAttendees(db, session);
    const roster = mergeRoster(snapshot?.participants ?? [], cal.attendees);
    const labels = [...new Set(utterances.map((u) => u.speaker_label).filter((l): l is string => !!l))];
    const participantByLabel = await writeParticipants(db, session, labels, roster);

    // One statement per 500 rows rather than one per row: a two-hour meeting
    // is thousands of utterances.
    for (let start = 0; start < utterances.length; start += 500) {
      const batch = utterances.slice(start, start + 500);
      await db.query(
        `insert into app.utterances
           (session_id, workspace_id, seq, speaker_label, participant_id, start_ms, end_ms, text, confidence)
         select $1, $2, u.seq, u.speaker_label, u.participant_id, u.start_ms, u.end_ms, u.text, u.confidence
           from unnest($3::int[], $4::text[], $5::char(26)[], $6::int[], $7::int[], $8::text[], $9::real[])
             as u(seq, speaker_label, participant_id, start_ms, end_ms, text, confidence)`,
        [
          sessionId,
          session.workspace_id,
          batch.map((_, i) => start + i),
          batch.map((u) => u.speaker_label),
          batch.map((u) => (u.speaker_label ? (participantByLabel.get(u.speaker_label) ?? null) : null)),
          batch.map((u) => u.start_ms),
          batch.map((u) => u.end_ms),
          batch.map((u) => u.text),
          batch.map((u) => u.confidence),
        ],
      );
    }

    await db.query(
      `update app.sessions
          set duration_seconds = coalesce(duration_seconds, $2),
              billable_seconds = coalesce(billable_seconds, $2),
              diarized = $3,
              transcript_provenance = $4
        where id = $1 and workspace_id = $5`,
      [sessionId, durationSeconds, result.diarized, JSON.stringify(provenance), session.workspace_id],
    );

    await transition(db, sessionId, "transcribing", "transcribed");

    if (session.auto_summarise !== false) {
      await transition(db, sessionId, "transcribed", "summarising");
      await enqueue(
        db,
        QUEUES.summarise,
        { session_id: sessionId, workspace_id: session.workspace_id },
        // C19: the prompt version is in the key, so an improved prompt permits
        // a fresh run and a retry of the same one collapses.
        { key: idempotencyKey(QUEUES.summarise, [sessionId, SUMMARY_PROMPT_VERSION, "auto"]) },
      );
    } else {
      await transition(db, sessionId, "transcribed", "ready");
    }

    await enqueue(
      db,
      QUEUES.embed,
      { session_id: sessionId, workspace_id: session.workspace_id },
      { key: idempotencyKey(QUEUES.embed, ["session", sessionId, session.media_sha256 ?? session.provider_transcript_key]) },
    );
  });

  // FR-BIL-007: the one charge, now that a usable transcript exists, at the
  // probed duration. consume() is exactly-once, so a redelivery writes nothing.
  await consumeQuota(session.workspace_id, sessionId, durationSeconds);

  if (session.auto_summarise === false) {
    await notify(session.owner_user_id, {
      kind: "ready",
      title: "session.transcribed",
      body: session.title,
      sessionId,
      workspaceId: session.workspace_id,
    });
  }

  return {
    utterances: utterances.length,
    diarized: result.diarized,
    model: result.model,
    source: provenance.source,
    duration_seconds: durationSeconds,
  };
};

export const transcribeHandlers: HandlerMap = {
  [QUEUES.asrBatch]: { run: transcribe, deadLetterCode: "asr_failed" },
};
