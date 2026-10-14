import "server-only";
import { env } from "../env";
import { problem } from "../problem";
import { MediaError, toAsrChunks, type AsrChunk } from "../media";
import { parseObject } from "./failure";
import {
  AsrError, clamp01, malformed, normaliseSegments, refused, sleep, spreadSentences, transient, unreachable,
  type AsrAdapter, type AsrOptions, type AsrResult, type AsrSegment,
} from "./asr";

/**
 * Recognisers Wiss does not use in production, for the operator bake-off
 * (diagnostics/bakeoff.ts) only. Each is offered only when an operator has
 * set its key, and sending audio to one makes that vendor a data processor
 * for it: the bake-off report says so beside its name.
 *
 *   ElevenLabs Scribe   POST /v1/speech-to-text, one multipart request.
 *   Soniox async        upload the file, create a transcription, poll it,
 *                       read the transcript, then delete both — the file and
 *                       the transcription are removed whatever happened.
 *   Google STT v1       speech:recognize, one request per window of at most
 *                       50 s (the synchronous limit is about a minute).
 *
 * Failures are the same AsrError classes, with the same rule: status and
 * provider code in the message, the provider's words only in the log.
 */

interface Attempted {
  res: Response;
  body: string;
}

/** One request with the production recognisers' policy: three tries for transport faults and transient statuses. */
async function attempt(provider: string, send: () => Promise<Response>): Promise<Attempted> {
  for (let n = 1; ; n++) {
    let res: Response;
    try {
      res = await send();
    } catch (err) {
      if (n < 3) {
        await sleep(1500 * n);
        continue;
      }
      throw unreachable(provider, err, n);
    }
    if (res.ok) {
      try {
        return { res, body: await res.text() };
      } catch (err) {
        if (n < 3) continue;
        throw unreachable(provider, err, n);
      }
    }
    if (transient(res.status) && n < 3) {
      await res.text().catch(() => "");
      await sleep(2000 * n);
      continue;
    }
    throw await refused(provider, res);
  }
}

function result(language: string, model: string, segments: AsrSegment[], durationMs: number): AsrResult {
  const normalised = normaliseSegments(segments).sort((a, b) => a.start_ms - b.start_ms);
  if (!normalised.length) throw new AsrError("media_empty", "Recogniser returned no speech.", false);
  return {
    language,
    duration_seconds: Math.round(Math.max(durationMs, normalised.at(-1)!.end_ms) / 1000),
    segments: normalised,
    model,
    diarized: false,
  };
}

/** Words with times into lines, broken at pauses of 800 ms or more and at sentence ends. */
function linesFromWords(words: { text: string; start_ms: number; end_ms: number; confidence: number | null }[]): AsrSegment[] {
  const out: AsrSegment[] = [];
  for (const w of words) {
    const prev = out.at(-1);
    if (prev && w.start_ms - prev.end_ms < 800 && !/[.!?؟…]$/u.test(prev.text)) {
      prev.text = /^[\s,.!?;:]/.test(w.text) || /\s$/.test(prev.text) ? `${prev.text}${w.text}` : `${prev.text} ${w.text}`;
      prev.end_ms = Math.max(prev.end_ms, w.end_ms);
    } else {
      out.push({ start_ms: w.start_ms, end_ms: w.end_ms, text: w.text, speaker_label: null, confidence: w.confidence });
    }
  }
  return out.map((s) => ({ ...s, text: s.text.trim() }));
}

// ---------------------------------------------------------------------------
// ElevenLabs Scribe
// ---------------------------------------------------------------------------

interface ElevenLabsWord {
  text?: string;
  type?: string;
  start?: number | null;
  end?: number | null;
  logprob?: number;
}

