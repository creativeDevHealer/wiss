"use client";

/**
 * A durable local buffer for browser recordings. FR-CAP-024, §8.3
 *
 * Every chunk the recorder emits is written here, keyed (session, sequence),
 * *before* it is uploaded, and deleted only once storage has acknowledged it.
 * A crashed tab, a closed laptop or a dropped connection therefore loses at
 * most the chunk being written; the next visit to /record finds what was not
 * yet uploaded and finishes the upload into the same session.
 *
 * Storage can be refused — a private window, a full disk, a browser setting —
 * so every function here fails soft: the recording carries on and uploads
 * straight from memory, and simply is not recoverable after a crash. The page
 * says which of the two is happening.
 */

const DB_NAME = "wiss-recordings";
/** v2: chunks keyed by (sessionId, seq) so each is uploaded and acknowledged individually. */
const VERSION = 2;

export interface RecordingMeta {
  sessionId: string;
  startedAt: number;
  mime: string;
  durationSeconds: number;
  /** The next chunk number; also the chunk count once the recording stopped. */
  nextSeq: number;
  /** Set when the user pressed stop: the close only waits for the remaining uploads. */
  stoppedAt: number | null;
}

export interface StoredChunk {
  sessionId: string;
  seq: number;
  blob: Blob;
}

let opening: Promise<IDBDatabase> | null = null;

function open(): Promise<IDBDatabase> {
  opening ??= new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, VERSION);
    req.onupgradeneeded = (event) => {
      const db = req.result;
      const tx = req.transaction!;
      if (!db.objectStoreNames.contains("recordings")) db.createObjectStore("recordings", { keyPath: "sessionId" });
      if (!db.objectStoreNames.contains("pieces")) {
        db.createObjectStore("pieces", { keyPath: ["sessionId", "seq"] }).createIndex("bySession", "sessionId");
      }
      // v1 kept chunks without sequence numbers. Number them in stored order so
      // a recording interrupted before this version can still be recovered.
      if (event.oldVersion === 1 && db.objectStoreNames.contains("chunks")) {
        const old = tx.objectStore("chunks");
        const pieces = tx.objectStore("pieces");
        const recordings = tx.objectStore("recordings");
        const seqs = new Map<string, number>();
        const cursorReq = old.openCursor();
        cursorReq.onsuccess = () => {
          const cursor = cursorReq.result;
          if (!cursor) {
            for (const [sessionId, count] of seqs) {
              const metaReq = recordings.get(sessionId);
              metaReq.onsuccess = () => {
                const meta = metaReq.result as Partial<RecordingMeta> | undefined;
                if (meta) recordings.put({ ...meta, nextSeq: count, stoppedAt: meta.stoppedAt ?? null });
              };
            }
            db.deleteObjectStore("chunks");
            return;
          }
          const value = cursor.value as { sessionId: string; blob: Blob };
          const seq = seqs.get(value.sessionId) ?? 0;
          seqs.set(value.sessionId, seq + 1);
          pieces.put({ sessionId: value.sessionId, seq, blob: value.blob });
          cursor.continue();
        };
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => {
      opening = null;
      reject(req.error);
    };
  });
  return opening;
}

function done(t: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    t.oncomplete = () => resolve();
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  });
}

function result<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/** Starts a recording's record. Returns false when local storage is unavailable. */
export async function beginRecording(meta: { sessionId: string; startedAt: number; mime: string }): Promise<boolean> {
  try {
    const db = await open();
    const t = db.transaction("recordings", "readwrite");
    t.objectStore("recordings").put({ ...meta, durationSeconds: 0, nextSeq: 0, stoppedAt: null } satisfies RecordingMeta);
    await done(t);
    return true;
  } catch {
    return false;
  }
}

/** Writes one chunk before it is uploaded. Returns false when it could not be kept. */
export async function putChunk(sessionId: string, seq: number, blob: Blob, durationSeconds: number): Promise<boolean> {
  try {
    const db = await open();
    const t = db.transaction(["pieces", "recordings"], "readwrite");
    t.objectStore("pieces").put({ sessionId, seq, blob } satisfies StoredChunk);
    const recordings = t.objectStore("recordings");
    const meta = await result(recordings.get(sessionId) as IDBRequest<RecordingMeta | undefined>);
    if (meta) recordings.put({ ...meta, durationSeconds, nextSeq: Math.max(meta.nextSeq, seq + 1) });
    await done(t);
    return true;
  } catch {
    return false;
  }
}

/** Storage has the chunk: the local copy is no longer needed. */
export async function ackChunk(sessionId: string, seq: number): Promise<void> {
  try {
    const db = await open();
    const t = db.transaction("pieces", "readwrite");
    t.objectStore("pieces").delete([sessionId, seq]);
    await done(t);
  } catch {
    /* nothing to clean */
  }
}

/** Chunks not yet acknowledged, in order. */
export async function pendingChunks(sessionId: string): Promise<StoredChunk[]> {
  try {
    const db = await open();
    const t = db.transaction("pieces", "readonly");
    const rows = await result(t.objectStore("pieces").index("bySession").getAll(sessionId) as IDBRequest<StoredChunk[]>);
    return rows.sort((a, b) => a.seq - b.seq);
  } catch {
    return [];
  }
}

/** The user pressed stop: the count is final. */
export async function markStopped(sessionId: string, chunkCount: number): Promise<void> {
  try {
    const db = await open();
    const t = db.transaction("recordings", "readwrite");
    const recordings = t.objectStore("recordings");
    const meta = await result(recordings.get(sessionId) as IDBRequest<RecordingMeta | undefined>);
    if (meta) recordings.put({ ...meta, nextSeq: Math.max(meta.nextSeq, chunkCount), stoppedAt: Date.now() });
    await done(t);
  } catch {
    /* in memory only */
  }
}

/** Recordings that were never closed — left behind by a crash, a closed tab or a lost connection. */
export async function interruptedRecordings(): Promise<(RecordingMeta & { pending: number })[]> {
  try {
    const db = await open();
    const t = db.transaction(["recordings", "pieces"], "readonly");
    const metas = await result(t.objectStore("recordings").getAll() as IDBRequest<RecordingMeta[]>);
    const index = t.objectStore("pieces").index("bySession");
    const out: (RecordingMeta & { pending: number })[] = [];
    for (const meta of metas) {
      const pending = await result(index.count(meta.sessionId));
      out.push({ ...meta, nextSeq: meta.nextSeq ?? 0, stoppedAt: meta.stoppedAt ?? null, pending });
    }
    return out.sort((a, b) => b.startedAt - a.startedAt);
  } catch {
    return [];
  }
}

/** Removes a recording and its chunks — once the server has closed it, or on discard. */
export async function discardRecording(sessionId: string): Promise<void> {
  try {
    const db = await open();
    const t = db.transaction(["pieces", "recordings"], "readwrite");
    t.objectStore("recordings").delete(sessionId);
    const index = t.objectStore("pieces").index("bySession");
    const keys = await result(index.getAllKeys(sessionId));
    for (const key of keys) t.objectStore("pieces").delete(key);
    await done(t);
  } catch {
    /* nothing to clean */
  }
}
