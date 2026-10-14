/**
 * Contract: the bake-off's recognisers (adapters/asr-extra.ts, and the
 * engine list in diagnostics/engines.ts).
 *
 * Pins, per vendor, the request the adapter sends and the mapping of the
 * documented response onto AsrResult:
 *
 *   ElevenLabs   POST /v1/speech-to-text, xi-api-key, multipart model_id
 *                (scribe_v2), file, language_code, diarize=false,
 *                timestamps_granularity=word; words[] of type "word" into
 *                lines broken at pauses and sentence ends.
 *   Soniox       POST /v1/files (multipart "file"), POST /v1/transcriptions
 *                {model stt-async-v5, file_id, language_hints}, polling GET
 *                /v1/transcriptions/{id}, GET …/transcript (tokens with their
 *                own leading spaces), then DELETE of the transcription and the
 *                file — on failure too.
 *   Google v1    POST speech:recognize with the key in x-goog-api-key, FLAC
 *                16 kHz mono, iw-IL; results[] timed by resultEndTime.
 *
 * And the failure rule shared with the production recognisers: the status
 * and provider code in the message, never the provider's text; OpenAI's 429
 * for an account without credit reported as such by the bake-off.
 *
 * Fixtures follow each vendor's documented response: ElevenLabs'
 * SpeechToTextChunkResponseModel, Soniox's file, transcription and transcript
 * objects, Google's RecognizeResponse.
 */
// Configuration before the modules read it — must stay the first import.
import "./env/asr-extra";
import { test } from "node:test";
import assert from "node:assert/strict";
import { AsrError, recogniserWithModel, type AsrOptions } from "../../src/lib/server/adapters/asr";
import { elevenLabsAdapter, googleSttAdapter, sonioxAdapter, sonioxTiming } from "../../src/lib/server/adapters/asr-extra";
import { batchEngines, storedEngines } from "../../src/lib/server/diagnostics/engines";
import { outcomeOf } from "../../src/lib/server/diagnostics/bakeoff";
import { problem } from "../../src/lib/server/problem";
import { fixture, jsonBody, rejection, skipBackoff, withFetch } from "./harness";

const AUDIO = Buffer.concat([Buffer.from("fLaC"), Buffer.alloc(64, 7)]);
const OPTIONS: AsrOptions = { language: "he", filename: "window.flac", mime: "audio/flac", diarize: false };

// ---------------------------------------------------------------------------
// ElevenLabs
// ---------------------------------------------------------------------------

const ELEVENLABS = "https://api.elevenlabs.io/v1/speech-to-text";

test("ElevenLabs: one multipart request with the key header and the fields the mapping relies on", async () => {
  await withFetch([{ method: "POST", url: ELEVENLABS, response: { json: fixture("elevenlabs", "speech-to-text") } }], async (mock) => {
    const result = await elevenLabsAdapter().transcribe(AUDIO, OPTIONS);

    assert.equal(mock.calls.length, 1);
    const [call] = mock.calls;
    assert.equal(call.url, ELEVENLABS);
    assert.equal(call.headers["xi-api-key"], "test-elevenlabs-key");
    assert.equal(call.headers.authorization, undefined);
    assert.ok(call.signal, "the request is bounded by an abort signal");
    const form = call.form!;
    assert.equal(form.get("model_id"), "scribe_v2");
    assert.equal(form.get("language_code"), "he");
    assert.equal(form.get("diarize"), "false");
    assert.equal(form.get("tag_audio_events"), "false");
    assert.equal(form.get("timestamps_granularity"), "word");
    const file = form.get("file") as File;
    assert.equal(file.name, "window.flac");
    assert.equal(file.type, "audio/flac");
    assert.deepEqual(Buffer.from(await file.arrayBuffer()), AUDIO);

    assert.deepEqual(result, {
      language: "he",
      duration_seconds: 4,
      model: "elevenlabs/scribe_v2",
      diarized: false,
      segments: [
        { start_ms: 100, end_ms: 1100, text: "שלום לכולם.", speaker_label: null, confidence: Math.exp(-0.05) },
        { start_ms: 2000, end_ms: 3000, text: "נעבור ל-Zoom.", speaker_label: null, confidence: Math.exp(-0.2) },
      ],
    });
  });
});

