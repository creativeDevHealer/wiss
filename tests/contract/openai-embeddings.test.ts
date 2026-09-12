/**
 * Contract: OpenAI Embeddings as adapters/embeddings.ts calls it
 * (LLM_BASE_URL=https://api.openai.com/v1, EMBEDDING_MODEL=text-embedding-3-small).
 *
 * Pins POST /embeddings (bearer key, model, input, dimensions: 1536); the
 * mapping of `data[]` back into input order by `index`; the width check
 * against app.embeddings' vector(1536); and the EmbeddingsError the adapter
 * throws — retryable for timeouts, aborts, 429/5xx and malformed or partial
 * payloads, not for 4xx or a wrong width — whose message carries the status
 * and provider code, never the provider's text.
 *
 * Fixtures follow OpenAI's documented embedding list object
 * ({object:"list", data:[{object:"embedding", index, embedding}], model, usage})
 * and its error envelope. The 1536 floats per vector are generated in code
 * and spliced into the recorded envelope rather than stored.
 */
// Configuration before the modules read it — must stay the first import.
import "./env/openai-embeddings";
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DIMENSIONS,
  embeddings,
  EmbeddingsError,
  isRetryableEmbeddingsError,
} from "../../src/lib/server/adapters/embeddings";
import { fixture, jsonBody, rejection, withFetch, type RecordedResponse } from "./harness";

const ENDPOINT = "https://api.openai.com/v1/embeddings";
const TEXTS = ["דנה כהן: הצעת המחיר תישלח עד יום חמישי", "יוסי לוי: המספרים של הרבעון נראים טוב"];

/** A deterministic unit vector. */
function vector(seed: number, dims: number = DIMENSIONS): number[] {
  const raw = Array.from({ length: dims }, (_, i) => Math.sin(seed * 12.9898 + i * 78.233));
  const norm = Math.sqrt(raw.reduce((sum, x) => sum + x * x, 0));
  return raw.map((x) => x / norm);
}

/** The recorded envelope (data deliberately out of index order), vectors filled in. */
function recorded(dims: number = DIMENSIONS) {
  const body = fixture<{ data: { index: number; embedding: number[] }[] }>("openai", "embeddings");
  for (const item of body.data) item.embedding = vector(item.index + 1, dims);
  return body;
}

test("posts model, input and dimensions:1536 with the bearer key", async () => {
  assert.equal(DIMENSIONS, 1536);
  await withFetch([{ method: "POST", url: ENDPOINT, response: { json: recorded() } }], async (mock) => {
    await embeddings().embed(TEXTS);

    assert.equal(mock.calls.length, 1);
    const [call] = mock.calls;
    assert.equal(call.method, "POST");
    assert.equal(call.url, ENDPOINT);
    assert.equal(call.headers.authorization, "Bearer test-key");
    assert.equal(call.headers["content-type"], "application/json");
    assert.ok(call.signal, "the request is bounded by an abort signal");
    assert.deepEqual(jsonBody(call), { model: "text-embedding-3-small", input: TEXTS, dimensions: 1536 });
  });
});

test("returns one 1536-wide vector per input, in input order whatever order data[] arrives in", async () => {
  await withFetch([{ method: "POST", url: ENDPOINT, response: { json: recorded() } }], async () => {
    const vectors = await embeddings().embed(TEXTS);
    assert.equal(embeddings().name, "text-embedding-3-small");
    assert.equal(vectors.length, 2);
    assert.ok(vectors.every((v) => v.length === DIMENSIONS));
    assert.deepEqual(vectors[0], vector(1), "index 0 first");
    assert.deepEqual(vectors[1], vector(2));
  });
});

test("no input, no request", async () => {
  await withFetch([], async (mock) => {
    assert.deepEqual(await embeddings().embed([]), []);
    assert.equal(mock.calls.length, 0);
  });
});

