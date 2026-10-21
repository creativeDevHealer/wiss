import "server-only";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeWebReadableStream } from "node:stream/web";
import { env } from "./env";
import { problem } from "./problem";
import { isUlid } from "./crypto";

/**
 * Media storage. §6
 *
 * Design principle 1: captured media is never lost. A meeting cannot be re-run,
 * so media is made durable *before* anything else touches it and every stage
 * after capture is re-runnable from what is stored. The prototype this replaces
 * read the uploaded file and dropped it on the floor; that is the one defect
 * this module exists to make impossible.
 *
 * Raw is kept apart from canonical (§6.2) because transcoding is lossy and the
 * canonical format is chosen for the current recogniser. When the recogniser
 * changes — and §23.6 assumes it will — every session must be re-transcribable
 * from an untouched original. `media-raw` is therefore write-once and is the
 * only artefact whose loss is unrecoverable.
 */

export const BUCKETS = {
  raw: "media-raw",
  canonical: "media-canonical",
  playback: "media-playback",
  kb: "kb",
  exports: "exports",
  avatars: "avatars",
} as const;

export type Bucket = (typeof BUCKETS)[keyof typeof BUCKETS];

/** Signed-URL lifetimes. §6.3 — long enough to start playback, short enough that a leaked link is stale. */
const TTL: Record<Bucket, number> = {
  "media-raw": 300,
  "media-canonical": 900,
  "media-playback": 900,
  kb: 3600,
  exports: 900,
  avatars: 3600,
};

/**
 * `{bucket}/{workspace_id}/{session_id}/{artifact}.{ext}`
 *
 * Workspace-first pathing is what makes the deletion cascade of §21.2 tractable:
 * a workspace's objects can be enumerated, lifecycle-ruled and purged by prefix
 * rather than by a per-object crawl.
 */
export function objectKey(
  workspaceId: string,
  sessionId: string,
  artifact: string,
  ext: string,
): string {
  if (!isUlid(workspaceId) || !isUlid(sessionId)) {
    // A non-ULID here would mean a caller-controlled path segment, and with it
    // traversal out of the tenant's prefix.
    throw problem.validation("Object keys are built from ULIDs only.");
  }
  const safeArtifact = artifact.replace(/[^a-z0-9_-]/gi, "");
  const safeExt = ext.replace(/[^a-z0-9]/gi, "").toLowerCase();
  return `${workspaceId}/${sessionId}/${safeArtifact}.${safeExt}`;
}

export function workspacePrefix(workspaceId: string): string {
  if (!isUlid(workspaceId)) throw problem.validation("workspace_id must be a ULID.");
  return `${workspaceId}/`;
}

// ---------------------------------------------------------------------------
// Driver
// ---------------------------------------------------------------------------
interface Driver {
  readonly name: string;
  put(bucket: Bucket, key: string, body: Buffer, contentType: string): Promise<void>;
  /** An upload fed as it arrives, never held whole. `length` when the source declared one. */
  putStream(bucket: Bucket, key: string, body: ReadableStream<Uint8Array>, contentType: string, length: number | null): Promise<void>;
  get(bucket: Bucket, key: string): Promise<Buffer>;
  getStream(bucket: Bucket, key: string): Promise<ReadableStream<Uint8Array>>;
  /** A copy made by the store itself: the bytes never pass through this process. */
  copy(from: { bucket: Bucket; key: string }, to: { bucket: Bucket; key: string }): Promise<void>;
  /** Where a local process (ffmpeg) can read the object: a file path, or a signed URL. */
  location(bucket: Bucket, key: string, seconds: number): Promise<string>;
  remove(bucket: Bucket, keys: string[]): Promise<void>;
  removePrefix(bucket: Bucket, prefix: string): Promise<number>;
  signedUrl(bucket: Bucket, key: string, seconds: number): Promise<string>;
  signedUploadUrl(bucket: Bucket, key: string, seconds: number): Promise<{ url: string; token?: string }>;
}

