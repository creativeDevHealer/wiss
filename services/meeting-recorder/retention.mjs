import { readdir, unlink } from "node:fs/promises";
import path from "node:path";
import { TERMINAL } from "./store.mjs";

const MEDIA = /^(?:part-\d{6}\.mkv|(?:finalizing-)?recording\.(?:mp4|m4a)|segments\.txt)$/;
export async function pruneMedia(store, retentionHours, at = Date.now()) {
  for (const job of store.jobs.values()) {
    const ended = Date.parse(job.endedAt || "");
    if (!TERMINAL.has(job.state) || !Number.isFinite(ended) || at - ended < retentionHours * 3600000) continue;
    const dir = store.directory(job.id);
    for (const file of await readdir(dir)) {
      if (MEDIA.test(file)) await unlink(path.join(dir, file)).catch(err => { if (err.code !== "ENOENT") throw err; });
    }
    if (job.recording?.state !== "none") {
      job.recording = { state: "none", expired: true };
      await store.save(job);
    }
  }
}
