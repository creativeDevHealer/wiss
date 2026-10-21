import https from "node:https";
import { Readable } from "node:stream";

// Binary recordings must remain live streams. Keep them out of the framework's
// global fetch wrappers; the storage layer still enforces byte caps and hashes.
export async function fetchArtifactHttp(url: string, init?: RequestInit): Promise<Response> {
  const signal = init?.signal ?? undefined;
  async function get(target: URL, redirects: number): Promise<Response> {
    if (target.protocol !== "https:" || target.username || target.password) throw new Error("invalid artifact redirect");
    return new Promise((resolve, reject) => {
      const request = https.get(target, {
        signal,
        headers: { "accept-encoding": "identity", "cache-control": "no-cache" },
      }, (incoming) => {
        const status = incoming.statusCode ?? 502;
        if ([301, 302, 303, 307, 308].includes(status) && incoming.headers.location) {
          incoming.destroy();
          if (redirects >= 5) { reject(new Error("too many artifact redirects")); return; }
          try { resolve(get(new URL(incoming.headers.location, target), redirects + 1)); }
          catch (error) { reject(error); }
          return;
        }
        try {
          const headers = new Headers();
          for (const [name, value] of Object.entries(incoming.headers)) {
            if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(", ") : value);
          }
          if (status < 200 || status >= 300 || status === 204 || status === 205) {
            incoming.destroy();
            resolve(new Response(null, { status, headers }));
            return;
          }
          const body = Readable.toWeb(incoming) as ReadableStream<Uint8Array>;
          resolve(new Response(body, { status, headers }));
        } catch (error) {
          incoming.destroy();
          reject(error);
        }
      });
      request.once("error", reject);
    });
  }
  return get(new URL(url), 0);
}

/** Transport seam used by provider contract tests, not configurable by clients. */
export const artifactTransport = { fetch: fetchArtifactHttp };
