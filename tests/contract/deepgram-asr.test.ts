/**
 * Contract: Deepgram pre-recorded transcription as adapters/asr.ts calls it
 * with ASR_BATCH_PROVIDER=deepgram.
 *
 * Pins POST /v1/listen (Token auth, the query parameters the adapter relies
 * on — utterances, paragraphs, diarize, keyterm — and the raw audio body); the
 * mapping of `results.utterances` onto AsrResult with provider speakers as
 * S1, S2…, and the fallback that rebuilds segments from channel words at
 * speaker changes and pauses; and the AsrError classification of
 * 400/401/403/429/5xx and timeouts, with three attempts and backoff; a
 * malformed success (one retry, then a retryable asr_failed) kept apart from a
 * well-formed answer with no speech (media_empty); and messages that carry the
 * status and provider code, never the provider's text.
 *
 * Fixtures follow Deepgram's documented /v1/listen response (metadata;
 * results.channels[].alternatives[] with words and paragraphs;
 * results.utterances[] with speaker, confidence and words) and its error body
 * {err_code, err_msg, request_id}.
 */
// Configuration before the modules read it — must stay the first import.
import "./env/deepgram-asr";
import { test } from "node:test";
import assert from "node:assert/strict";
import { asr, AsrError, type AsrOptions } from "../../src/lib/server/adapters/asr";
import { fixture, rejection, skipBackoff, withFetch } from "./harness";

const ENDPOINT = "https://api.deepgram.com/v1/listen";
const ROUTE = `${ENDPOINT}?`;
const AUDIO = Buffer.concat([Buffer.from("fLaC"), Buffer.alloc(64, 7)]);
const OPTIONS: AsrOptions = {
  language: "he",
  filename: "meeting.flac",
  mime: "audio/flac",
  vocabulary: ["Wiss", "דנה כהן", "WISS"],
};

test("sends the audio to /v1/listen with Token auth and the parameters the mapping depends on", async () => {
  await withFetch([{ method: "POST", url: ROUTE, response: { json: fixture("deepgram", "listen-utterances") } }], async (mock) => {
    await asr().transcribe(AUDIO, OPTIONS);

    assert.equal(mock.calls.length, 1);
    const [call] = mock.calls;
    const url = new URL(call.url);
    assert.equal(`${url.origin}${url.pathname}`, ENDPOINT);
    assert.equal(url.searchParams.get("model"), "nova-3");
    assert.equal(url.searchParams.get("language"), "he");
    assert.equal(url.searchParams.get("smart_format"), "false");
    assert.equal(url.searchParams.get("punctuate"), "true");
    assert.equal(url.searchParams.get("utterances"), "true");
    assert.equal(url.searchParams.get("paragraphs"), "true");
    assert.equal(url.searchParams.get("diarize"), "true");
    assert.deepEqual(url.searchParams.getAll("keyterm"), ["Wiss", "דנה כהן"]);

    assert.equal(call.method, "POST");
    assert.equal(call.headers.authorization, "Token test-key");
    assert.equal(call.headers["content-type"], "audio/flac");
    assert.deepEqual(call.body, AUDIO);
    assert.ok(call.signal, "the request is bounded by an abort signal");
  });
});

test("English keeps smart formatting; Hebrew keeps punctuation without weekday conversion", async () => {
  await withFetch([{ method: "POST", url: ROUTE, response: { json: fixture("deepgram", "listen-utterances") } }], async (mock) => {
    await asr().transcribe(AUDIO, { ...OPTIONS, language: "en" });
    await asr().transcribe(AUDIO, OPTIONS);
    const [english, hebrew] = mock.calls.map((call) => new URL(call.url).searchParams);
    assert.equal(english.get("smart_format"), "true");
    assert.equal(hebrew.get("smart_format"), "false");
    assert.equal(hebrew.get("punctuate"), "true");
    assert.equal(hebrew.get("paragraphs"), "true");
  });
});

