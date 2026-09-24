import { createServer } from "node:http";
import { createReadStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import { timingSafeEqual } from "node:crypto";
import { ID, RequestError, publicJob, validateInput } from "./store.mjs";

async function body(req) {
  if (!(req.headers["content-type"] || "").startsWith("application/json")) throw new RequestError(415, "json_required");
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > 16384) throw new RequestError(413, "request_too_large");
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { throw new RequestError(400, "invalid_json"); }
}

export function createApi({ store, runner, apiKey }) {
  if (typeof apiKey !== "string" || apiKey.length < 32) throw new Error("RECORDER_API_KEY must have at least 32 characters");
  const expected = Buffer.from(`Bearer ${apiKey}`);
  let mutations = Promise.resolve();
  const locked = async fn => {
    const next = mutations.catch(() => {}).then(fn);
    mutations = next;
    return next;
  };
  const server = createServer(async (req, res) => {
    res.setHeader("cache-control", "no-store");
    res.setHeader("x-content-type-options", "nosniff");
    const json = (code, value) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
    try {
      const received = Buffer.from(req.headers.authorization || "");
      if (received.length !== expected.length || !timingSafeEqual(received, expected)) throw new RequestError(401, "unauthorized");
      if (req.url === "/health" && req.method === "GET") return json(200, { ready: !runner.closing, busy: !!runner.active, capacity: 1, captureMode: "browser_view" });
      const route = /^\/v1\/bots\/([^/?]+)(?:\/(leave|recording|announce))?$/.exec(req.url || "");
      if (!route || !ID.test(route[1])) throw new RequestError(404, "not_found");
      const [, id, action] = route;
      if (req.method === "PUT" && !action) {
        const input = validateInput(await body(req));
        return await locked(async () => {
          const existing = store.jobs.get(id);
          if (existing) {
            if (Object.keys(input).some(key => input[key] !== existing[key])) throw new RequestError(409, "idempotency_conflict");
            return json(200, publicJob(existing));
          }
          await runner.checkCapacity();
          const job = { ...input, id, state: "joining", participants: [], createdAt: new Date().toISOString(), recording: { state: "pending" } };
          await store.save(job);
          runner.start(job);
          return json(201, publicJob(job));
        });
      }
      const job = store.get(id);
      if (req.method === "GET" && !action) return json(200, { ...publicJob(job), stopRequested: !!job.stopRequested });
      if (req.method === "POST" && action === "leave") {
        await runner.stop(job);
        return json(200, publicJob(job));
      }
      if (req.method === "POST" && action === "announce") {
        const value = await body(req);
        if (typeof value?.text !== "string" || !value.text.trim() || value.text.length > 4000) throw new RequestError(400, "invalid_message");
        return json(200, { sent: await runner.announce(job, value.text) });
      }
      if (req.method === "GET" && action === "recording") {
        const state = job.recording?.state || "pending";
        if (state === "pending") return json(202, { state });
        if (state === "none") return json(410, { state });
        const media = await store.recordingFile(job);
        res.writeHead(200, { "content-type": media.mime, "content-length": media.bytes, "content-disposition": `attachment; filename="${job.recordVideo ? "recording.mp4" : "recording.m4a"}"` });
        await pipeline(createReadStream(media.file), res);
        return;
      }
      throw new RequestError(405, "method_not_allowed");
    } catch (err) {
      if (res.headersSent || res.destroyed) { res.destroy(); return; }
      json(err instanceof RequestError ? err.status : 500, { error: err instanceof RequestError ? err.code : "recorder_error" });
    }
  });
  server.requestTimeout = 20000;
  server.headersTimeout = 10000;
  return server;
}
