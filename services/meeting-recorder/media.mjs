import { spawn, execFile } from "node:child_process";
import { readdir, writeFile, rename } from "node:fs/promises";
import { promisify } from "node:util";
import path from "node:path";

const exec = promisify(execFile);
export function captureArgs(dir, video, { display = ":99", audio = "meeting.monitor" } = {}) {
  return ["-hide_banner", "-loglevel", "warning", "-y",
    ...(video ? ["-thread_queue_size", "1024", "-f", "x11grab", "-draw_mouse", "0", "-framerate", "25", "-video_size", "1280x720", "-i", display] : []),
    "-thread_queue_size", "1024", "-f", "pulse", "-i", audio,
    ...(video ? ["-map", "0:v:0", "-map", "1:a:0", "-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-pix_fmt", "yuv420p", "-g", "50"] : ["-map", "0:a:0", "-vn"]),
    "-c:a", "aac", "-b:a", "128k", "-ar", "48000", "-af", "aresample=async=1:first_pts=0",
    "-f", "segment", "-segment_time", "60", "-reset_timestamps", "1", "-segment_format", "matroska", path.join(dir, "part-%06d.mkv")];
}

export async function startCapture(dir, video) {
  const child = spawn("ffmpeg", captureArgs(dir, video, { display: process.env.DISPLAY, audio: process.env.RECORDER_AUDIO_SOURCE || "meeting.monitor" }), { stdio: ["pipe", "ignore", "pipe"] });
  let exited = false;
  let failed = false;
  const done = new Promise(resolve => {
    child.once("error", () => { failed = true; exited = true; resolve(false); });
    child.once("exit", code => { failed = code !== 0; exited = true; resolve(!failed); });
  });
  child.stderr.on("data", () => {});
  // Detect immediate device/encoder failures before reporting capturing.
  await new Promise(resolve => setTimeout(resolve, 800));
  if (exited) throw new Error("capture_start_failed");
  return {
    healthy: () => !exited && !failed,
    async stop() {
      if (!exited) { child.stdin.on("error", () => {}); child.stdin.write("q\n"); }
      const timer = setTimeout(() => child.kill("SIGKILL"), 15000);
      try { return await done; } finally { clearTimeout(timer); }
    },
  };
}

/** Completed segments survive process/container crashes; an incomplete tail is not trusted. */
export async function finalizeMedia(dir, video, { ffmpeg = "ffmpeg", ffprobe = "ffprobe" } = {}) {
  const files = (await readdir(dir)).filter(f => /^part-\d{6}\.mkv$/.test(f)).sort();
  const usable = [];
  for (const file of files) {
    try {
      const probe = JSON.parse((await exec(ffprobe, ["-v", "error", "-show_format", "-show_streams", "-of", "json", path.join(dir, file)], { timeout: 15000 })).stdout);
      if (Number(probe.format?.duration) > 0 && probe.streams.some(s => s.codec_type === "audio") && (!video || probe.streams.some(s => s.codec_type === "video"))) usable.push(file);
      else break;
    } catch { break; }
  }
  if (!usable.length) return null;
  // Stop at the first invalid segment so the surviving recording remains contiguous.
  await writeFile(path.join(dir, "segments.txt"), usable.map(f => `file '${f}'`).join("\n") + "\n");
  const filename = video ? "recording.mp4" : "recording.m4a";
  const temp = path.join(dir, `finalizing-${filename}`);
  await exec(ffmpeg, ["-hide_banner", "-loglevel", "error", "-y", "-f", "concat", "-safe", "1", "-i", path.join(dir, "segments.txt"), "-c", "copy", "-movflags", "+faststart", temp], { timeout: 180000 });
  await rename(temp, path.join(dir, filename));
  return filename;
}
