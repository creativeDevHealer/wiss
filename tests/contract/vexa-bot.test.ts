/**
 * Contract: the Vexa meeting-bot API as adapters/bot.ts calls it
 * (BOT_PROVIDER=vexa, VEXA_API_URL=https://api.cloud.vexa.ai).
 *
 * Pins POST /bots (X-API-Key, the platform/native-id body per Meet, Zoom and
 * Teams) and its 409 adoption paths; GET /meetings/{id} mapped onto BotState
 * and the closed failure set; GET /transcripts/by-id/{id} (de-duplicated by
 * segment_id, unknown speakers left null); participants; the recording chain
 * (meeting → master → download, or a media file), with the API key sent only
 * to Vexa's own origin; DELETE /bots/{platform}/{native id}; and BotError
 * classification of 401/403/422/429/timeouts on dispatch and on every read —
 * a refused key is never retried and never read as "no data", 429/5xx and
 * timeouts pass — with messages that carry the status and provider code,
 * never the provider's text.
 *
 * Fixtures follow Vexa's documented Meeting object (id, platform,
 * native_meeting_id, status, start_time, end_time, data{status_transition,
 * service_provenance, recordings[]}), the {meetings:[]} list, the transcript
 * payload with segments[], and FastAPI's {detail} error body.
 */
// Configuration before the modules read it — must stay the first import.
import "./env/vexa-bot";
import { test } from "node:test";
import assert from "node:assert/strict";
import { bot, BotError, decodeBotId } from "../../src/lib/server/adapters/bot";
import { fixture, jsonBody, rejection, withFetch } from "./harness";

const BASE = "https://api.cloud.vexa.ai";
const BOT_ID = "vexa:4211:google_meet:abc-defg-hij";
const SESSION = "01J9ZK3M4N5P6Q7R8S9T0V1W2X";
const MEET = { joinUrl: "https://meet.google.com/abc-defg-hij", displayName: "Wiss Notetaker (recording)", sessionId: SESSION, language: "he" };
const MEDIA = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(256, 3)]);

type Meeting = Record<string, unknown> & { data: { recordings?: Record<string, unknown>[] } };

// ---------------------------------------------------------------------------
// dispatch
// ---------------------------------------------------------------------------

test("dispatch posts the Meet id to /bots with the API key and returns an opaque id", async () => {
  await withFetch([{ method: "POST", url: `${BASE}/bots`, response: { status: 201, json: fixture("vexa", "bot-created") } }], async (mock) => {
    const result = await bot().dispatch(MEET);

    assert.deepEqual(result, { externalBotId: BOT_ID, adopted: false });
    assert.deepEqual(decodeBotId(result.externalBotId), {
      provider: "vexa",
      meetingId: "4211",
      platform: "google_meet",
      nativeId: "abc-defg-hij",
    });

    assert.equal(mock.calls.length, 1);
    const [call] = mock.calls;
    assert.equal(call.method, "POST");
    assert.equal(call.url, `${BASE}/bots`);
    assert.equal(call.headers["x-api-key"], "test-key");
    assert.equal(call.headers.accept, "application/json");
    assert.equal(call.headers["content-type"], "application/json");
    assert.ok(call.signal, "the request is bounded by an abort signal");
    assert.deepEqual(jsonBody(call), {
      platform: "google_meet",
      native_meeting_id: "abc-defg-hij",
      bot_name: "Wiss Notetaker (recording)",
      task: "transcribe",
      transcribe_enabled: true,
      recording_enabled: true,
      language: "he",
    });
  });
});

test("legacy dispatch no longer sends an application silence timeout", async () => {
  await withFetch([{ method: "POST", url: `${BASE}/bots`, response: { status: 201, json: fixture("vexa", "bot-created") } }], async (mock) => {
    await bot().dispatch(MEET);
    assert.equal(Object.hasOwn(jsonBody(mock.calls[0]), "automatic_leave"), false);
  });
});

