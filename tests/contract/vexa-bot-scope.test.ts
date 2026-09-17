/**
 * Contract: a hosted Bot-scoped Vexa key on its own is not a working bot
 * configuration, and the deployment says so before any bot is created.
 *
 * That key can create a bot but cannot read the meeting it starts, so every
 * bot it launched was stopped about a second later (vexa-bot-keys.test.ts has
 * the chain). capabilities().bots is what POST /sessions/dispatch and the
 * calendar sweep both check first; false turns that into a clear 503 "not
 * configured" instead of a bot joining someone's call and vanishing.
 */
// Configuration before the modules read it — must stay the first import.
import "./env/vexa-bot-scope";
import { test } from "node:test";
import assert from "node:assert/strict";
import { capabilities } from "../../src/lib/server/env";

test("a vxa_bot_ key without VEXA_TRANSCRIPTION_API_KEY leaves meeting bots unconfigured", () => {
  assert.equal(capabilities().bots, false);
});