test("a vector of the wrong width is a non-retryable EmbeddingsError naming the column", async () => {
  await withFetch([{ method: "POST", url: ENDPOINT, response: { json: recorded(3072) } }], async () => {
    const err = await rejection(embeddings().embed(TEXTS));
    assert.ok(err instanceof EmbeddingsError);
    assert.equal(err.retryable, false, "a model mismatch does not fix itself");
    assert.match(err.message, /3072 dimensions/);
    assert.match(err.message, /vector\(1536\)/);
  });
});

test("an empty, partial or malformed payload is a retryable EmbeddingsError, never a silent result", async () => {
  const good = recorded();
  const cases: [string, RecordedResponse][] = [
    ["no data[]", { json: { object: "list", model: "text-embedding-3-small" } }],
    ["empty data[]", { json: { ...good, data: [] } }],
    ["one vector for two inputs", { json: { ...good, data: good.data.slice(0, 1) } }],
    ["a repeated index", { json: { ...good, data: [good.data[0], good.data[0]] } }],
    ["vectors that are not numbers", { json: { ...good, data: good.data.map((d) => ({ index: d.index, embedding: "AAAA" })) } }],
    ["an empty vector", { json: { ...good, data: good.data.map((d) => ({ index: d.index, embedding: [] })) } }],
    ["a 200 that is not JSON", { text: "<html><body>upstream reset</body></html>", headers: { "content-type": "text/html" } }],
  ];
  for (const [label, response] of cases) {
    await withFetch([{ method: "POST", url: ENDPOINT, response }], async (mock) => {
      const err = await rejection(embeddings().embed(TEXTS));
      assert.ok(err instanceof EmbeddingsError, label);
      assert.equal(err.retryable, true, label);
      assert.equal(err.message, "Embeddings returned a malformed payload", label);
      assert.equal(mock.calls.length, 1, label);
    });
  }
});

test("429 and 5xx are retryable EmbeddingsErrors carrying status and provider code, not the provider's text", async () => {
  for (const [status, name, message] of [
    [429, "error-429", "Embeddings 429 (rate_limit_exceeded)"],
    [500, "error-500", "Embeddings 500 (server_error)"],
  ] as const) {
    await withFetch(
      [{ method: "POST", url: ENDPOINT, response: { status, headers: { "retry-after": "1" }, json: fixture("openai", name) } }],
      async (mock) => {
        const err = await rejection(embeddings().embed(TEXTS));
        assert.ok(err instanceof EmbeddingsError, `status ${status}`);
        assert.equal(err.retryable, true);
        assert.equal(isRetryableEmbeddingsError(err), true);
        assert.equal(err.message, message);
        assert.equal(mock.calls.length, 1, "no retry inside the adapter");
      },
    );
  }
});

test("400, 401 and 403 are non-retryable EmbeddingsErrors that do not carry the provider's message", async () => {
  for (const status of [400, 401, 403]) {
    await withFetch([{ method: "POST", url: ENDPOINT, response: { status, json: fixture("openai", "error-401") } }], async () => {
      const err = await rejection(embeddings().embed(TEXTS));
      assert.ok(err instanceof EmbeddingsError, `status ${status}`);
      assert.equal(err.retryable, false);
      assert.equal(isRetryableEmbeddingsError(err), false);
      assert.equal(err.message, `Embeddings ${status} (invalid_api_key)`);
      assert.ok(!err.message.includes("Incorrect API key"));
    });
  }
});

test("a timeout, an abort or a dropped connection is a retryable EmbeddingsError", { timeout: 5_000 }, async () => {
  const cases: [string, RecordedResponse, string][] = [
    ["timeout", { delayMs: 20, timeout: "TimeoutError" }, "Embeddings request timed out"],
    ["abort", { timeout: "AbortError" }, "Embeddings request was aborted"],
    ["network", { networkError: true }, "Embeddings provider unreachable"],
  ];
  for (const [label, response, message] of cases) {
    await withFetch([{ method: "POST", url: ENDPOINT, response }], async () => {
      const err = await rejection(embeddings().embed(TEXTS));
      assert.ok(err instanceof EmbeddingsError, label);
      assert.equal(err.retryable, true, label);
      assert.equal(err.message, message, label);
    });
  }
});