let driver: Driver | null = null;

function driverName(): "supabase" | "local" {
  const explicit = process.env.STORAGE_DRIVER?.trim().toLowerCase();
  if (explicit === "local" || explicit === "supabase") return explicit;
  return "supabase";
}

function getDriver(): Driver {
  if (driver) return driver;
  driver = driverName() === "local" ? localDriver() : supabaseDriver();
  if (driver.name === "local" && env.isProduction) {
    // Loud, once, at first use. A production deploy writing media to a
    // container's disk loses it on the next deploy — the exact silent failure
    // this codebase is built to avoid.
    console.error(
      "[storage] STORAGE_DRIVER=local in production. Captured media will be lost " +
        "when the instance is replaced. Configure Supabase storage.",
    );
  }
  return driver;
}

/**
 * The store refused an object for its size. Retrying the same bytes cannot
 * succeed, so callers stop rather than retry. Supabase answers with HTTP 400
 * and a body whose statusCode is "413" (EntityTooLarge) when an object exceeds
 * the project's upload file size limit. A bot adapter raises it too, with the
 * size, for a recording over RECORDING_MAX_BYTES that it would not download.
 */
export class ObjectTooLargeError extends Error {
  readonly bytes: number | null;
  constructor(what: string, bytes: number | null = null) {
    super(`${what} refused: object too large`);
    this.name = "ObjectTooLargeError";
    this.bytes = bytes;
  }
}

// --- Supabase Storage ------------------------------------------------------
/** Supabase's resumable (TUS) uploads take exactly 6 MB per request, the last excepted. */
export const TUS_CHUNK_BYTES = 6 * 1024 * 1024;

