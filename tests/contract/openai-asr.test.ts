/**
 * Contract: OpenAI audio transcription as adapters/asr.ts calls it with
 * ASR_BATCH_PROVIDER=openai and ASR_MODEL=whisper-1 (the verbose_json mode).
 *
 * Pins the multipart POST /v1/audio/transcriptions (bearer key, model,
 * language, verbose_json with segment timestamps, the vocabulary prompt); the
 * mapping of verbose_json segments onto AsrResult — §9.4 normalisation,
 * exp(avg_logprob) confidence, silence hallucinations dropped, no invented
 * speakers; and the AsrError classification of 400/401/403/429/5xx and
 * timeouts, including the adapter's three attempts with backoff; a malformed
 * success (one retry, then a retryable asr_failed) kept apart from a
 * well-formed answer with no speech (media_empty); and messages that carry the
 * status and provider code, never the provider's text.
 *
 * Fixtures follow OpenAI's documented `verbose_json` transcription object
 * (task, language, duration, text, segments[] with avg_logprob and
 * no_speech_prob) and its error envelope {error:{message,type,param,code}}.
 * Requests use `slice: true`: the silence-chunking pass that otherwise runs
 * first shells out to ffmpeg, which is media.ts's contract, not OpenAI's.
 */
// Configuration before the modules read it — must stay the first import.
import "./env/openai-asr";
import { test } from "node:test";
import assert from "node:assert/strict";
import { asr, AsrError, type AsrOptions } from "../../src/lib/server/adapters/asr";
import { fixture, rejection, skipBackoff, withFetch } from "./harness";

const ENDPOINT = "https://api.openai.com/v1/audio/transcriptions";
const AUDIO = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.from("webm-slice-for-contract-tests")]);
const OPTIONS: AsrOptions = {
  language: "he",
  filename: "live-slice.webm",
  mime: "audio/webm",
  slice: true,
  vocabulary: ["Wiss", "דנה כהן", "wiss", "x"],
};
const RATE_LIMIT_HEADERS = {
  "retry-after": "2",
  "x-ratelimit-limit-requests": "50",
  "x-ratelimit-remaining-requests": "0",
  "x-ratelimit-reset-requests": "1.2s",
};

test("sends one multipart verbose_json request with the bearer key, model, language and vocabulary prompt", async () => {
  await withFetch([{ method: "POST", url: ENDPOINT, response: { json: fixture("openai", "transcription-verbose") } }], async (mock) => {
    await asr().transcribe(AUDIO, OPTIONS);

    assert.equal(mock.calls.length, 1);
    const [call] = mock.calls;
    assert.equal(call.method, "POST");
    assert.equal(call.url, ENDPOINT);
    assert.equal(call.headers.authorization, "Bearer test-key");
    assert.ok(call.signal, "the request is bounded by an abort signal");

    const form = call.form;
    assert.ok(form, "the body is multipart form data");
    assert.equal(form.get("model"), "whisper-1");
    assert.equal(form.get("language"), "he");
    assert.equal(form.get("response_format"), "verbose_json");
    assert.deepEqual(form.getAll("timestamp_granularities[]"), ["segment"]);
    // De-duplicated case-insensitively, too-short terms dropped, stated in the meeting's language.
    assert.equal(form.get("prompt"), "מונחים ושמות בפגישה: Wiss, דנה כהן");

    const file = form.get("file");
    assert.ok(file && typeof file !== "string", "the audio travels as a file part");
    assert.equal(file.name, "audio.webm");
    assert.equal(file.type, "audio/webm");
    assert.deepEqual(Buffer.from(await file.arrayBuffer()), AUDIO);
  });
});

test("maps verbose_json segments onto AsrResult: normalised Hebrew, exp(avg_logprob), silence dropped, no speakers", async () => {
  await withFetch([{ method: "POST", url: ENDPOINT, response: { json: fixture("openai", "transcription-verbose") } }], async () => {
    const result = await asr().transcribe(AUDIO, OPTIONS);

    assert.equal(asr().name, "openai/whisper-1");
    assert.equal(asr().diarizes, false);
    assert.deepEqual(result, {
      // The requested language, not the provider's "hebrew".
      language: "he",
      duration_seconds: 12,
      model: "openai/whisper-1",
      diarized: false,
      segments: [
        // Niqqud stripped and the space before the comma closed (§9.4).
        { start_ms: 0, end_ms: 3840, text: "שלום לכולם, נתחיל בסקירה של הרבעון.", speaker_label: null, confidence: Math.exp(-0.105) },
        // The stray RLM a recogniser leaves mid-sentence is removed.
        { start_ms: 3840, end_ms: 7200, text: "המספרים של Q3 נראים טוב", speaker_label: null, confidence: Math.exp(-0.3567) },
        // Segment 2 (no_speech_prob 0.968) is a silence hallucination and is gone.
        { start_ms: 9000, end_ms: 12460, text: "אשלח סיכום אחרי הפגישה.", speaker_label: null, confidence: Math.exp(-0.0513) },
      ],
    });
  });
});

test("zero-length audio is media_empty and never reaches the provider", async () => {
  await withFetch([], async (mock) => {
    const err = await rejection(asr().transcribe(Buffer.alloc(0), OPTIONS));
    assert.ok(err instanceof AsrError);
    assert.equal(err.code, "media_empty");
    assert.equal(err.retryable, false);
    assert.equal(mock.calls.length, 0);
  });
});