test("a Zoom link sends the numeric id and its passcode; no language lets the provider detect it", async () => {
  const created = { ...fixture<Record<string, unknown>>("vexa", "bot-created"), id: 4212, platform: "zoom", native_meeting_id: "81234567890" };
  await withFetch([{ method: "POST", url: `${BASE}/bots`, response: { status: 201, json: created } }], async (mock) => {
    const result = await bot().dispatch({ ...MEET, joinUrl: "https://us05web.zoom.us/j/81234567890?pwd=AbCdEf12", language: null });
    assert.equal(result.externalBotId, "vexa:4212:zoom:81234567890");
    const body = jsonBody(mock.calls[0]);
    assert.equal(body.platform, "zoom");
    assert.equal(body.native_meeting_id, "81234567890");
    assert.equal(body.passcode, "AbCdEf12");
    assert.ok(!("language" in body));
    assert.ok(!("meeting_url" in body));
  });
});

test("a Teams link sends the full URL, and the thread id survives the opaque handle", async () => {
  const teamsUrl =
    "https://teams.microsoft.com/l/meetup-join/19%3ameeting_ZmE0YjQ5NzYtYjY1Ni00ZTU1LWI0ZjgtY2U2NjU1NGY4ZjQy%40thread.v2/0?context=%7b%22Tid%22%3a%2272f988bf%22%7d";
  const threadId = "19:meeting_ZmE0YjQ5NzYtYjY1Ni00ZTU1LWI0ZjgtY2U2NjU1NGY4ZjQy@thread.v2";
  const created = { ...fixture<Record<string, unknown>>("vexa", "bot-created"), id: 4213, platform: "teams", native_meeting_id: threadId };
  await withFetch([{ method: "POST", url: `${BASE}/bots`, response: { status: 201, json: created } }], async (mock) => {
    const result = await bot().dispatch({ ...MEET, joinUrl: teamsUrl });
    const body = jsonBody(mock.calls[0]);
    assert.equal(body.platform, "teams");
    assert.equal(body.native_meeting_id, threadId);
    assert.equal(body.meeting_url, new URL(teamsUrl).toString());
    assert.deepEqual(decodeBotId(result.externalBotId), { provider: "vexa", meetingId: "4213", platform: "teams", nativeId: threadId });
  });
});

test("a 409 naming the existing meeting is adopted without a second bot", async () => {
  await withFetch(
    [{ method: "POST", url: `${BASE}/bots`, response: { status: 409, json: fixture("vexa", "conflict-409-with-id") } }],
    async (mock) => {
      const result = await bot().dispatch(MEET);
      assert.deepEqual(result, { externalBotId: "vexa:4199:google_meet:abc-defg-hij", adopted: true });
      assert.equal(mock.calls.length, 1);
    },
  );
});

test("a 409 without an id adopts the newest live meeting for the same native id from /meetings", async () => {
  await withFetch(
    [
      { method: "POST", url: `${BASE}/bots`, response: { status: 409, json: fixture("vexa", "conflict-409") } },
      { method: "GET", url: `${BASE}/meetings`, response: { json: fixture("vexa", "meetings-list") } },
    ],
    async (mock) => {
      const result = await bot().dispatch(MEET);
      // 4300 is newer but another meeting; 4102 is completed; 4199 beats 4150.
      assert.deepEqual(result, { externalBotId: "vexa:4199:google_meet:abc-defg-hij", adopted: true });
      assert.equal(mock.calls.length, 2);
      assert.equal(mock.calls[1].method, "GET");
      assert.equal(mock.calls[1].url, `${BASE}/meetings`);
      assert.equal(mock.calls[1].headers["x-api-key"], "test-key");
    },
  );
});

test("a 409 with nothing live to adopt is a retryable dispatch_timeout", async () => {
  await withFetch(
    [
      { method: "POST", url: `${BASE}/bots`, response: { status: 409, json: fixture("vexa", "conflict-409") } },
      { method: "GET", url: `${BASE}/meetings`, response: { json: fixture("vexa", "meetings-list-none-live") } },
    ],
    async () => {
      const err = await rejection(bot().dispatch(MEET));
      assert.ok(err instanceof BotError);
      assert.equal(err.failureCode, "dispatch_timeout");
      assert.equal(err.retryable, true);
    },
  );
});

