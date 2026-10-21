/**
 * Provider contract harness. §23.4
 *
 * Replaces globalThis.fetch with a table of recorded provider responses. Every
 * request is kept (method, URL, headers as a plain lower-cased object, body as
 * text/Buffer/FormData, and whether an abort signal bounded it) so a test can
 * assert what the adapter sent, and a request no route answers fails the test
 * loudly — twice over: the fetch rejects, and `restore()` throws — so an adapter
 * that catches transport errors cannot turn an unexpected call into a pass.
 *
 * Fixtures live in ./fixtures/<provider>/<name>.json and are written from each
 * provider's documented response shapes.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { artifactTransport } from "../../src/lib/server/adapters/artifact-http";

// Captured at import, before any test patches them.
const realFetch = globalThis.fetch;
const realSetTimeout = globalThis.setTimeout;

export interface RecordedResponse {
  /** HTTP status; default 200. */
  status?: number;
  headers?: Record<string, string>;
  /** Serialised as the body, with content-type application/json unless headers say otherwise. */
  json?: unknown;
  /** Sent verbatim (an HTML error page, a non-JSON body). */
  text?: string;
  /** A binary body (media downloads). */
  body?: Uint8Array;
  /** A streamed body delivered one element per read (server-sent events). */
  chunks?: (string | Uint8Array)[];
  /** Real wall-clock delay before answering; an aborted request signal cuts it short. */
  delayMs?: number;
  /**
   * Reject the way fetch does when its AbortSignal fires: a DOMException named
   * "TimeoutError" (AbortSignal.timeout) or "AbortError" (a manual abort).
   */
  timeout?: true | "TimeoutError" | "AbortError";
  /** Reject the way undici does when the connection fails. */
  networkError?: true;
}

export interface RecordedCall {
  method: string;
  url: string;
  /** Lower-cased header names, as fetch normalises them. */
  headers: Record<string, string>;
  /** Text for string and URLSearchParams bodies, a Buffer for binary ones, null otherwise. */
  body: string | Buffer | null;
  /** A multipart body, kept as the FormData the adapter built. */
  form: FormData | null;
  signal: AbortSignal | null;
}

export interface Route {
  method: string;
  /** A string matches as a prefix of the full URL; a RegExp is tested against it. */
  url: string | RegExp;
  /**
   * One response answers every matching request; an array answers them in
   * order and fails loudly when exhausted; a function sees the call.
   */
  response: RecordedResponse | RecordedResponse[] | ((call: RecordedCall) => RecordedResponse);
}

export interface FetchMock {
  readonly calls: RecordedCall[];
  readonly unmatched: string[];
  /** Puts the real fetch back; throws if any request went unanswered. */
  restore(): void;
}

let active: FetchMock | null = null;

export function mockFetch(routes: Route[]): FetchMock {
  const realArtifactFetch = artifactTransport.fetch;
  if (active) throw new Error("[contract] mockFetch is already installed; restore the previous mock first");
  const calls: RecordedCall[] = [];
  const unmatched: string[] = [];
  const cursors = new Map<Route, number>();

  const fake = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const call = await record(input, init);
    calls.push(call);
    const route = routes.find((r) => r.method.toUpperCase() === call.method && matches(r.url, call.url));
    if (!route) {
      unmatched.push(`${call.method} ${call.url}`);
      throw new Error(`[contract] unmatched request: ${call.method} ${call.url}`);
    }
    let recorded: RecordedResponse;
    if (typeof route.response === "function") {
      recorded = route.response(call);
    } else if (Array.isArray(route.response)) {
      const index = cursors.get(route) ?? 0;
      if (index >= route.response.length) {
        unmatched.push(`${call.method} ${call.url} (route exhausted after ${index} responses)`);
        throw new Error(`[contract] route exhausted: ${call.method} ${call.url}`);
      }
      cursors.set(route, index + 1);
      recorded = route.response[index];
    } else {
      recorded = route.response;
    }
    return answer(recorded, call.signal);
  };

  globalThis.fetch = fake as typeof fetch;
  artifactTransport.fetch = fake as typeof artifactTransport.fetch;
  let restored = false;
  const mock: FetchMock = {
    calls,
    unmatched,
    restore() {
      if (!restored) {
        restored = true;
        globalThis.fetch = realFetch;
        artifactTransport.fetch = realArtifactFetch;
        active = null;
      }
      if (unmatched.length) {
        throw new Error(`[contract] ${unmatched.length} request(s) matched no recorded response:\n  ${unmatched.join("\n  ")}`);
      }
    },
  };
  active = mock;
  return mock;
}

/** Installs the mock for the duration of `fn`, then restores it (and fails on unmatched requests). */
export async function withFetch<T>(routes: Route[], fn: (mock: FetchMock) => Promise<T>): Promise<T> {
  const mock = mockFetch(routes);
  try {
    return await fn(mock);
  } finally {
    mock.restore();
  }
}

function matches(pattern: string | RegExp, url: string): boolean {
  return typeof pattern === "string" ? url.startsWith(pattern) : pattern.test(url);
}

