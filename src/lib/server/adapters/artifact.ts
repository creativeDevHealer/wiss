import "server-only";
import { env } from "../env";
import { log } from "../log";
import { ObjectTooLargeError } from "../storage";
import { BotError } from "./bot";
import { transportKind } from "./failure";
import { artifactTransport } from "./artifact-http";

/**
 * Recordings from a bot provider's storage: a short-lived HTTPS URL fetched
 * without our credentials, and a body read whole but never past
 * RECORDING_MAX_BYTES. Shared by every provider adapter.
 */

/**
 * Fetches a provider's artifact URL. Storage URLs authenticate themselves: no
 * API key goes to S3. The timeout covers the whole transfer, body included.
 */
export async function downloadArtifact(url: string, timeoutMs = 120_000): Promise<Response> {
  let parsed: URL;
  try { parsed = new URL(url); } catch { throw new BotError("internal_error", "invalid artifact URL", false); }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password) throw new BotError("internal_error", "invalid artifact URL", false);
  try {
    // A signed recording URL can first answer before the provider finishes
    // writing its body. Every retry must read the current object, rather than
    // reuse a framework/CDN-cached empty response.
    const res = await artifactTransport.fetch(parsed.href, {
      cache: "no-store",
      headers: { "cache-control": "no-cache" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new BotError("internal_error", `artifact download ${res.status}`, true);
    return res;
  } catch (err) {
    if (err instanceof BotError) throw err;
    throw new BotError("internal_error", `artifact download failed (${transportKind(err)})`, true);
  }
}

/**
 * A recording download, left as a stream for putObjectStream to carry straight
 * into storage. One declared over RECORDING_MAX_BYTES is refused before any of
 * it is read; one that runs past it undeclared is cut off by putObjectStream.
 */
export async function openRecording(
  res: Response, kind: "video" | "audio", botId: string, provider: string,
): Promise<{ stream: ReadableStream<Uint8Array>; bytes: number | null }> {
  const max = env.recordingMaxBytes;
  const declared = Number.parseInt(res.headers.get("content-length") ?? "", 10);
  if (declared > max) {
    await res.body?.cancel().catch(() => {});
    log.warn("recording too large to download", { provider, bot_id: botId, kind, bytes: declared, max_bytes: max });
    throw new ObjectTooLargeError(`${provider} ${kind} download`, declared);
  }
  if (!res.body || declared === 0) throw new BotError("internal_error", "empty recording download", true);
  return { stream: res.body, bytes: Number.isFinite(declared) ? declared : null };
}

/**
 * A recording download, read whole. One over RECORDING_MAX_BYTES is refused
 * before it is buffered, by its declared length, or as it arrives when none is
 * declared: held in memory it could kill the worker, and the job with it, at
 * every retry.
 */
export async function readRecording(res: Response, kind: "video" | "audio", botId: string, provider: string): Promise<Buffer> {
  const max = env.recordingMaxBytes;
  const refuse = async (bytes: number, stop: () => Promise<void>) => {
    await stop().catch(() => {});
    log.warn("recording too large to download", { provider, bot_id: botId, kind, bytes, max_bytes: max });
    return new ObjectTooLargeError(`${provider} ${kind} download`, bytes);
  };
  const declared = Number.parseInt(res.headers.get("content-length") ?? "", 10);
  if (declared > max) throw await refuse(declared, async () => { await res.body?.cancel(); });
  if (Number.isFinite(declared) || !res.body) return Buffer.from(await res.arrayBuffer());
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for (let next = await reader.read(); !next.done; next = await reader.read()) {
    bytes += next.value.byteLength;
    if (bytes > max) throw await refuse(bytes, () => reader.cancel());
    chunks.push(next.value);
  }
  return Buffer.concat(chunks, bytes);
}