test("429 (concurrency limit) is a retryable dispatch_timeout", async () => {
  await withFetch(
    [{ method: "POST", url: `${BASE}/bots`, response: { status: 429, headers: { "retry-after": "30" }, json: fixture("vexa", "error-429") } }],
    async (mock) => {
      const err = await rejection(bot().dispatch(MEET));
      assert.ok(err instanceof BotError);
      assert.equal(err.failureCode, "dispatch_timeout");
      assert.equal(err.retryable, true);
      assert.equal(mock.calls.length, 1);
    },
  );
});

test("401 and 403 are a non-retryable internal_error that does not carry the provider's message", async () => {
  for (const status of [401, 403]) {
    await withFetch([{ method: "POST", url: `${BASE}/bots`, response: { status, json: fixture("vexa", "error-401") } }], async () => {
      const err = await rejection(bot().dispatch(MEET));
      assert.ok(err instanceof BotError);
      assert.equal(err.failureCode, "internal_error");
      assert.equal(err.retryable, false);
      assert.equal(err.message, `provider refused the credentials (${status})`);
    });
  }
});

test("422 (the provider rejects the meeting id) is a non-retryable invalid_join_url without the provider's text", async () => {
  await withFetch([{ method: "POST", url: `${BASE}/bots`, response: { status: 422, json: fixture("vexa", "error-422") } }], async () => {
    const err = await rejection(bot().dispatch(MEET));
    assert.ok(err instanceof BotError);
    assert.equal(err.failureCode, "invalid_join_url");
    assert.equal(err.retryable, false);
    assert.equal(err.message, "provider rejected the meeting: 422 (value_error)");
    assert.ok(!err.message.includes("Invalid Google Meet ID"));
  });
});

test("a success without a meeting id (JSON or not) is a retryable dispatch_timeout", async () => {
  for (const response of [{ status: 201, json: { status: "requested", platform: "google_meet" } }, { status: 201, text: "Created" }]) {
    await withFetch([{ method: "POST", url: `${BASE}/bots`, response }], async () => {
      const err = await rejection(bot().dispatch(MEET));
      assert.ok(err instanceof BotError);
      assert.equal(err.failureCode, "dispatch_timeout");
      assert.equal(err.retryable, true);
    });
  }
});

test("a transport timeout is a retryable dispatch_timeout", { timeout: 5_000 }, async () => {
  await withFetch([{ method: "POST", url: `${BASE}/bots`, response: { delayMs: 20, timeout: "TimeoutError" } }], async () => {
    const err = await rejection(bot().dispatch(MEET));
    assert.ok(err instanceof BotError);
    assert.equal(err.failureCode, "dispatch_timeout");
    assert.equal(err.retryable, true);
    assert.match(err.message, /^provider unreachable/);
  });
});

test("a link on an unsupported host fails as platform_unsupported without calling the provider", async () => {
  await withFetch([], async (mock) => {
    const err = await rejection(bot().dispatch({ ...MEET, joinUrl: "https://meet.example.com/abc-defg-hij" }));
    assert.ok(err instanceof BotError);
    assert.equal(err.failureCode, "platform_unsupported");
    assert.equal(err.retryable, false);
    assert.equal(mock.calls.length, 0);
  });
});

// ---------------------------------------------------------------------------
// status
// ---------------------------------------------------------------------------

test("status reads GET /meetings/{id}: active is capturing from its start time", async () => {
  await withFetch([{ method: "GET", url: `${BASE}/meetings/4211`, response: { json: fixture("vexa", "meeting-active") } }], async (mock) => {
    assert.deepEqual(await bot().status(BOT_ID), { state: "capturing", startedAt: "2026-09-12T08:01:12.000000" });
    assert.equal(mock.calls[0].headers["x-api-key"], "test-key");
    assert.ok(mock.calls[0].signal);
  });
});

