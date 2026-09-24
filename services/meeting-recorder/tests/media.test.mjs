import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createRequire } from "node:module";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { captureArgs, finalizeMedia } from "../media.mjs";

const exec = promisify(execFile);
const require = createRequire(import.meta.url);
const ffmpeg = process.platform === "win32" ? require("ffmpeg-static") : "ffmpeg";
const ffprobe = process.platform === "win32" ? require("ffprobe-static").path : "ffprobe";

test("capture reads X11 and PulseAudio, not page screenshots or synthetic participant tiles", () => {
  const args = captureArgs("/data/test", true);
  assert.ok(args.includes("x11grab"));
  assert.ok(args.includes("pulse"));
  assert.ok(args.includes("meeting.monitor"));
  assert.ok(args.includes("1280x720"));
  assert.equal(captureArgs("/data/test", false).includes("x11grab"), false);
});

for (const video of [true, false]) test(`real segmented ${video ? "video" : "audio"} survives finalization with an invalid tail`, async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "wiss-recorder-media-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (let index = 0; index < 2; index++) {
    await exec(ffmpeg, ["-v", "error", "-y", ...(video ? ["-f", "lavfi", "-i", "testsrc2=size=320x180:rate=25"] : []), "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000", "-t", "1", ...(video ? ["-c:v", "libx264", "-pix_fmt", "yuv420p"] : []), "-c:a", "aac", path.join(dir, `part-00000${index}.mkv`)]);
  }
  await writeFile(path.join(dir, "part-000002.mkv"), "interrupted header");
  const output = await finalizeMedia(dir, video, { ffmpeg, ffprobe });
  assert.equal(output, video ? "recording.mp4" : "recording.m4a");
  const probe = JSON.parse((await exec(ffprobe, ["-v", "error", "-show_format", "-show_streams", "-of", "json", path.join(dir, output)])).stdout);
  assert.ok(Number(probe.format.duration) >= 2 && Number(probe.format.duration) < 2.5);
  assert.ok(probe.streams.some(s => s.codec_type === "audio"));
  assert.equal(probe.streams.some(s => s.codec_type === "video"), video);
  await exec(ffmpeg, ["-v", "error", "-i", path.join(dir, output), "-f", "null", "-"]);
});
