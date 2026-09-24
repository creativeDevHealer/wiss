import { statfs } from "node:fs/promises";
import { openBrowser } from "./browser.mjs";
import { startCapture, finalizeMedia } from "./media.mjs";
import { inspectMeeting, joinMeeting, sendChat, setTiledLayout } from "./google-meet.mjs";
import { TERMINAL, RequestError } from "./store.mjs";

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const now = () => new Date().toISOString();
const ERROR_CODES = new Set(["not_admitted", "verification_required", "invalid_join_url", "join_timeout", "capture_start_failed", "capture_interrupted", "disk_space_low"]);

// An unreadable total is not evidence of an empty meeting.
export class EmptyMeetingTimer {
  constructor(seconds) { this.ms = seconds * 1000; this.since = null; }
  update(count, at = Date.now()) {
    if (count !== 1) { this.since = null; return false; }
    this.since ??= at;
    return at - this.since >= this.ms;
  }
}

export class RecorderRunner {
  constructor(store, config) { this.store = store; this.config = config; this.active = null; this.closing = false; }
  async checkCapacity() {
    if (this.closing || this.active) throw new RequestError(429, "recorder_busy");
    const disk = await statfs(this.store.root);
    if (disk.bavail * disk.bsize < this.config.minFreeBytes) throw new RequestError(503, "disk_space_low");
  }
  start(job) {
    const active = { job, page: null, chat: Promise.resolve() };
    this.active = active;
    active.done = this.run(active).catch(() => {
      console.error(JSON.stringify({ event: "recorder_failed", id: job.id }));
    }).finally(() => { if (this.active === active) this.active = null; });
  }
  async stop(job) {
    if (TERMINAL.has(job.state) || job.state === "processing") return;
    job.stopRequested = true;
    await this.store.save(job);
  }
  async announce(job, text) {
    const active = this.active;
    if (active?.job.id !== job.id || !active.page || job.state !== "capturing" || job.stopRequested) return false;
    const task = active.chat.catch(() => {}).then(() => sendChat(active.page, text));
    active.chat = task;
    return task;
  }
  async recover() {
    for (const job of this.store.jobs.values()) {
      if (TERMINAL.has(job.state)) continue;
      job.endedAt ||= job.updatedAt || now();
      job.errorCode = "recorder_restarted";
      await this.finalize(job);
    }
  }
  async finalize(job) {
    job.state = "processing";
    await this.store.save(job);
    try {
      // A crash after the atomic media rename needs no second transcode.
      let media = await this.store.recordingFile(job).catch(() => null);
      if (!media && await finalizeMedia(this.store.directory(job.id), job.recordVideo)) media = await this.store.recordingFile(job);
      job.recording = media ? { state: "ready", mime: media.mime, bytes: media.bytes } : { state: "none" };
      job.state = media ? "done" : "failed";
      if (!media) job.errorCode ||= "no_recording";
    } catch {
      job.state = "failed";
      job.errorCode = "finalization_failed";
      job.recording = { state: "none" };
    }
    await this.store.save(job);
  }
  async run(active) {
    const job = active.job;
    let browser, capture;
    const update = async patch => { Object.assign(job, patch, { updatedAt: now() }); await this.store.save(job); };
    try {
      const opened = await openBrowser();
      browser = opened.browser;
      active.page = opened.page;
      const page = active.page;
      if (!await joinMeeting(page, job, update, () => job.stopRequested, this.config.joinTimeoutSeconds)) return;
      job.startedAt = now();
      capture = await startCapture(this.store.directory(job.id), job.recordVideo);
      await update({ state: "capturing", startedAt: job.startedAt });
      await setTiledLayout(page);
      const empty = new EmptyMeetingTimer(this.config.emptyLeaveSeconds);
      const deadline = Date.now() + this.config.maxMeetingSeconds * 1000;
      let missingSince = null, chatAttempts = 0, chatRetryAt = 0, savedAt = 0;
      while (!job.stopRequested && Date.now() < deadline) {
        if (!capture.healthy()) throw new Error("capture_interrupted");
        const status = await inspectMeeting(page, job.displayName);
        if (!status.inMeeting) {
          if (status.ended || status.blocked) break;
          missingSince ??= Date.now();
          if (Date.now() - missingSince > 30000) throw new Error("capture_interrupted");
          empty.update(null);
        } else {
          missingSince = null;
          for (const p of status.participants) {
            if (!job.participants.some(previous => previous.id === p.id)) job.participants.push(p);
          }
          if (empty.update(status.count)) break;
          if (job.joinMessage && !job.announcementSent && chatAttempts < 3 && Date.now() >= chatRetryAt) {
            chatAttempts++;
            job.announcementSent = await this.announce(job, job.joinMessage);
            chatRetryAt = Date.now() + 15000;
          }
        }
        if (Date.now() - savedAt > 15000) {
          const disk = await statfs(this.store.root);
          if (disk.bavail * disk.bsize < this.config.minFreeBytes) throw new Error("disk_space_low");
          await update({});
          savedAt = Date.now();
        }
        await delay(1000);
      }
    } catch (err) {
      job.errorCode = ERROR_CODES.has(err.message) ? err.message : "recorder_error";
    } finally {
      job.endedAt = now();
      job.state = "processing";
      // Stop X11 capture before Chrome closes; otherwise a desktop tail enters the recording.
      if (capture) await capture.stop().catch(() => { job.errorCode ||= "capture_interrupted"; });
      await browser?.close().catch(() => {});
      active.page = null;
      await this.finalize(job);
      console.info(JSON.stringify({ event: "recorder_finished", id: job.id, state: job.state, errorCode: job.errorCode || null }));
    }
  }
  async shutdown() {
    this.closing = true;
    if (this.active) { await this.stop(this.active.job); await this.active.done; }
  }
}