test("ElevenLabs: a refused key is a non-retryable asr_failed carrying the status, not the provider's words", async () => {
  await withFetch([{ method: "POST", url: ELEVENLABS, response: { status: 401, json: fixture("elevenlabs", "error-401") } }], async () => {
    const err = await rejection(elevenLabsAdapter().transcribe(AUDIO, OPTIONS));
    assert.ok(err instanceof AsrError);
    assert.equal(err.code, "asr_failed");
    assert.equal(err.retryable, false);
    assert.equal(err.message, "recogniser refused the credentials (401)");
    assert.doesNotMatch(err.message, /test-elevenlabs-key/);
  });
});

// ---------------------------------------------------------------------------
// Soniox
// ---------------------------------------------------------------------------

const SONIOX = "https://api.soniox.com/v1";
const FILE_ID = "6f1c9a52-0d8e-4b0e-9c51-2a7f0f6b9a10";
const TX_ID = "9b3e1f04-7c2d-4a8e-b1f6-3d5c7e9a2b40";

function sonioxRoutes(final: "completed" | "error") {
  return [
    { method: "POST", url: `${SONIOX}/files`, response: { status: 201, json: fixture("soniox", "file") } },
    { method: "POST", url: `${SONIOX}/transcriptions`, response: { status: 201, json: fixture("soniox", "transcription-queued") } },
    { method: "GET", url: `${SONIOX}/transcriptions/${TX_ID}/transcript`, response: { json: fixture("soniox", "transcript") } },
    {
      method: "GET",
      url: new RegExp(`^${SONIOX}/transcriptions/${TX_ID}$`),
      response: [{ json: fixture("soniox", "transcription-processing") }, { json: fixture("soniox", `transcription-${final}`) }],
    },
    { method: "DELETE", url: `${SONIOX}/transcriptions/${TX_ID}`, response: { status: 204 } },
    { method: "DELETE", url: `${SONIOX}/files/${FILE_ID}`, response: { status: 204 } },
  ];
}

test("Soniox: upload, create, poll, read, then delete the transcription and the file", async () => {
  const poll = sonioxTiming.pollMs;
  sonioxTiming.pollMs = 1;
  try {
    await withFetch(sonioxRoutes("completed"), async (mock) => {
      const result = await sonioxAdapter().transcribe(AUDIO, OPTIONS);

      assert.deepEqual(mock.calls.map((c) => `${c.method} ${c.url.replace(SONIOX, "")}`), [
        "POST /files",
        "POST /transcriptions",
        `GET /transcriptions/${TX_ID}`,
        `GET /transcriptions/${TX_ID}`,
        `GET /transcriptions/${TX_ID}/transcript`,
        `DELETE /transcriptions/${TX_ID}`,
        `DELETE /files/${FILE_ID}`,
      ]);
      for (const call of mock.calls) assert.equal(call.headers.authorization, "Bearer test-soniox-key");
      const upload = mock.calls[0].form!.get("file") as File;
      assert.equal(upload.name, "window.flac");
      assert.deepEqual(Buffer.from(await upload.arrayBuffer()), AUDIO);
      assert.equal(mock.calls[1].headers["content-type"], "application/json");
      assert.deepEqual(jsonBody(mock.calls[1]), {
        model: "stt-async-v5",
        file_id: FILE_ID,
        language_hints: ["he"],
        enable_speaker_diarization: false,
        enable_language_identification: false,
      });

      assert.equal(result.model, "soniox/stt-async-v5");
      assert.deepEqual(result.segments, [
        { start_ms: 100, end_ms: 1100, text: "שלום לכולם.", speaker_label: null, confidence: 0.97 },
        { start_ms: 2000, end_ms: 3000, text: "נעבור לזום.", speaker_label: null, confidence: 0.9 },
      ]);
    });
  } finally {
    sonioxTiming.pollMs = poll;
  }
});

