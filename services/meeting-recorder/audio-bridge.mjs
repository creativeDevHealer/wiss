import { createHmac, timingSafeEqual } from "node:crypto";
import { WebSocketServer } from "ws";

const SESSION_ID = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const BOT_ID = /^[\w-]{1,128}$/;
const SAMPLE_RATE = 48_000;
const MAX_QUEUED_SLICES = 12;

export function audioBridgeToken(secret, sessionId, purpose) {
  return createHmac("sha256", secret).update(`meetstream-audio:${purpose}:${sessionId}`).digest("hex");
}

function equal(a, b) {
  const left = Buffer.from(a || "");
  const right = Buffer.from(b || "");
  return left.length === right.length && timingSafeEqual(left, right);
}

export function decodeAudioFrame(value) {
  const buffer = Buffer.isBuffer(value) ? value : Buffer.from(value);
  if (buffer.length < 5 || buffer[0] !== 0x01) return null;
  const sidLength = buffer.readUInt16LE(1);
  let offset = 3 + sidLength;
  if (offset + 2 > buffer.length) return null;
  const speakerId = buffer.subarray(3, offset).toString("utf8");
  const nameLength = buffer.readUInt16LE(offset);
  offset += 2;
  if (offset + nameLength > buffer.length) return null;
  const speakerName = buffer.subarray(offset, offset + nameLength).toString("utf8").trim();
  offset += nameLength;
  const pcm = buffer.subarray(offset);
  if (!speakerId || !speakerName || speakerName.length > 200 || !pcm.length || pcm.length % 2 !== 0) return null;
  return { speakerId, speakerName, pcm };
}

export class AudioChunker {
  constructor(seconds = 8) {
    this.targetSamples = Math.round(seconds * SAMPLE_RATE);
    if (this.targetSamples < SAMPLE_RATE || this.targetSamples > SAMPLE_RATE * 15) throw new Error("Invalid audio chunk duration");
    this.totalSamples = 0;
    this.chunkStart = 0;
    this.chunkSamples = 0;
    this.parts = [];
    this.speakers = [];
  }

  push(frame) {
    const ready = [];
    let sampleOffset = 0;
    const frameSamples = frame.pcm.length / 2;
    while (sampleOffset < frameSamples) {
      const take = Math.min(this.targetSamples - this.chunkSamples, frameSamples - sampleOffset);
      const start = sampleOffset * 2;
      this.parts.push(frame.pcm.subarray(start, start + take * 2));
      const spanStart = this.chunkSamples / SAMPLE_RATE * 1000;
      const spanEnd = (this.chunkSamples + take) / SAMPLE_RATE * 1000;
      const previous = this.speakers.at(-1);
      if (previous?.name === frame.speakerName && previous.end_ms === spanStart) previous.end_ms = spanEnd;
      else this.speakers.push({ start_ms: spanStart, end_ms: spanEnd, name: frame.speakerName });
      this.chunkSamples += take;
      this.totalSamples += take;
      sampleOffset += take;
      if (this.chunkSamples === this.targetSamples) ready.push(this.flush());
    }
    return ready;
  }

  flush() {
    if (!this.chunkSamples) return null;
    const chunk = {
      offsetMs: Math.round(this.chunkStart / SAMPLE_RATE * 1000),
      pcm: Buffer.concat(this.parts),
      speakers: this.speakers.map(span => ({
        start_ms: Math.round(span.start_ms), end_ms: Math.round(span.end_ms), name: span.name,
      })),
    };
    this.chunkStart = this.totalSamples;
    this.chunkSamples = 0;
    this.parts = [];
    this.speakers = [];
    return chunk;
  }
}

function callbackOrigin(value) {
  let url;
  try { url = new URL(value); } catch { throw new Error("Invalid WISS_APP_URL"); }
  const local = url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if ((!local && url.protocol !== "https:") || url.username || url.password || url.search || url.hash || url.pathname !== "/") {
    throw new Error("WISS_APP_URL must be an HTTPS origin");
  }
  return url;
}

