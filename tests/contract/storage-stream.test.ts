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
import { copyObject, hashObject, ObjectTooLargeError, putObjectStream } from "../../src/lib/server/storage";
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
    assert.equal(call.headers["content-length"], "5000");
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
  await withFetch([{ method: "POST", url: `${STORE}/object/media-raw/${KEY}`, response: (call) => ({ json: { size: call.body?.length } }) }], async () => {
    const err = await rejection(putObjectStream("media-raw", KEY, streamOf(Buffer.alloc(6000), Buffer.alloc(6000)), "video/mp4", { maxBytes: 10_000 }));
    assert.ok(err instanceof ObjectTooLargeError, String(err));
  });
});

test("a download that ends short of its declared length is not kept as the recording", async () => {
  await withFetch([
    { method: "POST", url: `${STORE}/object/media-raw/${KEY}`, response: { json: { Key: KEY } } },
    { method: "DELETE", url: `${STORE}/object/media-raw`, response: { json: [] } },
  ], async (mock) => {
    const err = await rejection(putObjectStream("media-raw", KEY, streamOf(Buffer.alloc(100)), "video/mp4", { length: 5000 }));
    assert.match(String(err), /ended at 100 of 5000 bytes/);
    assert.deepEqual(jsonBody(mock.calls.find((c) => c.method === "DELETE")!), { prefixes: [KEY] });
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
