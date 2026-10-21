import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createReadStream, statSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import ffmpegStatic from "ffmpeg-static";
import { isNearDigitalSilence, probe, processForIngest, processForIngestAt, transcoderAvailable } from "../../src/lib/server/media";

/** A PCM WAV built in memory: `seconds` of a 440 Hz tone, 16-bit mono. */
function wav(seconds: number, sampleRate = 16_000): Buffer {
  const samples = Math.round(seconds * sampleRate);
  const data = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) {
    data.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 8000), i * 2);
  }
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16); // PCM chunk size
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28); // byte rate
  header.writeUInt16LE(2, 32); // block align
  header.writeUInt16LE(16, 34); // bits per sample
  header.write("data", 36);
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

const skip = transcoderAvailable() ? false : "ffmpeg-static / ffprobe-static binaries are not present";

test("silent bot audio with tiny codec clicks is rejected before gain", { skip }, async () => {
  const audio = wav(3);
  audio.fill(0, 44);
  // Reproduces the live Teams fixture: near-zero mean with a small peak that
  // escaped the old peak-only test, then received 25 dB of amplification.
  audio.writeInt16LE(11, 44 + 16_000 * 2);
  assert.equal(await isNearDigitalSilence(audio), true);
  await assert.rejects(() => processForIngest(audio, { allowVideo: false }),
    (err: unknown) => err instanceof Error && "code" in err && err.code === "media_empty");
});

test("quiet continuous audio remains eligible for gain", { skip }, async () => {
  const audio = wav(3);
  for (let i = 44; i < audio.length; i += 2) {
    audio.writeInt16LE(Math.round(audio.readInt16LE(i) / 800), i);
  }
  assert.equal(await isNearDigitalSilence(audio), false);
  const result = await processForIngest(audio, { allowVideo: false });
  assert.ok((result.probe.gainAppliedDb ?? 0) > 0);
});

test("a short audible phrase surrounded by silence is preserved", { skip }, async () => {
  const audio = wav(10);
  audio.fill(0, 44, 44 + 16_000 * 2 * 4);
  audio.fill(0, 44 + 16_000 * 2 * 5);
  assert.equal(await isNearDigitalSilence(audio), false);
  const result = await processForIngest(audio, { allowVideo: false });
  assert.equal(result.probe.durationSeconds, 10);
});

test("probe measures a generated recording rather than trusting a declared duration", { skip }, async () => {
  const result = await probe(wav(3));
  assert.equal(result.durationSeconds, 3);
  assert.equal(result.hasAudio, true);
  assert.equal(result.hasVideo, false);
  assert.equal(result.sampleRate, 16_000);
  assert.equal(result.channels, 1);
});

test("probe refuses bytes that are not media", { skip }, async () => {
  await assert.rejects(() => probe(Buffer.from("definitely not a recording")));
});

/** A short test-pattern video with a tone: MP4 with the given video codec, or a WebM (VP8 + Opus) when named .webm. */
async function video(dir: string, name: string, codec: "libx264" | "mpeg4" | "libvpx"): Promise<string> {
  const out = path.join(dir, name);
  const audio = name.endsWith(".webm") ? ["-c:a", "libopus"] : ["-c:a", "aac", "-movflags", "+faststart"];
  const result = spawnSync(ffmpegStatic as unknown as string, [
    "-hide_banner", "-loglevel", "error", "-y",
    "-f", "lavfi", "-i", "testsrc=size=640x360:rate=15:duration=3",
    "-f", "lavfi", "-i", "sine=frequency=440:duration=3",
    "-c:v", codec, "-pix_fmt", "yuv420p", ...audio, "-shortest", out,
  ]);
  if (result.status !== 0) throw new Error(`could not build the fixture: ${result.stderr.toString().slice(-300)}`);
  return out;
}

test("a browser-ready bot video is not re-encoded: ffmpeg reads it where it is stored and only the audio is made", { skip }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wiss-media-test-"));
  try {
    const file = await video(dir, "meeting.mp4", "libx264");
    const result = await processForIngestAt(file, { allowVideo: true });
    assert.equal(result.probe.durationSeconds, 3);
    assert.equal(result.probe.videoCodec, "h264");
    assert.equal(result.probe.videoHeight, 360);
    assert.deepEqual(result.playback, { source: true, mime: "video/mp4", ext: "mp4" });
    assert.equal(result.canonical.mime, "audio/flac");
    assert.ok(result.canonical.body.length > 1000);

    // Without the video entitlement, the playback copy is audio, encoded.
    const audioOnly = await processForIngestAt(file, { allowVideo: false });
    assert.ok(!("source" in audioOnly.playback));
    assert.equal(audioOnly.playback.mime, "audio/mp4");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a bot's WebM video (VP8 + Opus) is not re-encoded either, read from storage or from memory", { skip }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wiss-media-test-"));
  try {
    const file = await video(dir, "meeting.webm", "libvpx");
    const result = await processForIngestAt(file, { allowVideo: true });
    assert.equal(result.probe.videoCodec, "vp8");
    assert.equal(result.probe.audioCodec, "opus");
    assert.deepEqual(result.playback, { source: true, mime: "video/webm", ext: "webm" });
    assert.equal(result.canonical.mime, "audio/flac");
    assert.ok(result.canonical.body.length > 1000);

    const held = await processForIngest(await readFile(file), { allowVideo: true });
    assert.deepEqual(held.playback, { source: true, mime: "video/webm", ext: "webm" });

    // Without the video entitlement, the playback copy is audio, encoded.
    const audioOnly = await processForIngest(await readFile(file), { allowVideo: false });
    assert.ok(!("source" in audioOnly.playback));
    assert.equal(audioOnly.playback.mime, "audio/mp4");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a video browsers cannot play as it is still gets a playback copy encoded", { skip }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wiss-media-test-"));
  try {
    const file = await video(dir, "legacy.mp4", "mpeg4");
    const result = await processForIngestAt(file, { allowVideo: true });
    assert.equal(result.probe.videoCodec, "mpeg4");
    assert.ok(!("source" in result.playback));
    assert.equal(result.playback.mime, "video/mp4");
    assert.ok(result.playback.body.length > 1000);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("ffmpeg reads a recording over HTTP, as it does a signed storage URL", { skip }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wiss-media-test-"));
  const file = await video(dir, "meeting.mp4", "libx264");
  const size = statSync(file).size;
  // Range requests, as object storage answers them: ffprobe and ffmpeg seek.
  const server = http.createServer((req, res) => {
    const range = /bytes=(\d+)-(\d*)/.exec(req.headers.range ?? "");
    const start = range ? Number(range[1]) : 0;
    const end = range && range[2] ? Number(range[2]) : size - 1;
    res.writeHead(range ? 206 : 200, {
      "content-type": "video/mp4", "accept-ranges": "bytes", "content-length": String(end - start + 1),
      ...(range ? { "content-range": `bytes ${start}-${end}/${size}` } : {}),
    });
    createReadStream(file, { start, end }).pipe(res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/object/sign/media-raw/meeting.mp4?token=t`;
    const result = await processForIngestAt(url, { allowVideo: true });
    assert.equal(result.probe.durationSeconds, 3);
    assert.deepEqual(result.playback, { source: true, mime: "video/mp4", ext: "mp4" });
    assert.ok(result.canonical.body.length > 1000);
  } finally {
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
});