test("maps utterances onto AsrResult with the provider's speakers as S1, S2", async () => {
  await withFetch([{ method: "POST", url: ROUTE, response: { json: fixture("deepgram", "listen-utterances") } }], async () => {
    const result = await asr().transcribe(AUDIO, OPTIONS);

    assert.equal(asr().name, "deepgram/nova-3");
    assert.equal(asr().diarizes, true);
    assert.deepEqual(result, {
      language: "he",
      duration_seconds: 12,
      model: "deepgram/nova-3",
      diarized: true,
      segments: [
        { start_ms: 80, end_ms: 3600, text: "שלום לכולם, נתחיל בסקירה של הרבעון.", speaker_label: "S1", confidence: 0.97 },
        { start_ms: 3900, end_ms: 7440, text: "המספרים של Q3 נראים טוב.", speaker_label: "S1", confidence: 0.91 },
        { start_ms: 8020, end_ms: 12300, text: "אני אשלח סיכום אחרי הפגישה.", speaker_label: "S2", confidence: 0.94 },
      ],
    });
  });
});

test("without an utterances block, segments are rebuilt from words at speaker changes and pauses", async () => {
  await withFetch([{ method: "POST", url: ROUTE, response: { json: fixture("deepgram", "listen-words-only") } }], async () => {
    const result = await asr().transcribe(AUDIO, OPTIONS);
    assert.equal(result.duration_seconds, 3);
    assert.equal(result.diarized, true);
    assert.deepEqual(result.segments, [
      { start_ms: 80, end_ms: 900, text: "שלום לכולם,", speaker_label: "S1", confidence: 0.98 },
      // A 1.1 s pause starts a new segment even for the same speaker.
      { start_ms: 2000, end_ms: 2400, text: "נתחיל", speaker_label: "S1", confidence: 0.93 },
      { start_ms: 2600, end_ms: 3000, text: "תודה.", speaker_label: "S2", confidence: 0.97 },
    ]);
  });
});

test("diarize:false asks for no diarization and reports no speakers", async () => {
  await withFetch([{ method: "POST", url: ROUTE, response: { json: fixture("deepgram", "listen-utterances") } }], async (mock) => {
    const result = await asr().transcribe(AUDIO, { ...OPTIONS, diarize: false });
    assert.equal(new URL(mock.calls[0].url).searchParams.get("diarize"), "false");
    assert.equal(result.diarized, false);
    assert.ok(result.segments.every((s) => s.speaker_label === null));
  });
});

test("429 is retried with backoff, then surfaces as a retryable asr_failed", async () => {
  const backoff = skipBackoff();
  try {
    await withFetch([{ method: "POST", url: ROUTE, response: { status: 429, json: fixture("deepgram", "error-429") } }], async (mock) => {
      const err = await rejection(asr().transcribe(AUDIO, OPTIONS));
      assert.ok(err instanceof AsrError);
      assert.equal(err.code, "asr_failed");
      assert.equal(err.retryable, true);
      assert.equal(mock.calls.length, 3);
      assert.equal(backoff.delays.length, 2);
    });
  } finally {
    backoff.restore();
  }
});

test("a transient 5xx is retried and the retry's result is used", async () => {
  const backoff = skipBackoff();
  try {
    await withFetch(
      [
        {
          method: "POST",
          url: ROUTE,
          response: [{ status: 503, json: fixture("deepgram", "error-503") }, { json: fixture("deepgram", "listen-utterances") }],
        },
      ],
      async (mock) => {
        const result = await asr().transcribe(AUDIO, OPTIONS);
        assert.equal(mock.calls.length, 2);
        assert.equal(result.segments.length, 3);
      },
    );
  } finally {
    backoff.restore();
  }
});