async function record(input: string | URL | Request, init?: RequestInit): Promise<RecordedCall> {
  const request = input instanceof Request ? input : null;
  const url = request ? request.url : input instanceof URL ? input.href : String(input);
  const method = (init?.method ?? request?.method ?? "GET").toUpperCase();
  const headers = new Headers(request?.headers);
  new Headers(init?.headers).forEach((value, key) => headers.set(key, value));

  const raw: unknown = init?.body ?? (request?.body ? await request.arrayBuffer() : null);
  let body: string | Buffer | null = null;
  let form: FormData | null = null;
  if (raw === null || raw === undefined) {
    // no body
  } else if (typeof raw === "string") {
    body = raw;
  } else if (raw instanceof URLSearchParams) {
    body = raw.toString();
  } else if (raw instanceof FormData) {
    form = raw;
  } else if (raw instanceof Blob) {
    body = Buffer.from(await raw.arrayBuffer());
  } else if (raw instanceof ArrayBuffer) {
    body = Buffer.from(new Uint8Array(raw));
  } else if (ArrayBuffer.isView(raw)) {
    body = Buffer.from(new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength));
  } else if (raw instanceof ReadableStream) {
    body = Buffer.from(await new Response(raw).arrayBuffer());
  } else {
    throw new Error(`[contract] unsupported request body type for ${method} ${url}`);
  }

  return {
    method,
    url,
    headers: Object.fromEntries(headers.entries()),
    body,
    form,
    signal: init?.signal ?? request?.signal ?? null,
  };
}

async function answer(recorded: RecordedResponse, signal: AbortSignal | null): Promise<Response> {
  if (recorded.delayMs) await wait(recorded.delayMs, signal);
  if (recorded.timeout) {
    const name = recorded.timeout === true ? "TimeoutError" : recorded.timeout;
    throw new DOMException(
      name === "TimeoutError" ? "The operation was aborted due to timeout" : "This operation was aborted",
      name,
    );
  }
  if (recorded.networkError) throw new TypeError("fetch failed");

  const status = recorded.status ?? 200;
  const headers = new Headers(recorded.headers);
  let body: BodyInit | null = null;
  if (recorded.json !== undefined) {
    body = JSON.stringify(recorded.json);
    if (!headers.has("content-type")) headers.set("content-type", "application/json");
  } else if (recorded.text !== undefined) {
    body = recorded.text;
  } else if (recorded.body) {
    body = new Uint8Array(recorded.body);
  } else if (recorded.chunks) {
    body = streamOf(recorded.chunks);
  }
  if (status === 204 || status === 304) body = null;
  return new Response(body, { status, headers });
}

function streamOf(chunks: (string | Uint8Array)[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  let i = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (i >= chunks.length) {
        controller.close();
        return;
      }
      const chunk = chunks[i++];
      controller.enqueue(typeof chunk === "string" ? encoder.encode(chunk) : new Uint8Array(chunk));
    },
  });
}

function wait(ms: number, signal: AbortSignal | null): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = realSetTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

// ---------------------------------------------------------------------------
// Assertion helpers
// ---------------------------------------------------------------------------

/** The call's JSON body. */
export function jsonBody<T = Record<string, unknown>>(call: RecordedCall): T {
  if (typeof call.body !== "string") throw new Error(`[contract] ${call.method} ${call.url} has no text body`);
  return JSON.parse(call.body) as T;
}

/** The call's form-encoded body. */
export function formBody(call: RecordedCall): URLSearchParams {
  if (typeof call.body !== "string") throw new Error(`[contract] ${call.method} ${call.url} has no form body`);
  return new URLSearchParams(call.body);
}

/** Resolves to what `promise` rejected with; fails if it resolved. */
export async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (err) {
    return err;
  }
  throw new Error("[contract] expected the call to reject, but it resolved");
}

/**
 * Collapses retry backoff: every setTimeout of `thresholdMs` or more fires on
 * the next turn instead, and its requested delay is recorded. Adapters that
 * sleep between attempts then finish in milliseconds, and the test can still
 * assert that they backed off. The harness's own `delayMs` is unaffected.
 */
export function skipBackoff(thresholdMs = 1000): { delays: number[]; restore(): void } {
  const delays: number[] = [];
  const patched = (handler: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    if (typeof ms === "number" && ms >= thresholdMs) {
      delays.push(ms);
      return realSetTimeout(handler, 0, ...args);
    }
    return realSetTimeout(handler, ms, ...args);
  };
  globalThis.setTimeout = patched as unknown as typeof globalThis.setTimeout;
  return {
    delays,
    restore() {
      globalThis.setTimeout = realSetTimeout;
    },
  };
}

/** Sets (or, for undefined, deletes) environment variables. Call before importing env.ts. */
export function setEnv(values: Record<string, string | undefined>): void {
  for (const [name, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------
// tsx compiles this package's .ts to CommonJS (no "type": "module"), where __dirname exists;
// the import.meta branch keeps the harness working if that ever changes.
const HERE = typeof __dirname === "string" ? __dirname : path.dirname(fileURLToPath(import.meta.url));
const FIXTURES = path.join(HERE, "fixtures");

/** A recorded response body: ./fixtures/<provider>/<name>.json, parsed fresh on every call. */
export function fixture<T = unknown>(provider: string, name: string): T {
  return JSON.parse(readFileSync(path.join(FIXTURES, provider, `${name}.json`), "utf8")) as T;
}
