import "server-only";
import { createHash } from "node:crypto";
import { env } from "../env";
import { log } from "../log";
import { problem } from "../problem";
import { parseObject, readRefusal, transportKind } from "./failure";

/**
 * Embedding adapter. §11.1
 *
 * The dimension is a schema constraint, not a preference: `app.embeddings.embedding`
 * is `vector(1536)`, and appendix 25.3 says EMBEDDING_MODEL must match it or the
 * column changes. `DIMENSIONS` below is checked against every vector returned,
 * so a model swap that silently changes width fails at the adapter rather than
 * at the insert — where the error would be a Postgres type message pointing at
 * the wrong layer.
 */

export const DIMENSIONS = 1536;

export interface EmbeddingAdapter {
  readonly name: string;
  embed(texts: string[]): Promise<number[][]>;
}

/**
 * A failed embedding call, classified like the other adapters' errors so the
 * caller's retry policy can decide. Timeouts, aborts, 408/429/5xx and a
 * malformed payload are retryable; a refused credential, a bad request and a
 * vector of the wrong width are not — retrying cannot change them. The message
 * is ours (status and provider code at most); the provider's text is logged.
 */
export class EmbeddingsError extends Error {
  readonly retryable: boolean;
  constructor(message: string, retryable: boolean) {
    super(message);
    this.name = "EmbeddingsError";
    this.retryable = retryable;
  }
}

export function isRetryableEmbeddingsError(err: unknown): boolean {
  return err instanceof EmbeddingsError ? err.retryable : false;
}

/**
 * `data[]` back in input order, or null unless it holds exactly one non-empty
 * numeric vector per input under distinct indexes. A short or partial answer
 * is not an embedding of every chunk; storing it would silently lose some.
 */
function readVectors(json: Record<string, unknown> | null, expected: number): number[][] | null {
  const data = json?.data;
  if (!Array.isArray(data) || data.length !== expected) return null;
  const out: number[][] = new Array(expected);
  for (const item of data as { index?: unknown; embedding?: unknown }[]) {
    const index = item?.index;
    const vector = item?.embedding;
    if (typeof index !== "number" || !Number.isInteger(index) || index < 0 || index >= expected || out[index]) return null;
    if (!Array.isArray(vector) || !vector.length || !vector.every((v) => typeof v === "number" && Number.isFinite(v))) {
      return null;
    }
    out[index] = vector as number[];
  }
  return out;
}

function openAiAdapter(): EmbeddingAdapter {
  return {
    name: env.embeddingModel,
    async embed(texts) {
      if (!env.llmApiKey) throw problem.notConfigured("Retrieval (LLM_API_KEY)");
      if (texts.length === 0) return [];

      let res: Response;
      let text = "";
      try {
        res = await fetch(`${env.llmBaseUrl}/embeddings`, {
          method: "POST",
          headers: { authorization: `Bearer ${env.llmApiKey}`, "content-type": "application/json" },
          body: JSON.stringify({
            model: env.embeddingModel,
            input: texts,
            dimensions: DIMENSIONS,
          }),
          signal: AbortSignal.timeout(60_000),
        });
        if (res.ok) text = await res.text();
      } catch (err) {
        const kind = transportKind(err);
        log.warn("embeddings request did not complete", { kind, inputs: texts.length });
        throw new EmbeddingsError(
          kind === "timeout"
            ? "Embeddings request timed out"
            : kind === "aborted"
              ? "Embeddings request was aborted"
              : "Embeddings provider unreachable",
          true,
        );
      }
      if (!res.ok) {
        const { detail } = await readRefusal("embeddings", res);
        throw new EmbeddingsError(`Embeddings ${detail}`, res.status === 408 || res.status === 429 || res.status >= 500);
      }

      const ordered = readVectors(parseObject(text), texts.length);
      if (!ordered) {
        // Plausibly transient (a proxy page, a truncated body): the caller's
        // retry may well succeed. Never a silent partial result.
        log.warn("embeddings returned a malformed payload", { status: res.status, bytes: text.length, inputs: texts.length });
        throw new EmbeddingsError("Embeddings returned a malformed payload", true);
      }

      for (const vector of ordered) {
        if (vector.length !== DIMENSIONS) {
          throw new EmbeddingsError(
            `${env.embeddingModel} returned ${vector.length} dimensions, ` +
              `but app.embeddings.embedding is vector(${DIMENSIONS}). ` +
              `Change EMBEDDING_MODEL back, or migrate the column.`,
            false,
          );
        }
      }
      return ordered;
    },
  };
}

/**
 * Deterministic stub: a hashed bag-of-words projection.
 *
 * Not semantically meaningful, but stable — the same text always produces the
 * same vector, and texts sharing words land nearer each other than texts that
 * do not. That is enough to exercise chunking, the tenant predicate, rank
 * fusion and the citation gate without an account.
 */
function stubAdapter(): EmbeddingAdapter {
  return {
    name: "stub/hashed-bow-v1",
    async embed(texts) {
      return texts.map((text) => {
        const vector = new Array<number>(DIMENSIONS).fill(0);
        for (const token of text.toLowerCase().split(/\s+/).filter(Boolean)) {
          const digest = createHash("sha256").update(token).digest();
          for (let i = 0; i < 4; i++) {
            const slot = digest.readUInt32BE(i * 4) % DIMENSIONS;
            vector[slot] += 1;
          }
        }
        const norm = Math.hypot(...vector) || 1;
        return vector.map((v) => v / norm);
      });
    },
  };
}

let cached: EmbeddingAdapter | null = null;

export function embeddings(): EmbeddingAdapter {
  if (cached) return cached;
  cached = env.useStubProviders ? stubAdapter() : openAiAdapter();
  return cached;
}

/** pgvector's literal form. */
export function toVector(values: number[]): string {
  return `[${values.join(",")}]`;
}