function supabaseDriver(): Driver {
  const base = () => `${env.supabaseUrl}/storage/v1`;
  const headers = () => ({
    authorization: `Bearer ${env.supabaseServiceKey}`,
    apikey: env.supabaseServiceKey,
  });
  const bucketName = (b: Bucket) => `${env.storageBucketPrefix}${b}`;

  async function expectOk(res: Response, what: string): Promise<void> {
    if (res.ok) return;
    const body = await res.text().catch(() => "");
    if (res.status === 413 || /"statusCode"\s*:\s*"?413|EntityTooLarge/.test(body)) throw new ObjectTooLargeError(`storage ${what}`);
    throw new Error(`storage ${what} failed: ${res.status} ${body.slice(0, 300)}`);
  }

  async function tusUpload(bucket: Bucket, key: string, body: ReadableStream<Uint8Array>, contentType: string, length: number) {
    const b64 = (value: string) => Buffer.from(value, "utf8").toString("base64");
    const tus = { "tus-resumable": "1.0.0" };
    const reader = body.getReader();
    let location: string | null = null;
    try {
      const created = await fetch(`${base()}/upload/resumable`, {
        method: "POST",
        headers: {
          ...headers(),
          ...tus,
          "upload-length": String(length),
          "upload-metadata": [
            `bucketName ${b64(bucketName(bucket))}`,
            `objectName ${b64(key)}`,
            `contentType ${b64(contentType)}`,
            `cacheControl ${b64("3600")}`,
          ].join(","),
          "x-upsert": "true",
        },
        signal: AbortSignal.timeout(30_000),
      });
      await expectOk(created, `put ${bucket}/${key} (resumable)`);
      const at = created.headers.get("location");
      if (!at) throw new Error(`storage put ${bucket}/${key} (resumable): no upload location`);
      location = new URL(at, `${base()}/upload/resumable/`).href;

      let offset = 0;
      const pending: Uint8Array[] = [];
      let buffered = 0;
      let done = false;
      while (offset < length) {
        while (!done && buffered < TUS_CHUNK_BYTES) {
          const next = await reader.read();
          if (next.done) done = true;
          else { pending.push(next.value); buffered += next.value.byteLength; }
        }
        if (buffered === 0) break; // the source ended early: putObjectStream reports the short count
        const all = Buffer.concat(pending, buffered);
        const size = Math.min(TUS_CHUNK_BYTES, all.length);
        const chunk = all.subarray(0, size);
        pending.length = 0;
        buffered = 0;
        if (all.length > size) { pending.push(all.subarray(size)); buffered = all.length - size; }
        const res = await fetch(location, {
          method: "PATCH",
          headers: { ...headers(), ...tus, "upload-offset": String(offset), "content-type": "application/offset+octet-stream" },
          body: new Uint8Array(chunk),
          signal: AbortSignal.timeout(120_000),
        });
        await expectOk(res, `put ${bucket}/${key} (resumable, at ${offset})`);
        const acknowledged = Number(res.headers.get("upload-offset"));
        offset = Number.isFinite(acknowledged) && acknowledged > offset ? acknowledged : offset + size;
      }
      // Drain what the source still holds, so the byte count sees an overlong source.
      while (!done) {
        const next = await reader.read();
        if (next.done) done = true;
      }
    } catch (err) {
      await reader.cancel().catch(() => {});
      if (location) {
        await fetch(location, { method: "DELETE", headers: { ...headers(), ...tus }, signal: AbortSignal.timeout(15_000) }).catch(() => {});
      }
      throw err;
    }
  }

  return {
    name: "supabase",

    async put(bucket, key, body, contentType) {
      const res = await fetch(`${base()}/object/${bucketName(bucket)}/${key}`, {
        method: "POST",
        headers: { ...headers(), "content-type": contentType, "x-upsert": "true" },
        body: new Uint8Array(body),
      });
      await expectOk(res, `put ${bucket}/${key}`);
    },

    async putStream(bucket, key, body, contentType, length) {
      // Some provider downloads omit Content-Length in production. Passing
      // their live stream through the serverless fetch wrapper can report a
      // successful upload without consuming it. Determine its size on disk,
      // then use the same bounded-byte/TUS path as known-length downloads.
      // putObjectStream still counts, hashes and enforces the cap as we spool.
      if (length === null) {
        const dir = await mkdtemp(path.join(tmpdir(), "wiss-storage-"));
        const file = path.join(dir, "recording");
        try {
          await pipeline(Readable.fromWeb(body as NodeWebReadableStream<Uint8Array>), createWriteStream(file, { flags: "wx", mode: 0o600 }));
          const size = (await stat(file)).size;
          if (size === 0) throw problem.validation("Refusing a zero-length recording source while spooling an undeclared-length transfer.", { code: "media_empty" });
          const stored = Readable.toWeb(createReadStream(file)) as ReadableStream<Uint8Array>;
          try {
            await this.putStream(bucket, key, stored, contentType, size);
          } finally {
            await stored.cancel().catch(() => {});
          }
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
        return;
      }
      // A large object of known size goes up resumably: announced first with
      // its length, so a refusal (the project's upload size limit) is a clear
      // 413 before any bytes move, then sent in 6 MB requests that each get
      // an answer. Streamed in one request instead, a refusal arrived while
      // the body was still being written and surfaced only as "fetch failed"
      // (a content-length mismatch), retried every minute for ever.
      if (length !== null && length > TUS_CHUNK_BYTES) return tusUpload(bucket, key, body, contentType, length);
      // Small, known-size files fit in one bounded buffer. Passing their
      // upstream stream and Content-Length through the serverless fetch wrapper
      // can fail mid-upload; a byte body lets fetch frame the request itself.
      // Large files still use TUS and never enter this buffer.
      if (length !== null) {
        const reader = body.getReader();
        const chunks: Uint8Array[] = [];
        let size = 0;
        try {
          for (let next = await reader.read(); !next.done; next = await reader.read()) {
            size += next.value.byteLength;
            if (size > length) throw new Error(`storage put: source exceeds declared ${length} bytes`);
            chunks.push(next.value);
          }
          if (size !== length) throw new Error(`storage put: source ended at ${size} of ${length} bytes`);
        } catch (err) {
          await reader.cancel().catch(() => {});
          throw err;
        }
        const res = await fetch(`${base()}/object/${bucketName(bucket)}/${key}`, {
          method: "POST",
          headers: { ...headers(), "content-type": contentType, "x-upsert": "true" },
          body: new Uint8Array(Buffer.concat(chunks, size)),
          signal: AbortSignal.timeout(120_000),
        });
        await expectOk(res, `put ${bucket}/${key}`);
        return;
      }
    },

    async get(bucket, key) {
      const res = await fetch(`${base()}/object/${bucketName(bucket)}/${key}`, {
        headers: headers(),
      });
      await expectOk(res, `get ${bucket}/${key}`);
      return Buffer.from(await res.arrayBuffer());
    },

    async getStream(bucket, key) {
      const res = await fetch(`${base()}/object/${bucketName(bucket)}/${key}`, {
        headers: headers(),
      });
      await expectOk(res, `get ${bucket}/${key}`);
      if (!res.body) throw new Error(`storage get ${bucket}/${key} returned no body`);
      return res.body;
    },

    async copy(from, to) {
      const res = await fetch(`${base()}/object/copy`, {
        method: "POST",
        headers: { ...headers(), "content-type": "application/json" },
        body: JSON.stringify({
          bucketId: bucketName(from.bucket),
          sourceKey: from.key,
          destinationBucket: bucketName(to.bucket),
          destinationKey: to.key,
        }),
      });
      await expectOk(res, `copy ${from.bucket}/${from.key}`);
    },

    async location(bucket, key, seconds) {
      return this.signedUrl(bucket, key, seconds);
    },

    async remove(bucket, keys) {
      if (!keys.length) return;
      const res = await fetch(`${base()}/object/${bucketName(bucket)}`, {
        method: "DELETE",
        headers: { ...headers(), "content-type": "application/json" },
        body: JSON.stringify({ prefixes: keys }),
      });
      await expectOk(res, `remove ${bucket}`);
    },

    async removePrefix(bucket, prefix) {
      // List then delete. Supabase has no recursive prefix delete, and its list
      // returns one folder level: a workspace prefix answers with its session
      // folders (null id), not their objects. Folders are walked depth-first;
      // the workspace-first path scheme of §6.1 keeps each walk to a page or two
      // rather than a crawl of the whole bucket. Returns the objects removed.
      let removed = 0;
      for (let page = 0; page < 100; page++) {
        const res = await fetch(`${base()}/object/list/${bucketName(bucket)}`, {
          method: "POST",
          headers: { ...headers(), "content-type": "application/json" },
          body: JSON.stringify({ prefix, limit: 1000, offset: 0 }),
        });
        await expectOk(res, `list ${bucket}/${prefix}`);
        const items = (await res.json()) as { name: string; id?: string | null }[];
        if (!items.length) break;
        const files = items.filter((i) => i.id !== null).map((i) => `${prefix}${i.name}`);
        let fromFolders = 0;
        for (const folder of items.filter((i) => i.id === null)) {
          fromFolders += await this.removePrefix(bucket, `${prefix}${folder.name}/`);
        }
        if (files.length) await this.remove(bucket, files);
        removed += files.length + fromFolders;
        if (items.length < 1000) break;
        // A full page that yielded nothing would be listed again unchanged.
        if (!files.length && !fromFolders) break;
      }
      return removed;
    },

    async signedUrl(bucket, key, seconds) {
      const res = await fetch(`${base()}/object/sign/${bucketName(bucket)}/${key}`, {
        method: "POST",
        headers: { ...headers(), "content-type": "application/json" },
        body: JSON.stringify({ expiresIn: seconds }),
      });
      await expectOk(res, `sign ${bucket}/${key}`);
      const { signedURL } = (await res.json()) as { signedURL: string };
      return `${env.supabaseUrl}/storage/v1${signedURL}`;
    },

    async signedUploadUrl(bucket, key, seconds) {
      // §6.3: browser and file uploads go straight to the store with a signed
      // PUT, keyed to a session created beforehand. Media never transits the
      // API service.
      const res = await fetch(`${base()}/object/upload/sign/${bucketName(bucket)}/${key}`, {
        method: "POST",
        headers: { ...headers(), "content-type": "application/json" },
        body: JSON.stringify({ expiresIn: seconds }),
      });
      await expectOk(res, `sign-upload ${bucket}/${key}`);
      const { url, token } = (await res.json()) as { url: string; token?: string };
      return { url: `${env.supabaseUrl}/storage/v1${url}`, token };
    },
  };
}

// --- Local filesystem ------------------------------------------------------
/**
 * Development only, and only when asked for by name (`STORAGE_DRIVER=local`).
 * It is never selected by a missing credential — a fallback that engages when
 * configuration is absent is how a production deploy ends up silently
 * discarding media.
 */
function localDriver(): Driver {
  const root = path.join(process.cwd(), ".data", "storage");
  const fileFor = (bucket: Bucket, key: string) => {
    const full = path.join(root, bucket, key);
    const bucketRoot = path.join(root, bucket);
    if (!path.resolve(full).startsWith(path.resolve(bucketRoot) + path.sep)) {
      throw problem.validation("Object key escapes its bucket.");
    }
    return full;
  };

  return {
    name: "local",

    async put(bucket, key, body) {
      const file = fileFor(bucket, key);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, body);
    },

    async putStream(bucket, key, body) {
      const file = fileFor(bucket, key);
      await mkdir(path.dirname(file), { recursive: true });
      await pipeline(Readable.fromWeb(body as NodeWebReadableStream<Uint8Array>), createWriteStream(file));
    },

    async get(bucket, key) {
      return readFile(fileFor(bucket, key));
    },

    async getStream(bucket, key) {
      const file = fileFor(bucket, key);
      await stat(file); // a missing object fails here, as get() would, not mid-stream
      return Readable.toWeb(createReadStream(file)) as ReadableStream<Uint8Array>;
    },

    async copy(from, to) {
      const target = fileFor(to.bucket, to.key);
      await mkdir(path.dirname(target), { recursive: true });
      await copyFile(fileFor(from.bucket, from.key), target);
    },

    async location(bucket, key) {
      return fileFor(bucket, key);
    },

    async remove(bucket, keys) {
      await Promise.all(keys.map((k) => rm(fileFor(bucket, k), { force: true })));
    },

    async removePrefix(bucket, prefix) {
      const dir = path.join(root, bucket, prefix);
      if (!path.resolve(dir).startsWith(path.resolve(root, bucket) + path.sep)) {
        throw problem.validation("Object prefix escapes its bucket.");
      }
      let files: number;
      try {
        files = (await readdir(dir, { recursive: true, withFileTypes: true })).filter((e) => e.isFile()).length;
      } catch {
        return 0; // nothing stored under it
      }
      await rm(dir, { recursive: true, force: true });
      return files;
    },

    async signedUrl(bucket, key, seconds) {
      // Signed by the app's own secret and served by /api/v1/media/[...key].
      const exp = Math.floor(Date.now() / 1000) + seconds;
      const sig = createHash("sha256")
        .update(`${bucket}/${key}:${exp}:${env.authSecret}`)
        .digest("hex")
        .slice(0, 32);
      return `${env.appUrl}/api/v1/media/${bucket}/${key}?exp=${exp}&sig=${sig}`;
    },

    async signedUploadUrl(bucket, key, seconds) {
      return { url: await this.signedUrl(bucket, key, seconds) };
    },
  };
}

/** Verifies a local-driver signature. Used by the media route. */
export function verifyLocalSignature(bucket: string, key: string, exp: string, sig: string): boolean {
  if (Number(exp) * 1000 < Date.now()) return false;
  const expected = createHash("sha256")
    .update(`${bucket}/${key}:${exp}:${env.authSecret}`)
    .digest("hex")
    .slice(0, 32);
  return expected === sig;
}

// ---------------------------------------------------------------------------
// Public surface
// ---------------------------------------------------------------------------

export interface StoredObject {
  bucket: Bucket;
  key: string;
  bytes: number;
  sha256: string;
}

/**
 * Writes an object and returns its integrity record.
 *
 * The SHA-256 is computed during ingest and stored on the session (§6.4), then
 * re-verified before any re-transcription: silent object corruption discovered a
 * year later, when the original meeting is long gone, is otherwise
 * indistinguishable from a bad recogniser.
 */
export async function putObject(
  bucket: Bucket,
  key: string,
  body: Buffer,
  contentType = "application/octet-stream",
): Promise<StoredObject> {
  if (body.length === 0) {
    // media_empty is a closed-set failure code, not an exception: a zero-length
    // capture is a normal outcome of a broken meeting, not a bug in the server.
    throw problem.validation("Refusing to store a zero-length object.", { code: "media_empty" });
  }
  await getDriver().put(bucket, key, body, contentType);
  return {
    bucket,
    key,
    bytes: body.length,
    sha256: createHash("sha256").update(body).digest("hex"),
  };
}

export async function getObject(bucket: Bucket, key: string): Promise<Buffer> {
  return getDriver().get(bucket, key);
}

/** Re-reads an object and checks it against the digest taken at ingest. §6.4 */
export async function getVerified(bucket: Bucket, key: string, expectedSha256: string | null) {
  const body = await getObject(bucket, key);
  if (expectedSha256) {
    const actual = createHash("sha256").update(body).digest("hex");
    if (actual !== expectedSha256) {
      throw new Error(
        `Object ${bucket}/${key} failed integrity check: stored ${expectedSha256}, read ${actual}.`,
      );
    }
  }
  return body;
}

/**
 * Streams an object into the store, hashed and counted on the way, so a
 * recording of any length costs a few chunks of memory rather than its size
 * (held whole, a long meeting's video killed the worker at every retry).
 * Past `maxBytes` the upload is cut off and ObjectTooLargeError is thrown; a
 * source that ends short of its declared length is an error, not an object.
 */
export async function putObjectStream(
  bucket: Bucket,
  key: string,
  body: ReadableStream<Uint8Array>,
  contentType = "application/octet-stream",
  options: { length?: number | null; maxBytes?: number } = {},
): Promise<StoredObject> {
  const length = options.length !== undefined && options.length !== null && Number.isFinite(options.length) ? options.length : null;
  const max = options.maxBytes ?? Infinity;
  if (length !== null && length > max) {
    await body.cancel().catch(() => {});
    throw new ObjectTooLargeError(`storage put ${bucket}`, length);
  }
  const hash = createHash("sha256");
  let bytes = 0;
  let tooLarge = false;
  const counted = body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      bytes += chunk.byteLength;
      if (bytes > max) {
        tooLarge = true;
        controller.error(new ObjectTooLargeError(`storage put ${bucket}`, bytes));
        return;
      }
      hash.update(chunk);
      controller.enqueue(chunk);
    },
  }));
  try {
    await getDriver().putStream(bucket, key, counted, contentType, length);
  } catch (err) {
    if (tooLarge) throw new ObjectTooLargeError(`storage put ${bucket}`, bytes);
    throw err;
  }
  if (bytes === 0 || (length !== null && bytes !== length)) {
    await getDriver().remove(bucket, [key]).catch(() => {});
    if (bytes === 0) throw problem.validation(`Refusing a zero-length recording source (declared length: ${length ?? "unknown"}).`, { code: "media_empty" });
    throw new Error(`storage put ${bucket}/${key}: source ended at ${bytes} of ${length} bytes`);
  }
  return { bucket, key, bytes, sha256: hash.digest("hex") };
}