test("status maps the pre-capture and stopping states", async () => {
  const cases: [string, unknown][] = [
    ["requested", { state: "joining" }],
    ["joining", { state: "joining" }],
    ["awaiting_admission", { state: "waiting_room" }],
    ["needs_help", { state: "waiting_room", needsHelp: true }],
    ["stopping", { state: "capturing", startedAt: "2026-09-12T08:01:12.000000", ending: true }],
  ];
  for (const [status, expected] of cases) {
    const meeting = { ...fixture<Record<string, unknown>>("vexa", "meeting-active"), status };
    await withFetch([{ method: "GET", url: `${BASE}/meetings/4211`, response: { json: meeting } }], async () => {
      assert.deepEqual(await bot().status(BOT_ID), expected, status);
    });
  }
});

test("status: completed is done with its end time and provenance", async () => {
  const meeting = fixture<{ data: { service_provenance: unknown } }>("vexa", "meeting-completed");
  await withFetch([{ method: "GET", url: `${BASE}/meetings/4211`, response: { json: meeting } }], async () => {
    assert.deepEqual(await bot().status(BOT_ID), {
      state: "done",
      endedAt: "2026-09-12T08:47:55.000000",
      provenance: meeting.data.service_provenance,
    });
  });
});

test("status maps provider failures into the closed set: never admitted, removed by host", async () => {
  for (const [name, code] of [["meeting-never-admitted", "not_admitted"], ["meeting-failed", "removed_by_host"]] as const) {
    await withFetch([{ method: "GET", url: `${BASE}/meetings/4211`, response: { json: fixture("vexa", name) } }], async () => {
      const state = await bot().status(BOT_ID);
      assert.equal(state.state, "failed", name);
      assert.ok(state.state === "failed" && state.code === code, `${name} → ${code}`);
    });
  }
});

test("status: a meeting the provider does not know is failed/internal_error", async () => {
  await withFetch([{ method: "GET", url: `${BASE}/meetings/4211`, response: { status: 404, json: { detail: "Meeting not found" } } }], async () => {
    assert.deepEqual(await bot().status(BOT_ID), {
      state: "failed",
      code: "internal_error",
      detail: "the provider has no record of this meeting",
    });
  });
});

test("status: 401 and 403 fail the session as internal_error with an operator detail, instead of retrying every scan", async () => {
  for (const status of [401, 403]) {
    await withFetch([{ method: "GET", url: `${BASE}/meetings/4211`, response: { status, json: fixture("vexa", "error-401") } }], async (mock) => {
      assert.deepEqual(await bot().status(BOT_ID), {
        state: "failed",
        code: "internal_error",
        detail: `provider refused the credentials (${status})`,
      });
      assert.equal(mock.calls.length, 1);
    });
  }
});

test("status: 429 and 5xx are retryable BotErrors that do not carry the provider's message", async () => {
  for (const [status, body] of [[429, fixture("vexa", "error-429")], [502, { detail: "Bad Gateway" }]] as const) {
    await withFetch([{ method: "GET", url: `${BASE}/meetings/4211`, response: { status, json: body } }], async () => {
      const err = await rejection(bot().status(BOT_ID));
      assert.ok(err instanceof BotError, `status ${status}`);
      assert.equal(err.retryable, true);
      assert.equal(err.failureCode, "internal_error");
      assert.equal(err.message, `vexa status ${status}`);
    });
  }
});

test("status: a transport timeout is a retryable BotError, not the raw TimeoutError", { timeout: 5_000 }, async () => {
  await withFetch([{ method: "GET", url: `${BASE}/meetings/4211`, response: { delayMs: 20, timeout: "TimeoutError" } }], async () => {
    const err = await rejection(bot().status(BOT_ID));
    assert.ok(err instanceof BotError);
    assert.equal(err.retryable, true);
    assert.equal(err.message, "provider unreachable (timeout)");
  });
});

test("status: a success that is not a meeting object is a retryable BotError, not 'joining'", async () => {
  await withFetch([{ method: "GET", url: `${BASE}/meetings/4211`, response: { text: "<html>maintenance</html>" } }], async () => {
    const err = await rejection(bot().status(BOT_ID));
    assert.ok(err instanceof BotError);
    assert.equal(err.retryable, true);
  });
});