async function postChunk(appUrl, secret, sessionId, botId, chunk, fetchImpl) {
  const url = new URL("/api/v1/webhooks/meetstream/audio", appUrl);
  url.searchParams.set("session_id", sessionId);
  const body = JSON.stringify({
    bot_id: botId,
    offset_ms: chunk.offsetMs,
    pcm_base64: chunk.pcm.toString("base64"),
    speakers: chunk.speakers,
  });
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const response = await fetchImpl(url, {
        method: "POST",
        headers: {
          authorization: `Bearer ${audioBridgeToken(secret, sessionId, "ingest")}`,
          "content-type": "application/json",
        },
        body,
        signal: AbortSignal.timeout(120_000),
      });
      if (response.ok) return;
      if (response.status < 500) throw new Error("live_audio_rejected");
    } catch (error) {
      if (attempt === 3 || error?.message === "live_audio_rejected") throw error;
    }
    await new Promise(resolve => setTimeout(resolve, 500 * attempt));
  }
}

function rejectUpgrade(socket, status) {
  socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

export function attachMeetstreamAudioBridge(server, options) {
  const secret = options.secret;
  if (typeof secret !== "string" || secret.length < 32) throw new Error("MEETSTREAM_AUDIO_BRIDGE_SECRET must have at least 32 characters");
  const appUrl = callbackOrigin(options.appUrl);
  const fetchImpl = options.fetchImpl || fetch;
  const wss = new WebSocketServer({ noServer: true, maxPayload: 512 * 1024, perMessageDeflate: false });

  const upgrade = (request, socket, head) => {
    const url = new URL(request.url || "/", "http://localhost");
    if (url.pathname !== "/v1/meetstream/audio") return rejectUpgrade(socket, "404 Not Found");
    const sessionId = url.searchParams.get("session_id") || "";
    const valid = SESSION_ID.test(sessionId) && equal(url.searchParams.get("token"), audioBridgeToken(secret, sessionId, "connect"));
    if (!valid) return rejectUpgrade(socket, "401 Unauthorized");
    wss.handleUpgrade(request, socket, head, ws => wss.emit("connection", ws, request, sessionId));
  };
  server.on("upgrade", upgrade);

  wss.on("connection", (ws, _request, sessionId) => {
    const chunker = new AudioChunker(options.chunkSeconds || 8);
    let botId = null;
    let queued = 0;
    let pending = Promise.resolve();
    const enqueue = chunk => {
      if (!chunk) return;
      if (queued >= MAX_QUEUED_SLICES) {
        ws.close(1013, "transcription_backpressure");
        return;
      }
      queued++;
      pending = pending
        .then(() => postChunk(appUrl, secret, sessionId, botId, chunk, fetchImpl))
        .catch(() => ws.close(1011, "transcription_failed"))
        .finally(() => { queued--; });
    };

    ws.on("message", (data, isBinary) => {
      if (!isBinary) {
        if (botId) return;
        try {
          const hello = JSON.parse(data.toString());
          if (hello?.type === "ready" && typeof hello.bot_id === "string" && BOT_ID.test(hello.bot_id)) botId = hello.bot_id;
          else ws.close(1008, "invalid_handshake");
        } catch { ws.close(1008, "invalid_handshake"); }
        return;
      }
      if (!botId) return ws.close(1008, "handshake_required");
      const frame = decodeAudioFrame(data);
      if (!frame) return ws.close(1003, "invalid_audio_frame");
      for (const chunk of chunker.push(frame)) enqueue(chunk);
    });
    ws.on("close", () => {
      const tail = chunker.flush();
      if (botId && tail && tail.pcm.length >= SAMPLE_RATE) enqueue(tail);
    });
  });

  return {
    close() {
      server.off("upgrade", upgrade);
      for (const client of wss.clients) client.terminate();
      wss.close();
    },
  };
}
