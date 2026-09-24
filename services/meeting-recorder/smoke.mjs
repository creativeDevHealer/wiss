import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { openBrowser } from "./browser.mjs";
import { startCapture, finalizeMedia } from "./media.mjs";
import { inspectMeeting } from "./google-meet.mjs";

// Isolated display/audio plumbing test. This is not evidence of Meet admission.
const dir = process.env.SMOKE_DIR || "/tmp/recorder-smoke";
await mkdir(dir, { recursive: true });
const exec = promisify(execFile);
const { browser, page } = await openBrowser();
let capture;
try {
  await page.setContent('<button aria-label="Leave call">Leave</button><button aria-label="Show everyone">2</button><div data-participant-id="p1" data-participant-name="Aiden Lee"></div><div data-participant-id="self" data-is-local-participant="true" data-participant-name="Wiss"></div><div>You were removed. Verify you are human.</div>');
  const status = await inspectMeeting(page, "Wiss");
  assert.equal(status.inMeeting, true);
  assert.equal(status.ended, false);
  assert.equal(status.challenge, false);
  assert.equal(status.count, 2);
  assert.deepEqual(status.participants, [{ id: "p1", name: "Aiden Lee" }]);
  await page.setContent('<button aria-label="Leave call">Leave</button><button aria-label="Show everyone">People</button>');
  assert.equal((await inspectMeeting(page, "Wiss")).count, null);
  await page.setContent('<html><body style="margin:0;background:#13786b;color:white;font:40px sans-serif"><div style="position:absolute;top:40%;left:35%">Camera-off test tile</div><div id="marker" style="position:absolute;top:80%;width:100px;height:70px;background:#e97938"></div></body></html>');
  await page.evaluate(() => {
    const ctx = new AudioContext();
    const oscillator = ctx.createOscillator();
    const gain = ctx.createGain();
    gain.gain.value = 0.1;
    oscillator.connect(gain).connect(ctx.destination);
    oscillator.start();
    ctx.resume();
    let x = 0;
    setInterval(() => { document.getElementById("marker").style.left = `${(x += 20) % 1100}px`; }, 100);
  });
  capture = await startCapture(dir, true);
  await new Promise(resolve => setTimeout(resolve, 5000));
  assert.ok(capture.healthy());
  await capture.stop();
  capture = null;
  await page.screenshot({ path: path.join(dir, "browser.png") });
  const file = path.join(dir, await finalizeMedia(dir, true));
  const probe = JSON.parse((await exec("ffprobe", ["-v", "error", "-show_format", "-show_streams", "-of", "json", file])).stdout);
  const video = probe.streams.find(s => s.codec_type === "video");
  assert.equal(video.width, 1280);
  assert.equal(video.height, 720);
  assert.ok(probe.streams.some(s => s.codec_type === "audio"));
  assert.ok(Number(probe.format.duration) >= 4);
  const frame = async seconds => (await exec("ffmpeg", ["-v", "error", "-ss", String(seconds), "-i", file, "-frames:v", "1", "-vf", "scale=160:90", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"], { encoding: "buffer", maxBuffer: 1024 ** 2 })).stdout;
  const a = await frame(1), b = await frame(3);
  assert.equal(a.length, 160 * 90 * 3);
  const topPixel = (2 * 160 + 80) * 3;
  assert.ok(a[topPixel + 1] > a[topPixel] + 40, "Browser controls are visible above the captured page");
  let colored = 0, changed = 0;
  for (let i = 0; i < a.length; i += 3) {
    if (a[i + 1] > a[i] + 40) colored++;
    if (Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]) > 80) changed++;
  }
  assert.ok(colored > 8000, `Captured display is not the test page: ${colored}`);
  assert.ok(changed > 30, `Video did not move: ${changed}`);
  const audio = await exec("ffmpeg", ["-hide_banner", "-i", file, "-vn", "-af", "volumedetect", "-f", "null", "-"]);
  const volume = Number(audio.stderr.match(/mean_volume: ([-\d.]+) dB/)?.[1]);
  assert.ok(Number.isFinite(volume) && volume > -45, `System audio was silent: ${volume}`);
  await exec("ffmpeg", ["-v", "error", "-y", "-ss", "1", "-i", file, "-frames:v", "1", path.join(dir, "recorded.png")]);
  console.log(JSON.stringify({ result: "passed", width: video.width, height: video.height, duration: Number(probe.format.duration), coloredPixels: colored, movingPixels: changed, audioMeanDb: volume }));
} finally { await capture?.stop(); await browser.close(); }