test("transcript, participants and fetchRecording treat 401 as a non-retryable credentials failure, never as no data", async () => {
  const refused = { status: 401, json: fixture("vexa", "error-401") };
  const reads: [string, string, () => Promise<unknown>][] = [
    ["transcript", `${BASE}/transcripts/by-id/4211`, () => bot().transcript(BOT_ID)],
    ["participants", `${BASE}/meetings/google_meet/abc-defg-hij/participants`, () => bot().participants(BOT_ID)],
    ["fetchRecording", `${BASE}/meetings/4211`, () => bot().fetchRecording(BOT_ID)],
  ];
  for (const [label, url, read] of reads) {
    await withFetch([{ method: "GET", url, response: refused }], async (mock) => {
      const err = await rejection(read());
      assert.ok(err instanceof BotError, label);
      assert.equal(err.retryable, false, label);
      assert.equal(err.failureCode, "internal_error", label);
      assert.equal(err.message, "provider refused the credentials (401)", label);
      assert.equal(mock.calls.length, 1, `${label}: no fallback request after a refused key`);
    });
  }
});

test("transcript and participants: 5xx and timeouts are retryable BotErrors", { timeout: 5_000 }, async () => {
  for (const response of [{ status: 503, json: { detail: "Service Unavailable" } }, { timeout: "TimeoutError" as const }]) {
    await withFetch(
      [
        { method: "GET", url: `${BASE}/transcripts/by-id/4211`, response },
        { method: "GET", url: `${BASE}/meetings/google_meet/abc-defg-hij/participants`, response },
      ],
      async () => {
        for (const err of [await rejection(bot().transcript(BOT_ID)), await rejection(bot().participants(BOT_ID))]) {
          assert.ok(err instanceof BotError);
          assert.equal(err.retryable, true);
        }
      },
    );
  }
});

// ---------------------------------------------------------------------------
// transcript and participants
// ---------------------------------------------------------------------------

test("transcript reads /transcripts/by-id/{id}: later revisions win, blanks drop, unknown speakers stay null", async () => {
  await withFetch(
    [{ method: "GET", url: `${BASE}/transcripts/by-id/4211`, response: { json: fixture("vexa", "transcript") } }],
    async (mock) => {
      assert.deepEqual(await bot().transcript(BOT_ID), {
        startedAt: "2026-09-12T08:01:12.000000",
        endedAt: "2026-09-12T08:47:55.000000",
        segments: [
          { start_ms: 0, end_ms: 3800, text: "תודה שהצטרפתם, נתחיל בסקירה", speaker: "דנה כהן", confidence: 0.93, language: "he" },
          { start_ms: 4000, end_ms: 7800, text: "המספרים של הרבעון נראים טוב", speaker: "יוסי לוי", confidence: 0.88, language: "he" },
          // An empty speaker is unresolved, never guessed; confidence is clamped to 0..1.
          { start_ms: 8000, end_ms: 11800, text: "אשלח סיכום אחרי הפגישה", speaker: null, confidence: 1, language: "he" },
        ],
      });
      assert.equal(mock.calls[0].headers["x-api-key"], "test-key");
    },
  );
});

test("transcript falls back to /transcripts/{platform}/{native id}, and two 404s are an empty transcript", async () => {
  await withFetch(
    [
      { method: "GET", url: `${BASE}/transcripts/by-id/4211`, response: { status: 404, json: { detail: "Not found" } } },
      { method: "GET", url: `${BASE}/transcripts/google_meet/abc-defg-hij`, response: { status: 404, json: { detail: "Not found" } } },
    ],
    async (mock) => {
      assert.deepEqual(await bot().transcript(BOT_ID), { segments: [], startedAt: null, endedAt: null });
      assert.deepEqual(
        mock.calls.map((c) => c.url),
        [`${BASE}/transcripts/by-id/4211`, `${BASE}/transcripts/google_meet/abc-defg-hij`],
      );
    },
  );
});

