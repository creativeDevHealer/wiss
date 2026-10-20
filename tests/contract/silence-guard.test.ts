import "./env/transcribe-attribution";
import { test } from "node:test";
import assert from "node:assert/strict";
import { isNearDigitalSilence } from "../../src/lib/server/media";

function wav(amplitude: number, onlyTail = false) {
  const rate = 16000, count = rate * 2;
  const body = Buffer.alloc(44 + count * 2);
  body.write("RIFF"); body.writeUInt32LE(body.length - 8, 4); body.write("WAVEfmt ", 8);
  body.writeUInt32LE(16, 16); body.writeUInt16LE(1, 20); body.writeUInt16LE(1, 22);
  body.writeUInt32LE(rate, 24); body.writeUInt32LE(rate * 2, 28);
  body.writeUInt16LE(2, 32); body.writeUInt16LE(16, 34);
  body.write("data", 36); body.writeUInt32LE(count * 2, 40);
  for (let i = onlyTail ? count - 800 : 0; i < count; i++) {
    body.writeInt16LE(Math.round(amplitude * Math.sin(2 * Math.PI * 440 * i / rate)), 44 + 2 * i);
  }
  return body;
}

test("digital silence is rejected before producing a transcript", async () => {
  assert.equal(await isNearDigitalSilence(wav(0)), true);
});
test("very quiet audio is retained", async () => {
  assert.equal(await isNearDigitalSilence(wav(8)), false);
});
test("a brief audible passage after a long silence is retained", async () => {
  assert.equal(await isNearDigitalSilence(wav(3000, true)), false);
});
