"use client";

import { api, ApiError } from "@/lib/store";
import { ackChunk } from "@/lib/recordingStore";

/**
 * Incremental upload of a browser recording. FR-CAP-024, §8.3
 *
 * Each chunk goes to storage on its own, at (session, sequence), through a
 * signed PUT URL from POST /sessions/:id/chunks. A chunk is acknowledged —
 * dropped from IndexedDB and from memory — only when storage has it. Failures
 * are retried with backoff; going offline pauses the queue and coming back
 * online resumes it. A duplicate upload (a retry after a lost response) lands
 * on the same key, and storage saying "already exists" counts as success.
 *
 * `flush()` resolves when everything handed to the uploader is stored, which is
 * what the stop button waits for before it closes the recording.
 */

export interface UploadProgress {
  uploaded: number;
  pending: number;
  /** Consecutive failures; above zero the page says uploads are being retried. */
  failing: number;
  /** The server refused further chunks (the recording was closed or cancelled). */
  closed: boolean;
}

interface Signed {
  seq: number;
  upload_url: string;
  upload_headers: Record<string, string>;
}

const BATCH = 10;

export class ChunkUploader {
  private readonly sessionId: string;
  private readonly mime: string;
  private readonly onProgress?: (p: UploadProgress) => void;
  private readonly queue = new Map<number, Blob>();
  private uploaded = 0;
  private failing = 0;
  private closed = false;
  private running = false;
  private stopped = false;
  private waiters: (() => void)[] = [];
  private readonly onOnline = () => this.kick();

  constructor(options: { sessionId: string; mime: string; onProgress?: (p: UploadProgress) => void }) {
    this.sessionId = options.sessionId;
    this.mime = options.mime.split(";")[0].trim() || "audio/webm";
    this.onProgress = options.onProgress;
    if (typeof window !== "undefined") window.addEventListener("online", this.onOnline);
  }

  /** Hands a chunk to the uploader. It should already be in IndexedDB where that is possible. */
  enqueue(seq: number, blob: Blob): void {
    if (this.stopped || blob.size === 0) return;
    this.queue.set(seq, blob);
    this.report();
    this.kick();
  }

  get pending(): number {
    return this.queue.size;
  }

  /** Resolves true when the queue is empty, false on timeout or when the server closed the recording. */
  flush(timeoutMs = 120_000): Promise<boolean> {
    if (this.queue.size === 0) return Promise.resolve(!this.closed);
    this.kick();
    return new Promise((resolve) => {
      const timer = window.setTimeout(() => {
        this.waiters = this.waiters.filter((w) => w !== wake);
        resolve(false);
      }, timeoutMs);
      const wake = () => {
        window.clearTimeout(timer);
        resolve(!this.closed && this.queue.size === 0);
      };
      this.waiters.push(wake);
    });
  }

  dispose(): void {
    this.stopped = true;
    if (typeof window !== "undefined") window.removeEventListener("online", this.onOnline);
    this.wakeAll();
  }

  private report() {
    this.onProgress?.({ uploaded: this.uploaded, pending: this.queue.size, failing: this.failing, closed: this.closed });
  }

  private wakeAll() {
    const waiters = this.waiters;
    this.waiters = [];
    for (const w of waiters) w();
  }

  private kick() {
    if (this.running || this.stopped || this.closed) return;
    this.running = true;
    void this.loop().finally(() => {
      this.running = false;
      if (this.queue.size === 0 || this.closed) this.wakeAll();
    });
  }

  private async loop(): Promise<void> {
    while (!this.stopped && !this.closed && this.queue.size > 0) {
      if (typeof navigator !== "undefined" && navigator.onLine === false) return; // "online" resumes it
      const seqs = [...this.queue.keys()].sort((a, b) => a - b).slice(0, BATCH);
      let signed: Signed[];
      try {
        const res = await api<{ data: Signed[] }>(`/sessions/${this.sessionId}/chunks`, {
          method: "POST",
          json: { seqs, mime: this.mime },
        });
        signed = res.data;
      } catch (err) {
        if (err instanceof ApiError && (err.status === 409 || err.status === 403 || err.status === 404)) {
          // The recording is no longer open for audio; nothing more will be accepted.
          this.closed = true;
          this.report();
          return;
        }
        await this.backoff();
        continue;
      }

      for (const target of signed) {
        const blob = this.queue.get(target.seq);
        if (!blob) continue;
        const ok = await this.put(target, blob);
        if (!ok) {
          await this.backoff();
          break; // re-sign: the failure may have been an expired URL
        }
        this.queue.delete(target.seq);
        this.uploaded++;
        this.failing = 0;
        await ackChunk(this.sessionId, target.seq);
        this.report();
      }
    }
  }

  private async put(target: Signed, blob: Blob): Promise<boolean> {
    try {
      const res = await fetch(target.upload_url, { method: "PUT", headers: target.upload_headers, body: blob });
      if (res.ok) return true;
      // A retry after a lost response: the object is already there.
      if (res.status === 409) return true;
      if (res.status === 400) {
        const text = await res.text().catch(() => "");
        if (/duplicate|already exists|409/i.test(text)) return true;
      }
      return false;
    } catch {
      return false;
    }
  }

  private async backoff() {
    this.failing++;
    this.report();
    const delay = Math.min(30_000, 1000 * 2 ** Math.min(this.failing - 1, 5));
    await new Promise((r) => setTimeout(r, delay));
  }
}