export function elevenLabsAdapter(model = env.elevenlabsSttModel): AsrAdapter {
  const name = `elevenlabs/${model}`;
  return {
    name,
    diarizes: false,
    async transcribe(audio, options) {
      if (!env.elevenlabsApiKey) throw problem.notConfigured("ElevenLabs transcription (ELEVENLABS_API_KEY)");
      if (audio.length === 0) throw new AsrError("media_empty", "Zero-length audio.", false);
      const { body } = await attempt("elevenlabs-asr", () => {
        const form = new FormData();
        form.append("model_id", model);
        form.append("file", new Blob([new Uint8Array(audio)], { type: options.mime }), options.filename);
        form.append("language_code", options.language);
        form.append("diarize", "false");
        form.append("tag_audio_events", "false");
        form.append("timestamps_granularity", "word");
        return fetch("https://api.elevenlabs.io/v1/speech-to-text", {
          method: "POST",
          headers: { "xi-api-key": env.elevenlabsApiKey! },
          body: form,
          signal: AbortSignal.timeout(5 * 60_000),
        });
      });
      const json = parseObject(body);
      if (!json || typeof json.text !== "string") throw malformed("elevenlabs-asr", body, json);
      const words = (Array.isArray(json.words) ? (json.words as ElevenLabsWord[]) : [])
        .filter((w) => w.type === "word" && typeof w.text === "string" && typeof w.start === "number" && typeof w.end === "number")
        .map((w) => ({
          text: w.text!,
          start_ms: Math.round(w.start! * 1000),
          end_ms: Math.round(w.end! * 1000),
          confidence: typeof w.logprob === "number" ? clamp01(Math.exp(w.logprob)) : null,
        }));
      const duration = typeof json.audio_duration_secs === "number" ? json.audio_duration_secs * 1000 : 0;
      const segments = words.length
        ? linesFromWords(words)
        : spreadSentences(json.text, 0, duration).map((s) => ({ ...s, speaker_label: null, confidence: null }));
      return result(options.language, name, segments, duration);
    },
  };
}

// ---------------------------------------------------------------------------
// Soniox async
// ---------------------------------------------------------------------------

const SONIOX = "https://api.soniox.com/v1";

/** How long a Soniox transcription is waited for, and how often it is asked about. */
export const sonioxTiming = { pollMs: 1500, timeoutMs: 180_000 };

interface SonioxToken {
  text?: string;
  start_ms?: number;
  end_ms?: number;
  confidence?: number;
}