/** An object's size and digest, read as a stream: §6.4 verification without holding it. */
export async function hashObject(bucket: Bucket, key: string): Promise<{ bytes: number; sha256: string }> {
  const stream = await getDriver().getStream(bucket, key);
  const hash = createHash("sha256");
  let bytes = 0;
  for await (const chunk of stream as unknown as AsyncIterable<Uint8Array>) {
    bytes += chunk.byteLength;
    hash.update(chunk);
  }
  return { bytes, sha256: hash.digest("hex") };
}

/** Copies an object inside the store. */
export async function copyObject(from: { bucket: Bucket; key: string }, to: { bucket: Bucket; key: string }): Promise<void> {
  await getDriver().copy(from, to);
}

/**
 * Where ffmpeg can read an object directly: a signed URL (valid `seconds`) or,
 * for the local driver, the file. Server-side only; never handed to a browser.
 */
export async function objectLocation(bucket: Bucket, key: string, seconds = 3600): Promise<string> {
  return getDriver().location(bucket, key, seconds);
}

export async function removeObjects(bucket: Bucket, keys: string[]): Promise<void> {
  await getDriver().remove(bucket, keys);
}

/** Purges every object a workspace owns in one bucket. §21.2 */
export async function removeWorkspacePrefix(bucket: Bucket, workspaceId: string): Promise<number> {
  return getDriver().removePrefix(bucket, workspacePrefix(workspaceId));
}

