import "server-only";
import { log } from "../log";

/**
 * Provider refusals as operator detail. Shared by the llm, embeddings, asr and
 * bot adapters.
 *
 * What a provider writes when it refuses a request is English prose that can
 * quote what it was sent — a key fragment, an organisation id, a transcript
 * line. An adapter's error message travels a long way (a session's
 * failure_detail, the job row, the span), so it carries the status and the
 * provider's machine code at most. The full body goes to the log, whose filter
 * redacts it (log.ts).
 */

/** The machine code in a provider's error body, whichever envelope it uses; null when there is none. */
export function providerErrorCode(body: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const o = parsed as Record<string, unknown>;
  const error = o.error && typeof o.error === "object" ? (o.error as Record<string, unknown>) : null;
  const first =
    Array.isArray(o.detail) && o.detail[0] && typeof o.detail[0] === "object"
      ? (o.detail[0] as Record<string, unknown>)
      : null;
  // OpenAI {error:{code,type}}, Deepgram {err_code}, FastAPI/Vexa {detail:[{type}]}.
  for (const candidate of [error?.code, error?.type, o.err_code, o.error_code, o.code, first?.type]) {
    if (typeof candidate === "string" && /^[\w .:-]{1,64}$/.test(candidate.trim())) return candidate.trim();
    if (typeof candidate === "number" && Number.isInteger(candidate)) return String(candidate);
  }
  return null;
}

/** "401 (invalid_api_key)": the part of a refusal that is safe to keep. */
export function operatorDetail(status: number, code: string | null): string {
  return code ? `${status} (${code})` : String(status);
}

/** Logs a refused response's body through the redacting logger, and returns its operator detail. */
export function noteRefusal(
  provider: string,
  status: number,
  body: string,
  fields: Record<string, unknown> = {},
): { detail: string; code: string | null } {
  const code = providerErrorCode(body);
  log.warn("provider refused a request", { provider, status, provider_code: code, provider_response: body, ...fields });
  return { detail: operatorDetail(status, code), code };
}

/** noteRefusal for a response whose body has not been read yet. */
export async function readRefusal(
  provider: string,
  res: Response,
  fields: Record<string, unknown> = {},
): Promise<{ detail: string; code: string | null; body: string }> {
  const body = await res.text().catch(() => "");
  return { ...noteRefusal(provider, res.status, body, fields), body };
}

/** What a rejection from fetch, or from reading its body, was. */
export function transportKind(err: unknown): "timeout" | "aborted" | "network" {
  const name = err && typeof err === "object" ? (err as { name?: unknown }).name : undefined;
  return name === "TimeoutError" ? "timeout" : name === "AbortError" ? "aborted" : "network";
}

/** A success body as a JSON object, or null when it is not one. */
export function parseObject(body: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(body);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}
