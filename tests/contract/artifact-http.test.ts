import { test } from "node:test";
import assert from "node:assert/strict";
import https from "node:https";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { fetchArtifactHttp } from "../../src/lib/server/adapters/artifact-http";

test("binary transport streams all bytes independently of a broken global fetch wrapper", async (t) => {
  const audio = Buffer.alloc(10 * 1024 * 1024, 17);
  t.mock.method(globalThis, "fetch", async () => new Response(null));
  const abort = AbortSignal.timeout(1000);
  t.mock.method(https, "get", (_url: URL, options: https.RequestOptions, callback: (res: unknown) => void) => {
    assert.equal(options.signal, abort);
    assert.deepEqual(options.headers, { "accept-encoding": "identity", "cache-control": "no-cache" });
    queueMicrotask(() => callback(Object.assign(Readable.from([audio.subarray(0, 5000), audio.subarray(5000)]), {
      statusCode: 200, headers: { "content-length": String(audio.length), "content-type": "video/webm" },
    })));
    return new EventEmitter();
  });
  const res = await fetchArtifactHttp("https://recording.example.test/video", { signal: abort });
  assert.equal(res.headers.get("content-length"), String(audio.length));
  assert.deepEqual(Buffer.from(await res.arrayBuffer()), audio);
});

test("redirects retain the deadline and never send credentials", async (t) => {
  let calls = 0;
  const abort = AbortSignal.timeout(1000);
  t.mock.method(https, "get", (url: URL, options: https.RequestOptions, callback: (res: unknown) => void) => {
    assert.equal(options.signal, abort);
    assert.equal((options.headers as Record<string,string>).authorization, undefined);
    const first = calls++ === 0;
    assert.equal(url.hostname, first ? "recording.example.test" : "cdn.example.test");
    queueMicrotask(() => callback(Object.assign(Readable.from(first ? [] : [Buffer.from("audio")]), {
      statusCode: first ? 302 : 200, headers: first ? { location: "https://cdn.example.test/video" } : {},
    })));
    return new EventEmitter();
  });
  assert.equal(await (await fetchArtifactHttp("https://recording.example.test/video", { signal: abort })).text(), "audio");
  assert.equal(calls, 2);
});

test("HTTP redirects cannot downgrade TLS or embed credentials", async (t) => {
  for (const target of ["http://recording.example.test/video", "https://user:secret@recording.example.test/video"]) {
    const mock = t.mock.method(https, "get", (_url: URL, _options: unknown, callback: (res: unknown) => void) => {
      queueMicrotask(() => callback(Object.assign(Readable.from([]), { statusCode: 302, headers: { location: target } })));
      return new EventEmitter();
    });
    await assert.rejects(fetchArtifactHttp("https://recording.example.test/video"), /invalid artifact redirect/);
    assert.equal(mock.mock.callCount(), 1);
    mock.mock.restore();
  }
});

test("transport errors reject without returning a successful empty recording", async (t) => {
  t.mock.method(https, "get", () => {
    const request = new EventEmitter();
    queueMicrotask(() => request.emit("error", new Error("connection closed")));
    return request;
  });
  await assert.rejects(fetchArtifactHttp("https://recording.example.test/video"), /connection closed/);
});
