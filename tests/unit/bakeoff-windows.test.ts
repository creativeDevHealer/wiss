import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import ffmpegStatic from "ffmpeg-static";
import { pickWindows, textInWindow } from "../../src/lib/server/diagnostics/windows";
import { extractWindowsAt, probe, transcoderAvailable } from "../../src/lib/server/media";

const s = (start: number, end: number) => ({ start_ms: start * 1000, end_ms: end * 1000 });

/** Speech in 20 s turns with 2 s pauses, from `from` to `to` seconds. */
function talk(from: number, to: number): { start_ms: number; end_ms: number }[] {
  const out = [];
  for (let t = from; t + 20 <= to; t += 22) out.push(s(t, t + 20));
  return out;
}

test("windows start and end on utterance edges, near the asked length", () => {
  const utterances = talk(0, 1200);
  const windows = pickWindows(utterances, 1_200_000, 180_000, 3);
  assert.equal(windows.length, 3);
  for (const w of windows) {
    assert.ok(utterances.some((u) => u.start_ms === w.start_ms), "starts where an utterance starts");
    assert.ok(utterances.some((u) => u.end_ms === w.end_ms), "ends where an utterance ends");
    const length = w.end_ms - w.start_ms;
    assert.ok(length >= 144_000 && length <= 216_000, `length ${length} within a fifth of 180 s`);
    assert.ok(w.speech_ratio > 0.85);
  }
});

test("windows spread over the meeting, skip the first 30 s, and never overlap", () => {
  const windows = pickWindows(talk(0, 1800), 1_800_000, 180_000, 3);
  assert.equal(windows.length, 3);
  assert.ok(windows[0].start_ms >= 30_000, "the bot's join is left out");
  // One per third of the meeting.
  assert.ok(windows[0].start_ms < 600_000);
  assert.ok(windows[1].start_ms >= 600_000 && windows[1].start_ms < 1_200_000);
  assert.ok(windows[2].start_ms >= 1_200_000);
  for (let i = 1; i < windows.length; i++) assert.ok(windows[i].start_ms >= windows[i - 1].end_ms);
});

test("a region without speech gives way to the densest window elsewhere", () => {
  // Talk only in the first and last thirds; the middle is silent.
  const utterances = [...talk(0, 600), ...talk(1200, 1800)];
  const windows = pickWindows(utterances, 1_800_000, 120_000, 3);
  assert.equal(windows.length, 3);
  assert.ok(windows.every((w) => w.start_ms < 600_000 || w.start_ms >= 1_200_000), "no window in the silent middle");
  assert.ok(windows.every((w) => w.speech_ratio > 0.8));
});

test("denser stretches win within a region", () => {
  // Sparse talk (5 s in every 30 s) except one dense stretch at 300–500 s.
  const sparse = [];
  for (let t = 0; t < 600; t += 30) if (t < 300 || t >= 500) sparse.push(s(t, t + 5));
  const utterances = [...sparse, ...talk(300, 500)].sort((a, b) => a.start_ms - b.start_ms);
  const [w] = pickWindows(utterances, 600_000, 150_000, 1);
  assert.ok(w.start_ms >= 300_000 && w.start_ms < 360_000, `chose ${w.start_ms}`);
});

test("short meetings, no speech, or nothing asked for give no windows or fewer", () => {
  assert.deepEqual(pickWindows([], 600_000, 180_000, 3), []);
  assert.deepEqual(pickWindows(talk(0, 600), 600_000, 180_000, 0), []);
  // A 4-minute meeting holds one 3-minute window.
  const short = pickWindows(talk(0, 240), 240_000, 180_000, 3);
  assert.equal(short.length, 1);
  assert.ok(short[0].end_ms <= 240_000);
  // Too short for the lead to be skipped: talk only in the first 30 s is still found.
  const early = pickWindows(talk(0, 40), 40_000, 30_000, 1);
  assert.equal(early.length, 1);
  assert.equal(early[0].start_ms, 0);
});

test("textInWindow keeps whole segments inside and a proportional share of straddling ones", () => {
  const segments = [
    { ...s(0, 10), text: "אחת שתיים שלוש ארבע" },
    { ...s(10, 20), text: "חמש שש" },
    { ...s(20, 30), text: "שבע שמונה תשע עשר" },
    { ...s(40, 41), text: "מחוץ לחלון" },
  ];
  assert.equal(textInWindow(segments, 10_000, 20_000), "חמש שש");
  // The second half of the first, all of the second, the first half of the third.
  assert.equal(textInWindow(segments, 5_000, 25_000), "שלוש ארבע חמש שש שבע שמונה");
  assert.equal(textInWindow(segments, 31_000, 39_000), "");
  // A zero-length line counts when it starts inside.
  assert.equal(textInWindow([{ start_ms: 5000, end_ms: 5000, text: "כן" }], 0, 10_000), "כן");
});

/** A PCM WAV: `seconds` of a 440 Hz tone, 16-bit mono 16 kHz. */
function wav(seconds: number): Buffer {
  const rate = 16_000;
  const samples = Math.round(seconds * rate);
  const data = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) data.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 440 * i) / rate) * 8000), i * 2);
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

const canTranscode = transcoderAvailable() && !!ffmpegStatic && spawnSync(ffmpegStatic as unknown as string, ["-version"]).status === 0;

test("extractWindowsAt cuts each window from a stored file as 16 kHz mono FLAC", { skip: !canTranscode && "no ffmpeg" }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wiss-windows-"));
  try {
    const file = path.join(dir, "meeting.wav");
    await writeFile(file, wav(30));
    const cut = await extractWindowsAt(file, [s(2, 7), s(20, 29)]);
    assert.equal(cut.length, 2);
    const first = await probe(cut[0].body);
    const second = await probe(cut[1].body);
    assert.equal(cut[0].mime, "audio/flac");
    assert.equal(first.durationSeconds, 5);
    assert.equal(second.durationSeconds, 9);
    assert.equal(first.sampleRate, 16_000);
    assert.equal(first.channels, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
