import { mkdir, readFile, readdir, rename, stat, writeFile } from "node:fs/promises";
import path from "node:path";

export const ID = /^[0-9A-HJKMNP-TV-Z]{26}$/;
export const TERMINAL = new Set(["done", "failed"]);
export class RequestError extends Error {
  constructor(status, code) { super(code); this.status = status; this.code = code; }
}

export function validateInput(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new RequestError(400, "invalid_request");
  let url;
  try { url = new URL(value.joinUrl); } catch { throw new RequestError(400, "invalid_join_url"); }
  if (url.protocol !== "https:" || url.hostname !== "meet.google.com" || url.port || url.username || url.password || !/^\/[a-z]{3}-[a-z]{4}-[a-z]{3}$/.test(url.pathname)) {
    throw new RequestError(400, "invalid_join_url");
  }
  if (typeof value.displayName !== "string" || !value.displayName.trim() || value.displayName.length > 100 || /[\r\n\x00-\x1f]/.test(value.displayName)) throw new RequestError(400, "invalid_display_name");
  if (typeof value.recordVideo !== "boolean") throw new RequestError(400, "invalid_recording_mode");
  if (value.joinMessage != null && (typeof value.joinMessage !== "string" || value.joinMessage.length > 4000)) throw new RequestError(400, "invalid_message");
  return { joinUrl: `${url.origin}${url.pathname}`, displayName: value.displayName.trim(), recordVideo: value.recordVideo, joinMessage: value.joinMessage || null };
}

export function publicJob(job) {
  return {
    id: job.id, state: job.state, startedAt: job.startedAt || null, endedAt: job.endedAt || null,
    errorCode: job.errorCode || null, captureMode: "browser_view",
    joinMessageConfigured: !!job.joinMessage, announcementSent: !!job.announcementSent,
    participants: job.participants || [], recording: job.recording || { state: "pending" },
  };
}

export class JobStore {
  constructor(root) { this.root = path.resolve(root); this.jobs = new Map(); this.writes = new Map(); }
  directory(id) {
    if (!ID.test(id)) throw new RequestError(400, "invalid_id");
    return path.join(this.root, id);
  }
  get(id) { this.directory(id); const job = this.jobs.get(id); if (!job) throw new RequestError(404, "bot_not_found"); return job; }
  async save(job) {
    const previous = this.writes.get(job.id) || Promise.resolve();
    const snapshot = JSON.stringify(job);
    const write = previous.catch(() => {}).then(() => this.write(job.id, snapshot));
    this.writes.set(job.id, write);
    try { await write; this.jobs.set(job.id, job); }
    finally { if (this.writes.get(job.id) === write) this.writes.delete(job.id); }
  }
  async write(id, snapshot) {
    const dir = this.directory(id);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const tmp = path.join(dir, "job.json.tmp");
    await writeFile(tmp, snapshot, { mode: 0o600 });
    await rename(tmp, path.join(dir, "job.json"));
  }
  async load() {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    for (const id of await readdir(this.root)) {
      if (!ID.test(id)) continue;
      let raw;
      try { raw = await readFile(path.join(this.directory(id), "job.json"), "utf8"); }
      catch (err) { if (err.code === "ENOENT") continue; throw err; }
      const job = JSON.parse(raw);
      if (job.id !== id) throw new Error("Invalid persisted recorder job");
      this.jobs.set(id, job);
    }
  }
  async recordingFile(job) {
    const file = path.join(this.directory(job.id), job.recordVideo ? "recording.mp4" : "recording.m4a");
    const info = await stat(file);
    if (!info.isFile() || !info.size) throw new Error("Recording missing");
    return { file, bytes: info.size, mime: job.recordVideo ? "video/mp4" : "audio/mp4" };
  }
}