test("Soniox: a failed transcription keeps only its code, and still deletes what was uploaded", async () => {
  const poll = sonioxTiming.pollMs;
  sonioxTiming.pollMs = 1;
  try {
    const routes = sonioxRoutes("error").filter((r) => !String(r.url).endsWith("/transcript"));
    await withFetch(routes, async (mock) => {
      const err = await rejection(sonioxAdapter().transcribe(AUDIO, OPTIONS));
      assert.ok(err instanceof AsrError);
      assert.equal(err.message, "recogniser transcription audio_decode_error");
      assert.doesNotMatch(err.message, /window\.flac/);
      assert.deepEqual(mock.calls.filter((c) => c.method === "DELETE").map((c) => c.url.replace(SONIOX, "")), [
        `/transcriptions/${TX_ID}`,
        `/files/${FILE_ID}`,
      ]);
    });
  } finally {
    sonioxTiming.pollMs = poll;
  }
});

// ---------------------------------------------------------------------------
// Google Speech-to-Text v1
// ---------------------------------------------------------------------------

const GOOGLE = "https://speech.googleapis.com/v1/speech:recognize";

test("Google: recognize with the key as a header, FLAC 16 kHz mono in iw-IL, results timed by their end", async () => {
  await withFetch([{ method: "POST", url: GOOGLE, response: { json: fixture("google", "recognize") } }], async (mock) => {
    // slice: one request for audio already short; longer audio is cut into 50 s windows by ffmpeg first.
    const result = await googleSttAdapter().transcribe(AUDIO, { ...OPTIONS, slice: true });

    const [call] = mock.calls;
    assert.equal(call.url, GOOGLE, "no key in the URL");
    assert.equal(call.headers["x-goog-api-key"], "test-google-key");
    assert.deepEqual(jsonBody(call), {
      config: {
        encoding: "FLAC",
        sampleRateHertz: 16000,
        audioChannelCount: 1,
        languageCode: "iw-IL",
        model: "default",
        enableAutomaticPunctuation: true,
      },
      audio: { content: AUDIO.toString("base64") },
    });
    assert.equal(result.model, "google/default");
    assert.deepEqual(result.segments, [
      { start_ms: 0, end_ms: 1200, text: "שלום לכולם", speaker_label: null, confidence: 0.91 },
      { start_ms: 1200, end_ms: 3050, text: "נעבור לזום", speaker_label: null, confidence: 0.84 },
    ]);
  });
});

// ---------------------------------------------------------------------------
// The engine list and failures as the bake-off stores them
// ---------------------------------------------------------------------------

test("the engines: OpenAI variants beside ASR_MODEL, Deepgram, and the keyed vendors marked as new processors", () => {
  const engines = batchEngines();
  assert.deepEqual(engines.map((e) => [e.id, e.new_processor]), [
    ["openai:gpt-4o-transcribe", false],
    ["openai:whisper-1", false],
    ["deepgram:nova-3", false],
    ["elevenlabs:scribe_v2", true],
    ["soniox:stt-async-v5", true],
    ["google:default", true],
  ]);
  assert.match(engines[0].label, /ASR_MODEL/);
  assert.deepEqual(storedEngines().map((e) => e.id), ["stored:live", "stored:recogniser"]);
  assert.match(storedEngines()[0].label, /soniox\/stt-rt-v5/);
});

test("an OpenAI account without credit is stored as an error that says so", async () => {
  const backoff = skipBackoff();
  try {
    const body = { error: { message: "You exceeded your current quota.", type: "insufficient_quota", param: null, code: "insufficient_quota" } };
    await withFetch(
      [{ method: "POST", url: "https://api.openai.com/v1/audio/transcriptions", response: { status: 429, json: body } }],
      async (mock) => {
        const err = await rejection(recogniserWithModel("openai", "whisper-1").transcribe(AUDIO, { ...OPTIONS, slice: true }));
        assert.equal(mock.calls.length, 3, "retried as the production adapter does");
        assert.equal(mock.calls[0].form!.get("model"), "whisper-1");
        const outcome = outcomeOf(err);
        assert.equal(outcome.status, "error");
        assert.equal(outcome.detail, "recogniser 429 (insufficient_quota) — the account has no credit left");
      },
    );
  } finally {
    backoff.restore();
  }
});

test("an engine that heard nothing, or whose key went away, is not an error", () => {
  assert.deepEqual(outcomeOf(new AsrError("media_empty", "Recogniser returned no speech.", false)), {
    status: "empty", detail: "the engine heard no speech",
  });
  assert.equal(outcomeOf(problem.notConfigured("Soniox transcription (SONIOX_API_KEY)")).status, "skipped");
  assert.equal(outcomeOf(new Error("socket hang up")).status, "error");
});
