import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { WebSocket } from "ws";
import { AudioChunker, attachMeetstreamAudioBridge, audioBridgeToken, decodeAudioFrame } from "../audio-bridge.mjs";

const SESSION = "01M35E3HG60SF00ZGATDHT82YQ";
const BOT = "604c0a0b-973d-4eb1-a5bf-2c7513f6bbe0";
const SECRET = "test-audio-bridge-secret-1234567890";

function frame(name, pcm) {
  const id = Buffer.from(`speaker-${name}`);
  const label = Buffer.from(name);
  const header = Buffer.alloc(5 + id.length + label.length);
  header[0] = 1;
  header.writeUInt16LE(id.length, 1);
  id.copy(header, 3);
  header.writeUInt16LE(label.length, 3 + id.length);
  label.copy(header, 5 + id.length);
  return Buffer.concat([header, pcm]);
}

test("speaker-tagged PCM frames are decoded with strict bounds", () => {
  const pcm = Buffer.alloc(9600, 1);
  assert.deepEqual(decodeAudioFrame(frame("Alice", pcm)), {
    speakerId: "speaker-Alice", speakerName: "Alice", pcm,
  });
  for (const value of [Buffer.alloc(0), Buffer.from([2, 0, 0, 0, 0]), frame("Alice", Buffer.from([1]))]) {
    assert.equal(decodeAudioFrame(value), null);
  }
});

test("chunking preserves the meeting clock and speaker turns", () => {
  const chunker = new AudioChunker(1);
  const alice = { speakerName: "Alice", pcm: Buffer.alloc(48_000) };
  const bob = { speakerName: "Bob", pcm: Buffer.alloc(48_000) };
  assert.equal(chunker.push(alice).length, 0);
  const first = chunker.push(bob)[0];
  assert.equal(first.offsetMs, 0);
  assert.equal(first.pcm.length, 96_000);
  assert.deepEqual(first.speakers, [
    { start_ms: 0, end_ms: 500, name: "Alice" },
    { start_ms: 500, end_ms: 1000, name: "Bob" },
  ]);
  assert.equal(chunker.push(alice).length, 0);
  assert.equal(chunker.flush().offsetMs, 1000);
});

test("the signed WebSocket forwards bounded audio slices to Wiss", async t => {
  let received;
  let resolveReceived;
  const delivered = new Promise(resolve => { resolveReceived = resolve; });
  const app = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    received = { url: req.url, authorization: req.headers.authorization, body: JSON.parse(Buffer.concat(chunks)) };
    res.writeHead(200, { "content-type": "application/json" });
    res.end('{"received":true}');
    resolveReceived();
  });
  await new Promise(resolve => app.listen(0, "127.0.0.1", resolve));

  const server = createServer((_req, res) => { res.writeHead(404); res.end(); });
  const bridge = attachMeetstreamAudioBridge(server, {
    appUrl: `http://127.0.0.1:${app.address().port}`,
    secret: SECRET,
    chunkSeconds: 1,
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    bridge.close();
    server.closeAllConnections();
    app.closeAllConnections();
    await Promise.all([
      new Promise(resolve => server.close(resolve)),
      new Promise(resolve => app.close(resolve)),
    ]);
  });

  const token = audioBridgeToken(SECRET, SESSION, "connect");
  const ws = new WebSocket(`ws://127.0.0.1:${server.address().port}/v1/meetstream/audio?session_id=${SESSION}&token=${token}`);
  await new Promise((resolve, reject) => { ws.once("open", resolve); ws.once("error", reject); });
  ws.send(JSON.stringify({ type: "ready", bot_id: BOT }));
  ws.send(frame("Alice", Buffer.alloc(96_000, 1)));
  await Promise.race([delivered, new Promise((_, reject) => setTimeout(() => reject(new Error("audio callback timeout")), 3000))]);
  ws.close();

  assert.equal(received.url, `/api/v1/webhooks/meetstream/audio?session_id=${SESSION}`);
  assert.equal(received.authorization, `Bearer ${audioBridgeToken(SECRET, SESSION, "ingest")}`);
  assert.equal(received.body.bot_id, BOT);
  assert.equal(Buffer.from(received.body.pcm_base64, "base64").length, 96_000);
  assert.deepEqual(received.body.speakers, [{ start_ms: 0, end_ms: 1000, name: "Alice" }]);
});
