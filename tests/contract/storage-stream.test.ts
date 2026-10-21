/**
 * Contract: Supabase Storage as storage.ts streams a long recording into it,
 * and copies a browser-ready video into the playback bucket. The object REST
 * API (POST /object/{bucket}/{key}, POST /object/copy) takes a raw body; a
 * streamed one carries its declared Content-Length.
 */
import "./env/attendee-bot";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyObject, hashObject, ObjectTooLargeError, putObjectStream, TUS_CHUNK_BYTES } from "../../src/lib/server/storage";
import { jsonBody, rejection, withFetch } from "./harness";

const STORE = "https://storage.example.test/storage/v1";
const KEY = "01H00000000000000000000004/01H00000000000000000000003/capture.mp4";

function streamOf(...parts: Buffer[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (const part of parts) controller.enqueue(new Uint8Array(part));
      controller.close();
    },
  });
}

test("a recording is streamed into storage, hashed and counted on the way", async () => {
  const parts = [Buffer.alloc(3000, 1), Buffer.alloc(2000, 2)];
  const whole = Buffer.concat(parts);
  await withFetch([{ method: "POST", url: `${STORE}/object/media-raw/${KEY}`, response: { json: { Key: KEY } } }], async (mock) => {
    const stored = await putObjectStream("media-raw", KEY, streamOf(...parts), "video/mp4", { length: whole.length, maxBytes: 10_000 });
    assert.deepEqual(stored, { bucket: "media-raw", key: KEY, bytes: 5000, sha256: createHash("sha256").update(whole).digest("hex") });
    const call = mock.calls[0];
    assert.equal(call.headers["content-length"], undefined);
    assert.equal(call.headers["content-type"], "video/mp4");
    assert.equal(call.headers["x-upsert"], "true");
    assert.deepEqual(call.body, whole);
  });
});

test("a recording over the limit is refused by its declared length before any of it is read", async () => {
  let pulled = false;
  const body = new ReadableStream<Uint8Array>({ pull() { pulled = true; } });
  await withFetch([], async () => {
    const err = await rejection(putObjectStream("media-raw", KEY, body, "video/mp4", { length: 20_000, maxBytes: 10_000 }));
    assert.ok(err instanceof ObjectTooLargeError);
    assert.equal((err as ObjectTooLargeError).bytes, 20_000);
  });
  assert.equal(pulled, false);
});

test("an undeclared recording is cut off where it passes the limit", async () => {
  await withFetch([], async (mock) => {
    const err = await rejection(putObjectStream("media-raw", KEY, streamOf(Buffer.alloc(6000), Buffer.alloc(6000)), "video/mp4", { maxBytes: 10_000 }));
    assert.ok(err instanceof ObjectTooLargeError, String(err));
    assert.equal(mock.calls.length, 0);
  });
});

test("an undeclared recording uploads real bytes even when fetch cannot consume a stream body", async () => {
  const whole = Buffer.alloc(5_000, 7);
  await withFetch([{ method: "POST", url: `${STORE}/object/media-raw/${KEY}`, response: { json: { Key: KEY } } }], async (mock) => {
    const fetchBytes = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      assert.ok(!(init?.body instanceof ReadableStream), "serverless upload must receive bytes, not an upstream stream");
      return fetchBytes(input, init);
    };
    const stored = await putObjectStream("media-raw", KEY, streamOf(whole), "video/mp4", { maxBytes: 10_000 });
    assert.equal(stored.bytes, whole.length);
    assert.equal(stored.sha256, createHash("sha256").update(whole).digest("hex"));
    assert.deepEqual(mock.calls[0].body, whole);
  });
});

test("an empty undeclared recording never replaces a stored recording", async () => {
  await withFetch([], async (mock) => {
    const err = await rejection(putObjectStream("media-raw", KEY, streamOf(), "video/mp4"));
    assert.match(String(err), /zero-length/);
    assert.equal(mock.calls.length, 0);
  });
});

test("a download that ends short of its declared length is not kept as the recording", async () => {
  await withFetch([], async (mock) => {
    const err = await rejection(putObjectStream("media-raw", KEY, streamOf(Buffer.alloc(100)), "video/mp4", { length: 5000 }));
    assert.match(String(err), /ended at 100 of 5000 bytes/);
    assert.equal(mock.calls.length, 0);
  });
});

test("an overlong small recording is rejected before replacing any stored object", async () => {
  await withFetch([], async (mock) => {
    const err = await rejection(putObjectStream("media-raw", KEY, streamOf(Buffer.alloc(5001)), "video/mp4", { length: 5000 }));
    assert.match(String(err), /exceeds declared 5000 bytes/);
    assert.equal(mock.calls.length, 0);
  });
});

