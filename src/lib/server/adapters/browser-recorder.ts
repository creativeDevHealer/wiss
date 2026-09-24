import "server-only";
import { env } from "../env";
import { problem } from "../problem";
import { parseMeetingUrl } from "../meetingLinks";
import { BotError, decodeBotId, encodeBotId, mapFailure, type BotAdapter, type BotState } from "./bot";

const ID = /^[0-9A-HJKMNP-TV-Z]{26}$/;
interface Snapshot {
  id: string;
  state: "joining" | "waiting_room" | "capturing" | "processing" | "done" | "failed";
  startedAt: string | null;
  endedAt: string | null;
  errorCode: string | null;
  stopRequested?: boolean;
  joinMessageConfigured?: boolean;
  captureMode: "browser_view";
  participants?: { id: string; name: string }[];
}

export function mapBrowserRecorder(job: Snapshot): BotState {
  switch (job.state) {
    case "joining": return { state: "joining" };
    case "waiting_room": return { state: "waiting_room" };
    case "capturing": return { state: "capturing", startedAt: job.startedAt, ending: !!job.stopRequested, joinMessageConfigured: !!job.joinMessageConfigured };
    case "processing":
    case "done": return { state: "done", endedAt: job.endedAt, provenance: { capture_mode: "browser_view", interrupted: !!job.errorCode } };
    case "failed": return { state: "failed", code: job.errorCode === "not_admitted" ? "not_admitted" : mapFailure(job.errorCode || ""), detail: `browser recorder: ${job.errorCode || "failed"}` };
  }
}

export function browserRecorderAdapter(): BotAdapter {
  function endpoint(path: string) {
    if (!env.browserRecorderApiUrl || !env.browserRecorderApiKey) throw problem.notConfigured("Browser recorder");
    let base: URL;
    try { base = new URL(env.browserRecorderApiUrl); }
    catch { throw problem.notConfigured("Browser recorder URL"); }
    const local = base.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(base.hostname);
    if ((!local && base.protocol !== "https:") || base.username || base.password || base.search || base.hash || base.pathname !== "/") {
      throw problem.notConfigured("Browser recorder HTTPS origin");
    }
    return new URL(path, base).toString();
  }
  async function request(path: string, init?: RequestInit, timeout = 15000) {
    const url = endpoint(path);
    try {
      return await fetch(url, { ...init, headers: { "content-type": "application/json", authorization: `Bearer ${env.browserRecorderApiKey}` }, redirect: "error", signal: AbortSignal.timeout(timeout), cache: "no-store" });
    } catch { throw new BotError("dispatch_timeout", "browser recorder connection failed", true); }
  }
  function refusal(res: Response): never {
    // Never copy response bodies into logs: a proxy may echo authorization or meeting details.
    const retryable = res.status === 429 || res.status >= 500;
    throw new BotError(retryable ? "dispatch_timeout" : "internal_error", `browser recorder HTTP ${res.status}`, retryable);
  }
  function handle(externalId: string) {
    const h = decodeBotId(externalId);
    if (!h || h.provider !== "browser" || h.platform !== "meet" || !ID.test(h.meetingId)) throw new BotError("internal_error", "invalid browser recorder handle", false);
    return h;
  }
  async function snapshot(res: Response, id: string): Promise<Snapshot> {
    if (!res.ok) refusal(res);
    const value = await res.json().catch(() => null) as Snapshot | null;
    if (!value || value.id !== id || value.captureMode !== "browser_view" || !["joining", "waiting_room", "capturing", "processing", "done", "failed"].includes(value.state)) {
      throw new BotError("internal_error", "invalid browser recorder response", true);
    }
    // Restrict error diagnostics to service codes, not arbitrary upstream content.
    value.errorCode = typeof value.errorCode === "string" && /^[a-z_]{1,60}$/.test(value.errorCode) ? value.errorCode : null;
    value.startedAt = typeof value.startedAt === "string" && Number.isFinite(Date.parse(value.startedAt)) ? value.startedAt : null;
    value.endedAt = typeof value.endedAt === "string" && Number.isFinite(Date.parse(value.endedAt)) ? value.endedAt : null;
    return value;
  }
  async function details(externalId: string) {
    const h = handle(externalId);
    return snapshot(await request(`/v1/bots/${h.meetingId}`), h.meetingId);
  }
  return {
    name: "browser-recorder", supportsLiveTranscript: false, supportsAnnounce: true,
    async dispatch(input) {
      const parsed = parseMeetingUrl(input.joinUrl);
      if (!parsed.ok) throw new BotError(parsed.code, "invalid meeting link", false);
      if (parsed.target.platform !== "meet") throw new BotError("platform_unsupported", "browser recording currently supports Google Meet only", false);
      if (!ID.test(input.sessionId)) throw new BotError("internal_error", "invalid recorder session id", false);
      const res = await request(`/v1/bots/${input.sessionId}`, { method: "PUT", body: JSON.stringify({
        joinUrl: `https://meet.google.com/${parsed.target.nativeId}`, displayName: input.displayName,
        recordVideo: input.recordVideo === true, joinMessage: input.joinMessage || null,
      }) });
      await snapshot(res, input.sessionId);
      return { externalBotId: encodeBotId({ provider: "browser", meetingId: input.sessionId, platform: "meet", nativeId: parsed.target.nativeId }), adopted: res.status === 200, liveTranscriptEnabled: false };
    },
    async status(externalId) { return mapBrowserRecorder(await details(externalId)); },
    async leave(externalId) {
      const res = await request(`/v1/bots/${handle(externalId).meetingId}/leave`, { method: "POST" });
      if (!res.ok && res.status !== 404) refusal(res);
    },
    async fetchRecording(externalId) {
      const id = handle(externalId).meetingId;
      const res = await request(`/v1/bots/${id}/recording`, undefined, 15 * 60000);
      if (res.status === 202) return { state: "pending", detail: "browser recording is finalizing" };
      if (res.status === 410) return { state: "none" };
      if (!res.ok) refusal(res);
      const mime = res.headers.get("content-type")?.split(";")[0].trim();
      if (mime !== "video/mp4" && mime !== "audio/mp4") throw new BotError("internal_error", "unexpected recorder media type", true);
      let body: Buffer;
      try { body = Buffer.from(await res.arrayBuffer()); }
      catch { throw new BotError("internal_error", "recording download interrupted", true); }
      if (!body.length) throw new BotError("internal_error", "empty recorder media", true);
      return { state: "ready", body, mime, recordingId: id };
    },
    async transcript(externalId) {
      const job = await details(externalId);
      return { segments: [], startedAt: job.startedAt, endedAt: job.endedAt };
    },
    async participants(externalId) {
      const job = await details(externalId);
      return (Array.isArray(job.participants) ? job.participants : []).filter(p => typeof p?.name === "string" && p.name.trim()).map(p => ({ name: p.name.trim(), email: null, source: "participant", response: null }));
    },
    async announce(externalId, text) {
      const res = await request(`/v1/bots/${handle(externalId).meetingId}/announce`, { method: "POST", body: JSON.stringify({ text }) });
      if (!res.ok) refusal(res);
      const result = await res.json().catch(() => null) as { sent?: boolean } | null;
      return result?.sent === true ? { sent: true } : { sent: false, reason: "failed" };
    },
  };
}