test("transcript: the hosted API's Unix-second times become offsets from the meeting start that fit an int", async () => {
  // The shape api.cloud.vexa.ai returned for a live Meet (2026-09-17): start/end
  // in Unix seconds, with the same instant as absolute_start_time beside them.
  const hosted = {
    status: "active",
    start_time: "2026-09-17T16:04:00.111609Z",
    end_time: null,
    segments: [
      {
        start: 1789661131.653,
        end: 1789661142.661,
        text: "and the second one",
        speaker: "Aiden Lee",
        language: "en",
        segment_id: "ch-0:11:1789661131653",
        absolute_start_time: "2026-09-17T16:05:31.653000Z",
      },
      {
        start: 1789661093.442,
        end: 1789661097.282,
        text: "first words",
        speaker: "Aiden Lee",
        language: "en",
        segment_id: "ch-0:1:1789661093442",
        absolute_start_time: "2026-09-17T16:04:53.442000Z",
      },
    ],
  };
  await withFetch(
    [{ method: "GET", url: `${BASE}/transcripts/by-id/4211`, response: { json: hosted } }],
    async () => {
      const { segments } = await bot().transcript(BOT_ID);
      assert.deepEqual(
        segments.map((s) => [s.start_ms, s.end_ms]),
        [
          [53331, 57171],
          [91542, 102550],
        ],
      );
      for (const s of segments) assert.ok(s.end_ms <= 2_147_483_647);
    },
  );
});

test("transcript: Unix-second times without a meeting start are offsets from the earliest segment", async () => {
  const hosted = {
    start_time: null,
    segments: [
      { start: 1789661100.5, end: 1789661102, text: "later", segment_id: "b" },
      { start: 1789661093.5, end: 1789661097, text: "earlier", segment_id: "a" },
    ],
  };
  await withFetch(
    [{ method: "GET", url: `${BASE}/transcripts/by-id/4211`, response: { json: hosted } }],
    async () => {
      const { segments } = await bot().transcript(BOT_ID);
      assert.deepEqual(
        segments.map((s) => [s.start_ms, s.end_ms]),
        [
          [0, 3500],
          [7000, 8500],
        ],
      );
    },
  );
});

test("participants maps names, lower-cased valid emails, source and response; drops entries with neither", async () => {
  await withFetch(
    [{ method: "GET", url: `${BASE}/meetings/google_meet/abc-defg-hij/participants`, response: { json: fixture("vexa", "participants") } }],
    async () => {
      assert.deepEqual(await bot().participants(BOT_ID), [
        { name: "דנה כהן", email: "dana.cohen@example.com", source: "invite", response: "accepted" },
        { name: "יוסי לוי", email: null, source: "speaker", response: null },
        { name: "", email: "guest@example.org", source: "invite", response: "tentative" },
      ]);
    },
  );
});

// ---------------------------------------------------------------------------
// recordings
// ---------------------------------------------------------------------------

function completedMeeting(): Meeting {
  return fixture<Meeting>("vexa", "meeting-completed");
}

test("fetchRecording follows meeting → master → signed URL, and never sends the API key off Vexa's origin", async () => {
  await withFetch(
    [
      { method: "GET", url: `${BASE}/meetings/4211`, response: { json: completedMeeting() } },
      { method: "GET", url: `${BASE}/recordings/88/master?type=audio`, response: { json: fixture("vexa", "recording-master") } },
      {
        method: "GET",
        url: "https://vexa-recordings.s3.eu-central-1.amazonaws.com/recordings/17/88/master.webm",
        response: { body: MEDIA, headers: { "content-type": "binary/octet-stream" } },
      },
    ],
    async (mock) => {
      const result = await bot().fetchRecording(BOT_ID);
      // The storage content-type is generic, so the mime comes from the file extension.
      assert.deepEqual(result, { state: "ready", body: MEDIA, mime: "audio/webm", recordingId: "88" });
      assert.equal(mock.calls.length, 3);
      assert.equal(mock.calls[1].headers["x-api-key"], "test-key");
      assert.equal(mock.calls[2].headers["x-api-key"], undefined, "no key to a third-party origin");
    },
  );
});