test("401 and 403 fail at once as a non-retryable asr_failed that does not carry the provider's message", async () => {
  for (const [status, name] of [[401, "error-401"], [403, "error-403"]] as const) {
    await withFetch([{ method: "POST", url: ROUTE, response: { status, json: fixture("deepgram", name) } }], async (mock) => {
      const err = await rejection(asr().transcribe(AUDIO, OPTIONS));
      assert.ok(err instanceof AsrError);
      assert.equal(err.code, "asr_failed");
      assert.equal(err.retryable, false);
      assert.equal(err.message, `recogniser refused the credentials (${status})`);
      assert.equal(mock.calls.length, 1);
    });
  }
});

test("a timeout on every attempt surfaces as a retryable asr_timeout", { timeout: 5_000 }, async () => {
  const backoff = skipBackoff();
  try {
    await withFetch([{ method: "POST", url: ROUTE, response: { timeout: "TimeoutError" } }], async (mock) => {
      const err = await rejection(asr().transcribe(AUDIO, OPTIONS));
      assert.ok(err instanceof AsrError);
      assert.equal(err.code, "asr_timeout");
      assert.equal(err.retryable, true);
      assert.equal(mock.calls.length, 3);
      assert.equal(backoff.delays.length, 2);
    });
  } finally {
    backoff.restore();
  }
});

test("400 (undecodable audio) is a non-retryable media_unreadable that does not carry the provider's message", async () => {
  await withFetch([{ method: "POST", url: ROUTE, response: { status: 400, json: fixture("deepgram", "error-400") } }], async (mock) => {
    const err = await rejection(asr().transcribe(AUDIO, OPTIONS));
    assert.ok(err instanceof AsrError);
    assert.equal(err.code, "media_unreadable");
    assert.equal(err.retryable, false);
    assert.equal(err.message, "recogniser rejected the audio: 400 (Bad Request)");
    assert.ok(!err.message.includes("corrupt"));
    assert.equal(mock.calls.length, 1);
  });
});

test("a payload with no results is malformed: retried once, then a retryable asr_failed — not media_empty", async () => {
  const body = { metadata: { request_id: "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d", duration: 4.2, channels: 1 } };
  const backoff = skipBackoff();
  try {
    await withFetch([{ method: "POST", url: ROUTE, response: { json: body } }], async (mock) => {
      const err = await rejection(asr().transcribe(AUDIO, OPTIONS));
      assert.ok(err instanceof AsrError);
      assert.equal(err.code, "asr_failed");
      assert.equal(err.retryable, true);
      assert.equal(err.message, "Recogniser returned a malformed response.");
      assert.equal(mock.calls.length, 2, "one retry for a malformed payload, not three");
    });
  } finally {
    backoff.restore();
  }
});

test("a well-formed answer with no words is a non-retryable media_empty", async () => {
  const silent = {
    metadata: { request_id: "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d", duration: 4.2, channels: 1 },
    results: { channels: [{ alternatives: [{ transcript: "", confidence: 0, words: [] }] }], utterances: [] },
  };
  await withFetch([{ method: "POST", url: ROUTE, response: { json: silent } }], async (mock) => {
    const err = await rejection(asr().transcribe(AUDIO, OPTIONS));
    assert.ok(err instanceof AsrError);
    assert.equal(err.code, "media_empty");
    assert.equal(err.retryable, false);
    assert.equal(mock.calls.length, 1);
  });
});

test("a 200 whose body is not JSON is retried once, then a retryable asr_failed — never a SyntaxError", async () => {
  const backoff = skipBackoff();
  try {
    await withFetch(
      [{ method: "POST", url: ROUTE, response: { text: "<html><body>504 Gateway Time-out</body></html>", headers: { "content-type": "text/html" } } }],
      async (mock) => {
        const err = await rejection(asr().transcribe(AUDIO, OPTIONS));
        assert.ok(err instanceof AsrError);
        assert.equal(err.code, "asr_failed");
        assert.equal(err.retryable, true);
        assert.equal(mock.calls.length, 2);
      },
    );
  } finally {
    backoff.restore();
  }
});
