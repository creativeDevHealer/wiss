// Configuration before the modules read it — must stay the first import.
import "./env/bot-timers";
import { test } from "node:test";
import assert from "node:assert/strict";
import { env } from "../../src/lib/server/env";
import { DWELL, LOBBY_SECONDS } from "../../src/lib/server/sessions";

test("MeetStream's silence timer defaults to its documented ceiling of 1800 s of continuous silence", () => {
  assert.equal(env.meetstreamVoiceInactivitySeconds, 1800);
});

test("a bot waits two minutes in an emptied meeting by default", () => {
  assert.equal(env.botEmptyLeaveSeconds, 120);
});

test("the lobby dwell limits cover the join lead, the provider's lobby wait and two minutes", () => {
  assert.equal(LOBBY_SECONDS, 180 + 900 + 120);
  for (const status of ["joining", "waiting_room"] as const) assert.equal(DWELL[status]?.seconds, 1200, status);
});

test("a session may stay dispatching for five minutes while its dispatch retries", () => {
  assert.equal(DWELL.dispatching?.seconds, 300);
});

test("a worker downloads a bot recording of up to 800 MB by default", () => {
  assert.equal(env.recordingMaxBytes, 800 * 1024 * 1024);
});