export function sonioxAdapter(model = env.sonioxAsyncModel): AsrAdapter {
  const name = `soniox/${model}`;
  const headers = () => ({ authorization: `Bearer ${env.sonioxApiKey}` });
  const json = async (provider: string, send: () => Promise<Response>) => {
    const { body } = await attempt(provider, send);
    const parsed = parseObject(body);
    if (!parsed) throw malformed(provider, body, parsed);
    return parsed;
  };
  return {
    name,
    diarizes: false,
    async transcribe(audio, options) {
      if (!env.sonioxApiKey) throw problem.notConfigured("Soniox transcription (SONIOX_API_KEY)");
      if (audio.length === 0) throw new AsrError("media_empty", "Zero-length audio.", false);
      let fileId: string | null = null;
      let transcriptionId: string | null = null;
      try {
        const file = await json("soniox-asr", () => {
          const form = new FormData();
          form.append("file", new Blob([new Uint8Array(audio)], { type: options.mime }), options.filename);
          return fetch(`${SONIOX}/files`, { method: "POST", headers: headers(), body: form, signal: AbortSignal.timeout(120_000) });
        });
        if (typeof file.id !== "string") throw malformed("soniox-asr", JSON.stringify(file), file);
        fileId = file.id;

        const created = await json("soniox-asr", () => fetch(`${SONIOX}/transcriptions`, {
          method: "POST",
          headers: { ...headers(), "content-type": "application/json" },
          body: JSON.stringify({
            model,
            file_id: fileId,
            language_hints: [options.language],
            enable_speaker_diarization: false,
            enable_language_identification: false,
          }),
          signal: AbortSignal.timeout(60_000),
        }));
        if (typeof created.id !== "string") throw malformed("soniox-asr", JSON.stringify(created), created);
        transcriptionId = created.id;

        const deadline = Date.now() + sonioxTiming.timeoutMs;
        for (;;) {
          const status = await json("soniox-asr", () => fetch(`${SONIOX}/transcriptions/${encodeURIComponent(transcriptionId!)}`, {
            headers: headers(), signal: AbortSignal.timeout(30_000),
          }));
          if (status.status === "completed") break;
          if (status.status === "error") {
            // Soniox's error_message can describe the audio; only its code is kept.
            const code = typeof status.error_type === "string" && /^[\w.-]{1,64}$/.test(status.error_type) ? status.error_type : "error";
            throw new AsrError("asr_failed", `recogniser transcription ${code}`, false);
          }
          if (Date.now() > deadline) throw new AsrError("asr_timeout", "Recogniser timed out.", true);
          await sleep(sonioxTiming.pollMs);
        }

        const transcript = await json("soniox-asr", () => fetch(`${SONIOX}/transcriptions/${encodeURIComponent(transcriptionId!)}/transcript`, {
          headers: headers(), signal: AbortSignal.timeout(60_000),
        }));
        const tokens = (Array.isArray(transcript.tokens) ? (transcript.tokens as SonioxToken[]) : [])
          .filter((t) => typeof t.text === "string" && typeof t.start_ms === "number" && typeof t.end_ms === "number");
        // Soniox tokens are sub-word pieces carrying their own leading space.
        const segments: AsrSegment[] = [];
        for (const t of tokens) {
          const prev = segments.at(-1);
          const breaks = !prev || (/^\s/.test(t.text!) && (t.start_ms! - prev.end_ms >= 800 || /[.!?؟…]$/u.test(prev.text)));
          if (breaks) {
            segments.push({ start_ms: t.start_ms!, end_ms: t.end_ms!, text: t.text!, speaker_label: null, confidence: t.confidence ?? null });
          } else {
            prev.text += t.text;
            prev.end_ms = Math.max(prev.end_ms, t.end_ms!);
          }
        }
        const text = typeof transcript.text === "string" ? transcript.text : "";
        return result(
          options.language, name,
          segments.length ? segments : spreadSentences(text, 0, 0).map((s) => ({ ...s, speaker_label: null, confidence: null })),
          0,
        );
      } finally {
        // Nothing is left with the vendor: the transcription, then the file.
        if (transcriptionId) {
          await fetch(`${SONIOX}/transcriptions/${encodeURIComponent(transcriptionId)}`, {
            method: "DELETE", headers: headers(), signal: AbortSignal.timeout(30_000),
          }).catch(() => null);
        }
        if (fileId) {
          await fetch(`${SONIOX}/files/${encodeURIComponent(fileId)}`, {
            method: "DELETE", headers: headers(), signal: AbortSignal.timeout(30_000),
          }).catch(() => null);
        }
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Google Cloud Speech-to-Text v1
// ---------------------------------------------------------------------------

/** Google still names Hebrew by its old code. */
function googleLanguage(language: string): string {
  return language === "he" ? "iw-IL" : language === "en" ? "en-US" : language;
}

function seconds(value: unknown): number | null {
  const m = typeof value === "string" ? /^(\d+(?:\.\d+)?)s$/.exec(value) : null;
  return m ? Number(m[1]) : null;
}

export function googleSttAdapter(model = env.googleSttModel): AsrAdapter {
  const name = `google/${model}`;
  return {
    name,
    diarizes: false,
    async transcribe(audio, options: AsrOptions) {
      if (!env.googleSttApiKey) throw problem.notConfigured("Google transcription (GOOGLE_STT_API_KEY)");
      if (audio.length === 0) throw new AsrError("media_empty", "Zero-length audio.", false);
      let chunks: AsrChunk[];
      if (options.slice) {
        chunks = [{ body: audio, mime: options.mime, ext: "flac", offsetMs: 0, durationMs: 0 }];
      } else {
        try {
          chunks = await toAsrChunks(audio, { maxChunkSeconds: 50, format: "flac", splitAtSilence: true });
        } catch (err) {
          if (err instanceof MediaError && err.code !== "transcoder_missing") {
            throw new AsrError(err.code === "media_empty" ? "media_empty" : "media_unreadable", err.message, false);
          }
          throw err;
        }
      }
      const segments: AsrSegment[] = [];
      for (const chunk of chunks) {
        const { body } = await attempt("google-asr", () => fetch("https://speech.googleapis.com/v1/speech:recognize", {
          method: "POST",
          // The key as a header, so it is in no URL a proxy or a log might keep.
          headers: { "x-goog-api-key": env.googleSttApiKey!, "content-type": "application/json" },
          body: JSON.stringify({
            config: {
              encoding: "FLAC",
              sampleRateHertz: 16000,
              audioChannelCount: 1,
              languageCode: googleLanguage(options.language),
              model,
              enableAutomaticPunctuation: true,
            },
            audio: { content: chunk.body.toString("base64") },
          }),
          signal: AbortSignal.timeout(120_000),
        }));
        const json = parseObject(body);
        if (!json) throw malformed("google-asr", body, json);
        let cursor = chunk.offsetMs;
        for (const r of Array.isArray(json.results) ? (json.results as Record<string, unknown>[]) : []) {
          const alt = Array.isArray(r.alternatives) ? (r.alternatives[0] as { transcript?: string; confidence?: number } | undefined) : undefined;
          const end = seconds(r.resultEndTime);
          const endMs = end === null ? cursor + 1 : chunk.offsetMs + Math.round(end * 1000);
          if (alt?.transcript?.trim()) {
            segments.push({
              start_ms: cursor,
              end_ms: Math.max(cursor + 1, endMs),
              text: alt.transcript,
              speaker_label: null,
              confidence: typeof alt.confidence === "number" ? clamp01(alt.confidence) : null,
            });
          }
          cursor = Math.max(cursor, endMs);
        }
      }
      return result(options.language, name, segments, chunks.reduce((n, c) => Math.max(n, c.offsetMs + c.durationMs), 0));
    },
  };
}
