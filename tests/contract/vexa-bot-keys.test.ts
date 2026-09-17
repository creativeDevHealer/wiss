/**
 * Contract: which of a hosted Vexa account's two scoped keys each call uses.
 *
 * The hosted dashboard issues a Bot key and a Transcription key, and each is
 * refused ("Insufficient scope for this endpoint") where the other belongs:
 * the Bot key on /meetings, the Transcription key on /bots/status. Sending
 * status reads on the Bot key 403'd every poll, failed the session, and
 * failSession then stopped the bot it had started — about a second after it
 * was created. These pin every call the adapter makes to the right key.
 *
 * vexa-bot.test.ts covers the single-key deployment (self-hosted or full
 * scope), where VEXA_API_KEY serves both.
 */
// Configuration before the modules read it — must stay the first import.
import "./env/vexa-bot-keys";
import { test } from "node:test";
import assert from "node:assert/strict";
import { bot } from "../../src/lib/server/adapters/bot";
import { capabilities } from "../../src/lib/server/env";
import { fixture, withFetch } from "./harness";

const BASE = "https://api.cloud.vexa.ai";
const BOT_ID = "vexa:4211:google_meet:abc-defg-hij";
const BOT_KEY = "vxa_bot_test-key";
const TRANSCRIPTION_KEY = "vxa_tx_test-key";
const MEET = {
  joinUrl: "https://meet.google.com/abc-defg-hij",
  displayName: "Wiss Notetaker (recording)",
  sessionId: "01J9ZK3M4N5P6Q7R8S9T0V1W2X",
  language: "he",
};

test("with both keys set, meeting bots are configured", () => {
  assert.equal(capabilities().bots, true);
});

test("dispatch — POST /bots — goes out on the Bot key", async () => {
  await withFetch([{ method: "POST", url: `${BASE}/bots`, response: { status: 201, json: fixture("vexa", "bot-created") } }], async (mock) => {
    await bot().dispatch(MEET);
    assert.equal(mock.calls[0].headers["x-api-key"], BOT_KEY);
  });
});

test("leave — DELETE /bots/{platform}/{native id} — goes out on the Bot key", async () => {
  await withFetch(
    [{ method: "DELETE", url: `${BASE}/bots/google_meet/abc-defg-hij`, response: { status: 202, json: {} } }],
    async (mock) => {
      await bot().leave(BOT_ID);
      assert.equal(mock.calls[0].headers["x-api-key"], BOT_KEY);
    },
  );
});

test("the in-meeting announcement — POST /bots/…/chat — goes out on the Bot key", async () => {
  await withFetch(
    [{ method: "POST", url: `${BASE}/bots/google_meet/abc-defg-hij/chat`, response: { status: 200, json: {} } }],
    async (mock) => {
      await bot().announce(BOT_ID, "Wiss is recording this meeting.");
      assert.equal(mock.calls[0].headers["x-api-key"], BOT_KEY);
    },
  );
});

test("status — GET /meetings/{id} — reads on the Transcription key, and a live meeting stays live", async () => {
  await withFetch([{ method: "GET", url: `${BASE}/meetings/4211`, response: { json: fixture("vexa", "meeting-active") } }], async (mock) => {
    const state = await bot().status(BOT_ID);
    assert.equal(state.state, "capturing", "the read succeeds, so the session is not failed and the bot not stopped");
    assert.equal(mock.calls[0].headers["x-api-key"], TRANSCRIPTION_KEY);
  });
});

test("transcript and participants read on the Transcription key", async () => {
  await withFetch(
    [
      { method: "GET", url: `${BASE}/transcripts/by-id/4211`, response: { json: fixture("vexa", "transcript") } },
      { method: "GET", url: `${BASE}/meetings/google_meet/abc-defg-hij/participants`, response: { json: fixture("vexa", "participants") } },
    ],
    async (mock) => {
      await bot().transcript(BOT_ID);
      await bot().participants(BOT_ID);
      assert.equal(mock.calls.length, 2);
      for (const call of mock.calls) assert.equal(call.headers["x-api-key"], TRANSCRIPTION_KEY, call.url);
    },
  );
});

test("a 409 adopting a live meeting lists /meetings on the Transcription key", async () => {
  await withFetch(
    [
      { method: "POST", url: `${BASE}/bots`, response: { status: 409, json: fixture("vexa", "conflict-409") } },
      { method: "GET", url: `${BASE}/meetings`, response: { json: fixture("vexa", "meetings-list") } },
    ],
    async (mock) => {
      await bot().dispatch(MEET);
      assert.equal(mock.calls[0].headers["x-api-key"], BOT_KEY, "the create");
      assert.equal(mock.calls[1].headers["x-api-key"], TRANSCRIPTION_KEY, "the list it adopts from");
    },
  );
});