test("429 is retried with backoff, then surfaces as a retryable asr_failed", async () => {
  const backoff = skipBackoff();
  try {
    await withFetch(
      [{ method: "POST", url: ENDPOINT, response: { status: 429, headers: RATE_LIMIT_HEADERS, json: fixture("openai", "error-429") } }],
      async (mock) => {
        const err = await rejection(asr().transcribe(AUDIO, OPTIONS));
        assert.ok(err instanceof AsrError);
        assert.equal(err.code, "asr_failed");
        assert.equal(err.retryable, true);
        assert.equal(err.message, "recogniser 429 (rate_limit_exceeded)", "status and code, not the provider's sentence");
        assert.equal(mock.calls.length, 3, "three attempts in all");
        assert.equal(backoff.delays.length, 2, "it waits between attempts");
      },
    );
  } finally {
    backoff.restore();
  }
});

test("a transient 5xx is retried and the retry's transcript is used", async () => {
  const backoff = skipBackoff();
  try {
    await withFetch(
      [
        {
          method: "POST",
          url: ENDPOINT,
          response: [{ status: 500, json: fixture("openai", "error-500") }, { json: fixture("openai", "transcription-verbose") }],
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
  for (const status of [401, 403]) {
    await withFetch([{ method: "POST", url: ENDPOINT, response: { status, json: fixture("openai", "error-401") } }], async (mock) => {
      const err = await rejection(asr().transcribe(AUDIO, OPTIONS));
      assert.ok(err instanceof AsrError);
      assert.equal(err.code, "asr_failed");
      assert.equal(err.retryable, false);
      assert.equal(err.message, `recogniser refused the credentials (${status})`);
      assert.equal(mock.calls.length, 1, "a refused credential is not retried");
    });
  }
});

test("a timeout on every attempt surfaces as a retryable asr_timeout", { timeout: 5_000 }, async () => {
  const backoff = skipBackoff();
  try {
    await withFetch([{ method: "POST", url: ENDPOINT, response: { timeout: "TimeoutError" } }], async (mock) => {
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

test("400 (unreadable audio) is a non-retryable media_unreadable that does not carry the provider's message", async () => {
  await withFetch([{ method: "POST", url: ENDPOINT, response: { status: 400, json: fixture("openai", "error-400-audio") } }], async (mock) => {
    const err = await rejection(asr().transcribe(AUDIO, OPTIONS));
    assert.ok(err instanceof AsrError);
    assert.equal(err.code, "media_unreadable");
    assert.equal(err.retryable, false);
    assert.equal(err.message, "recogniser rejected the audio: 400 (invalid_value)");
    assert.equal(mock.calls.length, 1);
  });
});

test("a verbose_json payload without segments is malformed: retried once, then a retryable asr_failed", async () => {
  const backoff = skipBackoff();
  try {
    await withFetch([{ method: "POST", url: ENDPOINT, response: { json: fixture("openai", "transcription-no-segments") } }], async (mock) => {
      const err = await rejection(asr().transcribe(AUDIO, OPTIONS));
      assert.ok(err instanceof AsrError);
      assert.equal(err.code, "asr_failed", "a provider fault is not a silent recording");
      assert.equal(err.retryable, true);
      assert.equal(err.message, "Recogniser returned a malformed response.");
      assert.equal(mock.calls.length, 2, "one retry for a malformed payload, not three");
    });
  } finally {
    backoff.restore();
  }
});

test("a well-formed verbose_json with no speech is a non-retryable media_empty", async () => {
  const silent = { ...fixture<Record<string, unknown>>("openai", "transcription-no-segments"), text: "", segments: [] };
  await withFetch([{ method: "POST", url: ENDPOINT, response: { json: silent } }], async (mock) => {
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
      [{ method: "POST", url: ENDPOINT, response: { text: "<html><body>502 upstream reset</body></html>", headers: { "content-type": "text/html" } } }],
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

test("a malformed success followed by a good one uses the good one", async () => {
  const backoff = skipBackoff();
  try {
    await withFetch(
      [
        {
          method: "POST",
          url: ENDPOINT,
          response: [{ text: "<html>upstream reset</html>" }, { json: fixture("openai", "transcription-verbose") }],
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

test("GPT Transcribe uses language hints and safe keywords without legacy logprobs", async () => {
  const { recogniserWithModel } = await import("../../src/lib/server/adapters/asr");
  await withFetch([{ method: "POST", url: ENDPOINT, response: { json: { text: "דנה תשלח סקיצה ביום חמישי.", languages: [{ code: "he" }] } } }], async (mock) => {
    const result = await recogniserWithModel("openai", "gpt-transcribe").transcribe(AUDIO, { ...OPTIONS, vocabulary: ["דנה כהן", "Wiss", "<unsafe>"] });
    const form = mock.calls[0].form!;
    assert.deepEqual(form.getAll("languages[]"), ["he"]);
    assert.equal(form.get("language"), null);
    assert.equal(form.get("include[]"), null);
    assert.deepEqual(form.getAll("keywords[]"), ["דנה כהן", "Wiss"]);
    assert.equal(result.model, "openai/gpt-transcribe");
    assert.match(result.segments[0].text, /חמישי/);
  });
});