const ALL_BUCKETS: readonly Bucket[] = Object.values(BUCKETS);

/**
 * Purges every object under `{workspace_id}/{session_id}/`: the capture and its
 * chunks, canonical and playback media, the provider transcript, exports and
 * clips — including objects no row points at any more. §21.2, C16
 *
 * Every bucket unless told otherwise. The NFR-047 media sweep passes only the
 * media buckets, because it deletes the recording and keeps the notes. Returns
 * the number of objects removed.
 */
export async function removeSessionPrefix(
  workspaceId: string,
  sessionId: string,
  buckets: readonly Bucket[] = ALL_BUCKETS,
): Promise<number> {
  if (!isUlid(workspaceId) || !isUlid(sessionId)) {
    throw problem.validation("Session prefixes are built from ULIDs only.");
  }
  const prefix = `${workspaceId}/${sessionId}/`;
  let removed = 0;
  for (const bucket of buckets) removed += await getDriver().removePrefix(bucket, prefix);
  return removed;
}

/**
 * Mints a read URL. §6.3 — never stored, never returned in list endpoints,
 * issued only when a specific object is requested and only after the
 * RLS-scoped read that authorises it has already succeeded.
 */
export async function signRead(bucket: Bucket, key: string, seconds?: number): Promise<string> {
  return getDriver().signedUrl(bucket, key, seconds ?? TTL[bucket] ?? env.signedUrlTtlSeconds);
}

export async function signUpload(bucket: Bucket, key: string, seconds = 900) {
  return getDriver().signedUploadUrl(bucket, key, seconds);
}

export function storageDriverName(): string {
  return getDriver().name;
}

/** Creates the buckets if they are absent. Idempotent; called by `npm run setup`. */
export async function ensureBuckets(): Promise<string[]> {
  if (driverName() === "local") return ["local driver: directories are created on write"];
  const created: string[] = [];
  for (const bucket of Object.values(BUCKETS)) {
    const name = `${env.storageBucketPrefix}${bucket}`;
    const res = await fetch(`${env.supabaseUrl}/storage/v1/bucket`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${env.supabaseServiceKey}`,
        apikey: env.supabaseServiceKey,
        "content-type": "application/json",
      },
      // Every bucket is private. §6.1 — nothing is public-read; access is a
      // signed URL minted after an authorised read.
      body: JSON.stringify({ name, id: name, public: false }),
    });
    if (res.ok) created.push(`created ${name}`);
    else if (res.status === 409) created.push(`exists ${name}`);
    else created.push(`FAILED ${name}: ${res.status} ${(await res.text()).slice(0, 120)}`);
  }
  return created;
}