test("fetchRecording sends the API key when the master URL is on Vexa's own origin", async () => {
  const master = { recording_id: 88, type: "audio", url: "/recordings/88/master/raw" };
  await withFetch(
    [
      { method: "GET", url: `${BASE}/meetings/4211`, response: { json: completedMeeting() } },
      { method: "GET", url: `${BASE}/recordings/88/master?type=audio`, response: { json: master } },
      { method: "GET", url: `${BASE}/recordings/88/master/raw`, response: { body: MEDIA, headers: { "content-type": "audio/webm" } } },
    ],
    async (mock) => {
      const result = await bot().fetchRecording(BOT_ID);
      assert.equal(result.state, "ready");
      assert.equal(mock.calls[2].headers["x-api-key"], "test-key");
    },
  );
});

test("without a master, fetchRecording downloads a media file, audio first", async () => {
  await withFetch(
    [
      { method: "GET", url: `${BASE}/meetings/4211`, response: { json: completedMeeting() } },
      { method: "GET", url: `${BASE}/recordings/88/master?type=audio`, response: { status: 404, json: { detail: "Master audio not available" } } },
      {
        method: "GET",
        url: `${BASE}/recordings/88/media/6/raw`,
        response: { body: MEDIA, headers: { "content-type": "audio/webm; codecs=opus" } },
      },
    ],
    async (mock) => {
      assert.deepEqual(await bot().fetchRecording(BOT_ID), { state: "ready", body: MEDIA, mime: "audio/webm", recordingId: "88" });
      assert.equal(mock.calls[2].url, `${BASE}/recordings/88/media/6/raw`, "media file 6 (audio) before 5 (video)");
    },
  );
});

test("a recording still being produced is pending, not none", async () => {
  const meeting = completedMeeting();
  meeting.data.recordings![0].status = "in_progress";
  await withFetch([{ method: "GET", url: `${BASE}/meetings/4211`, response: { json: meeting } }], async (mock) => {
    assert.deepEqual(await bot().fetchRecording(BOT_ID), { state: "pending", detail: "in_progress" });
    assert.equal(mock.calls.length, 1);
  });
});

test("no recording on the meeting, the transcript or the recordings list is none", async () => {
  const meeting = completedMeeting();
  delete meeting.data.recordings;
  await withFetch(
    [
      { method: "GET", url: `${BASE}/meetings/4211`, response: { json: meeting } },
      { method: "GET", url: `${BASE}/transcripts/by-id/4211`, response: { json: fixture("vexa", "transcript") } },
      { method: "GET", url: `${BASE}/recordings?meeting_id=4211`, response: { json: { recordings: [] } } },
    ],
    async (mock) => {
      assert.deepEqual(await bot().fetchRecording(BOT_ID), { state: "none" });
      assert.equal(mock.calls.length, 3);
    },
  );
});

// ---------------------------------------------------------------------------
// leave and announce
// ---------------------------------------------------------------------------

test("leave sends DELETE /bots/{platform}/{native id}; already-gone is fine, other failures only warn", async (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  const cases: [string, { status?: number; json?: unknown; timeout?: true }, boolean][] = [
    ["202", { status: 202, json: { message: "Stop request accepted" } }, false],
    ["404", { status: 404, json: { detail: "Not found" } }, false],
    ["409", { status: 409, json: { detail: "Already stopping" } }, false],
    ["500", { status: 500, json: { detail: "Internal Server Error" } }, true],
    ["timeout", { timeout: true }, true],
  ];
  for (const [label, response, warns] of cases) {
    const before = warn.mock.callCount();
    await withFetch([{ method: "DELETE", url: `${BASE}/bots/google_meet/abc-defg-hij`, response }], async (mock) => {
      await bot().leave(BOT_ID);
      assert.equal(mock.calls.length, 1, label);
      assert.equal(mock.calls[0].headers["x-api-key"], "test-key");
    });
    assert.equal(warn.mock.callCount() - before, warns ? 1 : 0, label);
  }
});

test("with chat disabled, announce reports unsupported without calling the provider", async () => {
  await withFetch([], async (mock) => {
    assert.equal(bot().supportsAnnounce, false);
    assert.deepEqual(await bot().announce(BOT_ID, "הפגישה מוקלטת"), { sent: false, reason: "unsupported" });
    assert.equal(mock.calls.length, 0);
  });
});
