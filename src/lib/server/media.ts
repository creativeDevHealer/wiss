import "server-only";
import { spawn } from "node:child_process";
import { createWriteStream, existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeWebReadableStream } from "node:stream/web";
import ffmpegStatic from "ffmpeg-static";
import ffprobeStatic from "ffprobe-static";

/**
 * Media probing and transcoding. §6.1, §8.4, §8.5
 *
 * The one place the system shells out to ffmpeg. Everything that needs to know
 * what a recording really is — its true duration for billing, whether it has a
 * video track, the canonical 16 kHz mono FLAC the recogniser reads, the
 * compressed copy the player streams, a clip, the silences to skip — asks here.
 *
 * Why a transcoder is load-bearing, not a nicety:
 *   - §8.4: quota is held against the *probed* duration. Trusting a client's
 *     declared duration for billing is an abuse vector, and MediaRecorder WebM
 *     carries no duration header at all.
 *   - Recognisers cap request size (OpenAI: 25 MB). A two-hour meeting only
 *     fits once it is mono, 16 kHz and split into windows.
 *   - FR-CAP-031: MP4/MOV uploads are accepted by extracting the audio track.
 *
 * Binaries come from ffmpeg-static / ffprobe-static so a deploy does not depend
 * on the host having ffmpeg; FFMPEG_PATH / FFPROBE_PATH override both.
 * Buffers go through a private temp directory that is always removed.
 */

const FFMPEG =
  process.env.FFMPEG_PATH?.trim() || (ffmpegStatic as unknown as string | null) || "ffmpeg";
const FFPROBE =
  process.env.FFPROBE_PATH?.trim() || (ffprobeStatic as { path?: string } | undefined)?.path || "ffprobe";

export type MediaErrorCode = "media_unreadable" | "media_empty" | "transcoder_missing";

export class MediaError extends Error {
  readonly code: MediaErrorCode;
  constructor(code: MediaErrorCode, message: string) {
    super(message);
    this.name = "MediaError";
    this.code = code;
  }
}

/** Whether a transcoder binary is present. `/health` reports it. */
export function transcoderAvailable(): boolean {
  return FFMPEG === "ffmpeg" ? true : existsSync(FFMPEG);
}