test("verification reads the stored object as a stream; a playback copy is made inside the store", async () => {
  const body = Buffer.alloc(4096, 7);
  await withFetch([{ method: "GET", url: `${STORE}/object/media-raw/${KEY}`, response: { body } }], async () => {
    assert.deepEqual(await hashObject("media-raw", KEY), { bytes: 4096, sha256: createHash("sha256").update(body).digest("hex") });
  });
  const target = KEY.replace("capture.mp4", "video.mp4");
  await withFetch([{ method: "POST", url: `${STORE}/object/copy`, response: { json: { Key: `media-playback/${target}` } } }], async (mock) => {
    await copyObject({ bucket: "media-raw", key: KEY }, { bucket: "media-playback", key: target });
    assert.deepEqual(jsonBody(mock.calls[0]), { bucketId: "media-raw", sourceKey: KEY, destinationBucket: "media-playback", destinationKey: target });
  });
});

const TUS = `${STORE}/upload/resumable`;
const UPLOAD = `${TUS}/dXBsb2FkLWlk`;

for (const declared of [true, false]) test(`a large ${declared ? "declared" : "undeclared"} recording goes up resumably in 6 MB pieces`, async () => {
  const whole = Buffer.alloc(TUS_CHUNK_BYTES + 1_000_000, 3);
  let acknowledged = 0;
  await withFetch([
    { method: "PATCH", url: UPLOAD, response: (call) => {
      acknowledged += (call.body as Buffer).length;
      return { status: 204, headers: { "upload-offset": String(acknowledged), "tus-resumable": "1.0.0" } };
    } },
    { method: "POST", url: TUS, response: { status: 201, headers: { location: UPLOAD, "tus-resumable": "1.0.0" } } },
  ], async (mock) => {
    // Delivered in uneven pieces, as a download is.
    const parts = [whole.subarray(0, 4_000_000), whole.subarray(4_000_000, 5_000_000), whole.subarray(5_000_000)];
    const stored = await putObjectStream("media-raw", KEY, streamOf(...parts), "video/mp4", { length: declared ? whole.length : null, maxBytes: 50_000_000 });
    assert.equal(stored.bytes, whole.length);
    assert.equal(stored.sha256, createHash("sha256").update(whole).digest("hex"));

    const create = mock.calls.find((c) => c.method === "POST")!;
    assert.equal(create.headers["upload-length"], String(whole.length));
    assert.equal(create.headers["tus-resumable"], "1.0.0");
    assert.equal(create.headers["x-upsert"], "true");
    const metadata = Object.fromEntries(create.headers["upload-metadata"].split(",").map((pair) => {
      const [name, value] = pair.split(" ");
      return [name, Buffer.from(value, "base64").toString("utf8")];
    }));
    assert.deepEqual(metadata, { bucketName: "media-raw", objectName: KEY, contentType: "video/mp4", cacheControl: "3600" });

    const patches = mock.calls.filter((c) => c.method === "PATCH");
    assert.deepEqual(patches.map((c) => [c.headers["upload-offset"], (c.body as Buffer).length]), [
      ["0", TUS_CHUNK_BYTES],
      [String(TUS_CHUNK_BYTES), 1_000_000],
    ]);
    assert.equal(patches[0].headers["content-type"], "application/offset+octet-stream");
    assert.deepEqual(Buffer.concat(patches.map((c) => c.body as Buffer)), whole);
  });
});

test("a recording over the project's upload limit is refused when announced, before any of it is sent", async () => {
  await withFetch([
    { method: "POST", url: TUS, response: { status: 413, json: { statusCode: "413", error: "Payload too large" } } },
  ], async (mock) => {
    const err = await rejection(putObjectStream("media-raw", KEY, streamOf(Buffer.alloc(TUS_CHUNK_BYTES + 10)), "video/mp4", { length: 400_000_000 }));
    assert.ok(err instanceof ObjectTooLargeError, String(err));
    assert.equal(mock.calls.filter((c) => c.method === "PATCH").length, 0);
  });
});

test("a piece the store refuses ends the upload, and the partial upload is discarded", async () => {
  await withFetch([
    { method: "PATCH", url: UPLOAD, response: { status: 409, json: { error: "locked" } } },
    { method: "DELETE", url: UPLOAD, response: { status: 204 } },
    { method: "POST", url: TUS, response: { status: 201, headers: { location: UPLOAD } } },
  ], async (mock) => {
    const size = TUS_CHUNK_BYTES + 5;
    const err = await rejection(putObjectStream("media-raw", KEY, streamOf(Buffer.alloc(size)), "video/mp4", { length: size }));
    assert.match(String(err), /storage put media-raw\/.+ \(resumable, at 0\) failed: 409/);
    assert.equal(mock.calls.filter((c) => c.method === "DELETE").length, 1);
  });
});