function run(
  bin: string,
  args: string[],
  timeoutMs = 30 * 60_000,
): Promise<{ stdout: Buffer; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { windowsHide: true });
    const out: Buffer[] = [];
    let err = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new MediaError("media_unreadable", `${path.basename(bin)} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    child.stdout.on("data", (d: Buffer) => out.push(d));
    // ffmpeg writes progress and silencedetect output to stderr; keep the tail.
    child.stderr.on("data", (d: Buffer) => {
      err += d.toString();
      if (err.length > 200_000) err = err.slice(-100_000);
    });
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(new MediaError("transcoder_missing", `${bin}: ${e.message}`));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve({ stdout: Buffer.concat(out), stderr: err });
      else reject(new MediaError("media_unreadable", `${path.basename(bin)} exited ${code}: ${err.slice(-600)}`));
    });
  });
}

async function withTemp<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wiss-media-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

async function withInput<T>(media: Buffer, fn: (input: string, dir: string) => Promise<T>): Promise<T> {
  if (media.length === 0) throw new MediaError("media_empty", "zero-length media");
  return withTemp(async (dir) => {
    const input = path.join(dir, "input");
    await writeFile(input, media);
    return fn(input, dir);
  });
}

const QUIET = ["-hide_banner", "-loglevel", "error", "-nostdin", "-y"];

// ---------------------------------------------------------------------------
// Probe
// ---------------------------------------------------------------------------
export interface MediaProbe {
  durationSeconds: number;
  hasAudio: boolean;
  hasVideo: boolean;
  container: string | null;
  audioCodec: string | null;
  sampleRate: number | null;
  channels: number | null;
  /** The first real video stream's codec and height, when there is one. */
  videoCodec?: string | null;
  videoHeight?: number | null;
  /** Measured while encoding the ASR copy (processForIngest only). dBFS. */
  meanVolumeDb?: number | null;
  peakVolumeDb?: number | null;
  /** How much the ASR copy was lifted, 0 when it was loud enough. */
  gainAppliedDb?: number;
}

/**
 * Quiet recordings, and what is done about them.
 *
 * A bot in a meeting where everyone is far from their microphone produces
 * audio at around -45 dBFS. A recogniser given that does not return less: it
 * returns invented words at near-zero confidence ("Aiden'ssey Student Custody"
 * for "can you hear me"). Lifting the peaks to just under full scale is the
 * cheapest thing that helps, and peak gain — unlike loudnorm — cannot pump the
 * noise floor up and down between phrases.
 */
const QUIET_PEAK_DB = -12;
const TARGET_PEAK_DB = -3;
const MAX_GAIN_DB = 25;

/**
 * ffmpeg's volumedetect writes its summary to stderr, at -loglevel info:
 * "[Parsed_volumedetect_0 @ …] mean_volume: -47.3 dB".
 */
function parseVolume(stderr: string): { meanDb: number | null; peakDb: number | null } {
  const value = (label: string): number | null => {
    for (const line of stderr.split("\n")) {
      const at = line.indexOf(`${label}:`);
      if (at === -1) continue;
      const n = Number.parseFloat(line.slice(at + label.length + 1));
      if (Number.isFinite(n)) return n;
    }
    return null;
  };
  return { meanDb: value("mean_volume"), peakDb: value("max_volume") };
}

function nearDigitalSilence({ meanDb, peakDb }: ReturnType<typeof parseVolume>): boolean {
  // Tiny codec clicks can peak above the quantisation floor even when the
  // rest of a recording is digital silence. Both limits must hold so a quiet
  // voice, or a short audible phrase in a long meeting, is not rejected.
  return peakDb !== null && (peakDb <= -85 ||
    (meanDb !== null && meanDb <= -85 && peakDb <= -65));
}

async function probePath(file: string): Promise<MediaProbe> {
  const { stdout } = await run(FFPROBE, [
    "-v", "error", "-print_format", "json", "-show_format", "-show_streams", file,
  ]);
  let json: {
    format?: { duration?: string; format_name?: string };
    streams?: { codec_type?: string; codec_name?: string; sample_rate?: string; channels?: number; height?: number; duration?: string; disposition?: { attached_pic?: number } }[];
  };
  try {
    json = JSON.parse(stdout.toString("utf8"));
  } catch {
    throw new MediaError("media_unreadable", "ffprobe returned no JSON");
  }
  const streams = json.streams ?? [];
  const audio = streams.find((s) => s.codec_type === "audio");
  // Cover art in an MP3/M4A is a "video" stream; it is not a recording.
  const video = streams.find((s) => s.codec_type === "video" && !s.disposition?.attached_pic);

  let duration = Number(json.format?.duration ?? NaN);
  if (!Number.isFinite(duration)) {
    duration = Math.max(0, ...streams.map((s) => Number(s.duration ?? NaN)).filter(Number.isFinite));
  }
  if (!Number.isFinite(duration) || duration <= 0) {
    // MediaRecorder WebM has no duration in its header. Decoding is the only
    // honest measurement; it reads the whole file once, at decode speed.
    duration = await decodeDuration(file);
  }

  return {
    durationSeconds: Math.max(0, Math.round(duration)),
    hasAudio: !!audio,
    hasVideo: !!video,
    container: json.format?.format_name ?? null,
    audioCodec: audio?.codec_name ?? null,
    sampleRate: audio?.sample_rate ? Number(audio.sample_rate) : null,
    channels: audio?.channels ?? null,
    videoCodec: video?.codec_name ?? null,
    videoHeight: typeof video?.height === "number" ? video.height : null,
  };
}

async function decodeDuration(file: string): Promise<number> {
  const { stderr } = await run(FFMPEG, ["-hide_banner", "-nostdin", "-i", file, "-vn", "-f", "null", "-"]).catch(
    (err: MediaError) => ({ stderr: err.message }),
  );
  const times = [...stderr.matchAll(/time=(\d+):(\d+):(\d+(?:\.\d+)?)/g)];
  const last = times.at(-1);
  if (!last) return 0;
  return Number(last[1]) * 3600 + Number(last[2]) * 60 + Number(last[3]);
}

/**
 * What the recording really is. Throws `media_unreadable` when the container
 * cannot be read at all; returns `hasAudio: false` for a video with no sound.
 */
export async function probe(media: Buffer): Promise<MediaProbe> {
  return withInput(media, (input) => probePath(input));
}

// ---------------------------------------------------------------------------
// Transcodes
// ---------------------------------------------------------------------------
export interface Encoded {
  body: Buffer;
  mime: string;
  ext: string;
}

/** §6.1 media-canonical: mono, 16 kHz, 16-bit PCM in FLAC. What ASR reads. */
export async function toCanonical(media: Buffer): Promise<Encoded> {
  return withInput(media, async (input, dir) => {
    const out = path.join(dir, "canonical.flac");
    await run(FFMPEG, [...QUIET, "-i", input, "-vn", "-ac", "1", "-ar", "16000", "-sample_fmt", "s16", "-c:a", "flac", out]);
    return { body: await readFile(out), mime: "audio/flac", ext: "flac" };
  });
}

/**
 * §6.1 media-playback: what the workspace player streams. AAC in MP4 with the
 * index at the front, so seeking works over byte ranges without a full download.
 * Video is kept (downscaled to ≤720p) when the capture had it. FR-MTG-010
 */
export async function toPlayback(media: Buffer, options: { video: boolean }): Promise<Encoded> {
  return withInput(media, async (input, dir) => {
    if (options.video) {
      const out = path.join(dir, "playback.mp4");
      await run(FFMPEG, [
        ...QUIET, "-i", input,
        "-c:v", "libx264", "-preset", "veryfast", "-crf", "28",
        "-vf", "scale='min(1280,iw)':-2", "-pix_fmt", "yuv420p",
        "-c:a", "aac", "-b:a", "96k", "-movflags", "+faststart", out,
      ]);
      return { body: await readFile(out), mime: "video/mp4", ext: "mp4" };
    }
    const out = path.join(dir, "playback.m4a");
    await run(FFMPEG, [...QUIET, "-i", input, "-vn", "-ac", "1", "-c:a", "aac", "-b:a", "64k", "-movflags", "+faststart", out]);
    return { body: await readFile(out), mime: "audio/mp4", ext: "m4a" };
  });
}

export interface AsrChunk extends Encoded {
  /** Where this chunk starts on the recording's clock. */
  offsetMs: number;
  durationMs: number;
}

/**
 * Where to cut a recording into windows. Pure, so it can be checked on its own.
 *
 * Each cut lands in the middle of the silence nearest its target, within
 * `toleranceSeconds`; where there is none, at the target itself. A cut inside a
 * silence costs nothing, while a cut through a word loses it from both windows —
 * which is why the plain fixed-length split was not good enough on its own.
 * Returns the start of each window, beginning with 0.
 */
export function planChunkBoundaries(
  durationSeconds: number,
  silences: { start_ms: number; end_ms: number }[],
  targetSeconds: number,
  toleranceSeconds = Math.min(60, targetSeconds / 4),
): number[] {
  const starts = [0];
  if (durationSeconds <= 0) return starts;
  const mids = silences
    .map((s) => (s.start_ms + s.end_ms) / 2000)
    .filter((m) => m > 0 && m < durationSeconds)
    .sort((a, b) => a - b);
  let cursor = 0;
  while (durationSeconds - cursor > targetSeconds + Math.min(5, targetSeconds / 10)) {
    const target = cursor + targetSeconds;
    let best: number | null = null;
    for (const m of mids) {
      if (m <= cursor + targetSeconds / 2) continue;
      if (Math.abs(m - target) > toleranceSeconds) continue;
      if (best === null || Math.abs(m - target) < Math.abs(best - target)) best = m;
    }
    const cut = best ?? target;
    starts.push(Math.round(cut * 1000) / 1000);
    cursor = cut;
  }
  return starts;
}

/**
 * Splits a recording into recogniser-sized windows. Each is mono 16 kHz MP3 at
 * 48 kbps — about 3.6 MB per ten minutes, well under OpenAI's 25 MB cap — or
 * FLAC for providers without a size cap. Offsets are exact because each window
 * is cut with an input seek, not a segment muxer that snaps to frames.
 *
 * `splitAtSilence` moves each cut into the nearest pause (planChunkBoundaries),
 * at the cost of one extra decode pass to find the pauses.
 *
 * `overlapSeconds` lets a caller give each window a little context from the
 * previous one; the caller is responsible for de-duplicating the overlap.
 */
export async function toAsrChunks(
  media: Buffer,
  options: { maxChunkSeconds?: number; overlapSeconds?: number; format?: "mp3" | "flac"; splitAtSilence?: boolean } = {},
): Promise<AsrChunk[]> {
  const chunkSeconds = Math.max(30, options.maxChunkSeconds ?? 600);
  const overlap = Math.max(0, Math.min(options.overlapSeconds ?? 0, chunkSeconds / 4));
  const format = options.format ?? "mp3";
  return withInput(media, async (input, dir) => {
    const { durationSeconds, hasAudio } = await probePath(input);
    if (!hasAudio || durationSeconds <= 0) throw new MediaError("media_empty", "no decodable audio");

    let starts: number[];
    if (options.splitAtSilence && durationSeconds > chunkSeconds) {
      const silences = await silencesOnPath(input, -35, 0.4).catch(() => []);
      starts = planChunkBoundaries(durationSeconds, silences, chunkSeconds);
    } else {
      starts = [];
      for (let s = 0; s < durationSeconds; s += chunkSeconds) starts.push(s);
    }

    const chunks: AsrChunk[] = [];
    for (let i = 0; i < starts.length; i++) {
      const from = Math.max(0, starts[i] - (i === 0 ? 0 : overlap));
      const end = i + 1 < starts.length ? starts[i + 1] : durationSeconds;
      const length = end - from;
      if (length <= 0.2) continue;
      const out = path.join(dir, `chunk-${i}.${format}`);
      const codec = format === "mp3" ? ["-c:a", "libmp3lame", "-b:a", "48k"] : ["-c:a", "flac", "-sample_fmt", "s16"];
      await run(FFMPEG, [...QUIET, "-ss", String(from), "-t", String(length), "-i", input, "-vn", "-ac", "1", "-ar", "16000", ...codec, out]);
      chunks.push({
        body: await readFile(out),
        mime: format === "mp3" ? "audio/mpeg" : "audio/flac",
        ext: format,
        offsetMs: Math.round(from * 1000),
        durationMs: Math.round(length * 1000),
      });
    }
    return chunks;
  });
}

/**
 * Everything ingest needs from one recording, from one temporary copy. §8.5
 *
 * Probe, the canonical FLAC the recogniser reads, and the playback copy — video
 * kept only when the capture has a real video track *and* the caller allows it
 * (the plan's `video` entitlement). Writing a 500 MB upload to disk once rather
 * than three times is the point of doing it together.
 */
export async function processForIngest(
  media: Buffer,
  options: { allowVideo: boolean },
): Promise<{ probe: MediaProbe; canonical: Encoded; playback: Encoded | SourcePlayback }> {
  return withInput(media, (input, dir) => ingestInput(input, dir, options));
}

/** The playback copy is the source itself: the caller copies it in storage. */
export interface SourcePlayback {
  source: true;
  mime: "video/mp4" | "video/webm";
  ext: "mp4" | "webm";
}

/**
 * A video browsers already play as it is, no taller than 1080p: H.264 with AAC
 * or MP3 sound in MP4 (Attendee: 720p H.264, index first), or VP8/VP9 with
 * Opus or Vorbis sound in WebM (Skribby). Re-encoding either gains nothing but
 * time: 34 minutes of 720p does not re-encode inside the job runner's four
 * minutes, and a meeting that cannot finish ingest gets no transcript at all.
 */
export function browserReady(info: MediaProbe): SourcePlayback | null {
  const height = info.videoHeight ?? 0;
  if (height <= 0 || height > 1080) return null;
  const container = info.container ?? "";
  if (/(^|,)mp4(,|$)/.test(container) && info.videoCodec === "h264" && (info.audioCodec === "aac" || info.audioCodec === "mp3")) {
    return { source: true, mime: "video/mp4", ext: "mp4" };
  }
  // ffprobe names Matroska and WebM alike; the codecs are what make it WebM.
  if (/(^|,)webm(,|$)/.test(container) && (info.videoCodec === "vp8" || info.videoCodec === "vp9") &&
      (info.audioCodec === "opus" || info.audioCodec === "vorbis")) {
    return { source: true, mime: "video/webm", ext: "webm" };
  }
  return null;
}

/** ffmpeg input options for a URL: ride out a dropped connection mid-read. */
function inputOptions(input: string): string[] {
  return /^https?:\/\//.test(input) ? ["-reconnect", "1", "-reconnect_delay_max", "5"] : [];
}

/**
 * processForIngest for a recording too large to hold: ffmpeg reads it where it
 * is stored (a signed URL or, for the local driver, the file), only the small
 * outputs touch this process, and a browser-ready video is not re-encoded
 * (`playback` is then a SourcePlayback). If this ffmpeg build cannot read
 * HTTPS, the object is streamed to a temporary file first.
 */
export async function processForIngestAt(
  location: string,
  options: { allowVideo: boolean },
): Promise<{ probe: MediaProbe; canonical: Encoded; playback: Encoded | SourcePlayback }> {
  return withTemp(async (dir) => {
    try {
      return await ingestInput(location, dir, options);
    } catch (err) {
      const unreadableUrl = /^https?:\/\//.test(location) && err instanceof MediaError &&
        /protocol not found|https.*(not|unsupported)|not on whitelist/i.test(err.message);
      if (!unreadableUrl) throw err;
      const res = await fetch(location, { signal: AbortSignal.timeout(200_000) });
      if (!res.ok || !res.body) throw new MediaError("media_unreadable", `media download ${res.status}`);
      const file = path.join(dir, "input");
      await pipeline(Readable.fromWeb(res.body as NodeWebReadableStream<Uint8Array>), createWriteStream(file));
      return ingestInput(file, dir, options);
    }
  });
}

async function ingestInput(
  input: string,
  dir: string,
  options: { allowVideo: boolean },
): Promise<{ probe: MediaProbe; canonical: Encoded; playback: Encoded | SourcePlayback }> {
  {
    const info = await probePath(input);
    if (!info.hasAudio || info.durationSeconds <= 0) {
      throw new MediaError("media_empty", info.hasAudio ? "zero-duration audio" : "no audio track");
    }

    // The ASR copy, and how loud it is: volumedetect rides the same pass.
    const canonicalOut = path.join(dir, "canonical.flac");
    const encodeCanonical = (filters: string) =>
      run(FFMPEG, [
        "-hide_banner", "-nostdin", "-y", "-loglevel", "info",
        ...inputOptions(input), "-i", input, "-vn", "-ac", "1", "-ar", "16000", "-sample_fmt", "s16",
        "-af", filters, "-c:a", "flac", canonicalOut,
      ]);
    const { stderr } = await encodeCanonical("volumedetect");
    const { meanDb, peakDb } = parseVolume(stderr);
    // Do this before gain: amplifying the noise floor by 25 dB makes silent
    // bot audio look audible to the later ASR guard and produces invented text.
    if (nearDigitalSilence({ meanDb, peakDb })) {
      throw new MediaError("media_empty", "recording contains no audible audio (near digital silence)");
    }
    let gainAppliedDb = 0;
    if (peakDb !== null && peakDb < QUIET_PEAK_DB) {
      gainAppliedDb = Math.min(TARGET_PEAK_DB - peakDb, MAX_GAIN_DB);
      await encodeCanonical(`volume=${gainAppliedDb.toFixed(1)}dB`);
    }

    const video = options.allowVideo && info.hasVideo;
    const probe = { ...info, hasVideo: info.hasVideo, meanVolumeDb: meanDb, peakVolumeDb: peakDb, gainAppliedDb };
    const canonical: Encoded = { body: await readFile(canonicalOut), mime: "audio/flac", ext: "flac" };
    const ready = video ? browserReady(info) : null;
    if (ready) return { probe, canonical, playback: ready };

    const playbackOut = path.join(dir, video ? "playback.mp4" : "playback.m4a");
    if (video) {
      await run(FFMPEG, [
        ...QUIET, ...inputOptions(input), "-i", input,
        "-c:v", "libx264", "-preset", "veryfast", "-crf", "28",
        "-vf", "scale='min(1280,iw)':-2", "-pix_fmt", "yuv420p",
        "-c:a", "aac", "-b:a", "96k", "-movflags", "+faststart", playbackOut,
      ]);
    } else {
      await run(FFMPEG, [...QUIET, ...inputOptions(input), "-i", input, "-vn", "-ac", "1", "-c:a", "aac", "-b:a", "64k", "-movflags", "+faststart", playbackOut]);
    }

    return {
      probe,
      canonical,
      playback: video
        ? { body: await readFile(playbackOut), mime: "video/mp4", ext: "mp4" }
        : { body: await readFile(playbackOut), mime: "audio/mp4", ext: "m4a" },
    };
  }
}

/**
 * Stretches of a stored recording as recogniser audio (mono 16 kHz FLAC), for
 * the operator bake-off. ffmpeg reads the object where it is stored (a signed
 * URL, or the local driver's file) and seeks to each window, so a long meeting
 * is never held whole; a build that cannot read HTTPS gets a temporary copy,
 * as processForIngestAt does.
 */
export async function extractWindowsAt(
  location: string,
  windows: { start_ms: number; end_ms: number }[],
): Promise<Encoded[]> {
  return withTemp(async (dir) => {
    const cut = async (input: string) => {
      const out: Encoded[] = [];
      for (let i = 0; i < windows.length; i++) {
        const from = Math.max(0, windows[i].start_ms) / 1000;
        const length = Math.max(0.5, (windows[i].end_ms - windows[i].start_ms) / 1000);
        const file = path.join(dir, `window-${i}.flac`);
        await run(FFMPEG, [
          ...QUIET, ...inputOptions(input), "-ss", String(from), "-t", String(length), "-i", input,
          "-vn", "-ac", "1", "-ar", "16000", "-sample_fmt", "s16", "-c:a", "flac", file,
        ], 5 * 60_000);
        out.push({ body: await readFile(file), mime: "audio/flac", ext: "flac" });
      }
      return out;
    };
    try {
      return await cut(location);
    } catch (err) {
      const unreadableUrl = /^https?:\/\//.test(location) && err instanceof MediaError &&
        /protocol not found|https.*(not|unsupported)|not on whitelist/i.test(err.message);
      if (!unreadableUrl) throw err;
      const res = await fetch(location, { signal: AbortSignal.timeout(200_000) });
      if (!res.ok || !res.body) throw new MediaError("media_unreadable", `media download ${res.status}`);
      const file = path.join(dir, "input");
      await pipeline(Readable.fromWeb(res.body as NodeWebReadableStream<Uint8Array>), createWriteStream(file));
      return cut(file);
    }
  });
}

/** FR-MTG-007: a real excerpt of the media, not a range over the full recording. */
export async function extractClip(
  media: Buffer,
  startMs: number,
  endMs: number,
  options: { video: boolean },
): Promise<Encoded> {
  const start = Math.max(0, startMs) / 1000;
  const length = Math.max(0.5, (endMs - startMs) / 1000);
  return withInput(media, async (input, dir) => {
    if (options.video) {
      const out = path.join(dir, "clip.mp4");
      await run(FFMPEG, [
        ...QUIET, "-ss", String(start), "-t", String(length), "-i", input,
        "-c:v", "libx264", "-preset", "veryfast", "-crf", "26", "-pix_fmt", "yuv420p",
        "-c:a", "aac", "-b:a", "96k", "-movflags", "+faststart", out,
      ]);
      return { body: await readFile(out), mime: "video/mp4", ext: "mp4" };
    }
    const out = path.join(dir, "clip.m4a");
    await run(FFMPEG, [...QUIET, "-ss", String(start), "-t", String(length), "-i", input, "-vn", "-c:a", "aac", "-b:a", "96k", "-movflags", "+faststart", out]);
    return { body: await readFile(out), mime: "audio/mp4", ext: "m4a" };
  });
}

/**
 * FR-MTG-002 skip-silence: stretches quieter than `noiseDb` for at least
 * `minSeconds`, on the recording's clock.
 */
export async function detectSilences(
  media: Buffer,
  options: { noiseDb?: number; minSeconds?: number } = {},
): Promise<{ start_ms: number; end_ms: number }[]> {
  const noise = options.noiseDb ?? -35;
  const min = options.minSeconds ?? 1.5;
  return withInput(media, (input) => silencesOnPath(input, noise, min));
}

/** Reject only an entirely near-digital-silent file, not pauses or quiet speech. */
export async function isNearDigitalSilence(media: Buffer): Promise<boolean> {
  return withInput(media, async (input) => {
    const { stderr } = await run(FFMPEG, [
      "-hide_banner", "-nostdin", "-i", input, "-vn", "-af", "volumedetect", "-f", "null", "-",
    ]);
    return nearDigitalSilence(parseVolume(stderr));
  });
}

/** silencedetect over a file already on disk — shared by skip-silence and chunk planning. */
async function silencesOnPath(
  input: string,
  noiseDb: number,
  minSeconds: number,
): Promise<{ start_ms: number; end_ms: number }[]> {
  const { stderr } = await run(FFMPEG, [
    "-hide_banner", "-nostdin", "-i", input, "-vn", "-af", `silencedetect=noise=${noiseDb}dB:d=${minSeconds}`, "-f", "null", "-",
  ]);
  const out: { start_ms: number; end_ms: number }[] = [];
  let open: number | null = null;
  for (const line of stderr.split(/\r?\n/)) {
    const s = line.match(/silence_start:\s*(-?\d+(?:\.\d+)?)/);
    if (s) open = Math.max(0, Number(s[1]));
    const e = line.match(/silence_end:\s*(\d+(?:\.\d+)?)/);
    if (e && open !== null) {
      out.push({ start_ms: Math.round(open * 1000), end_ms: Math.round(Number(e[1]) * 1000) });
      open = null;
    }
  }
  return out;
}
