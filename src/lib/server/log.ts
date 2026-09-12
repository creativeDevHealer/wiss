import "server-only";
import { trace } from "@opentelemetry/api";
import { env } from "./env";

/**
 * Structured logging with a redaction filter. §19.1
 *
 * One JSON object per line, correlated by trace id, with a filter that runs on
 * every field before anything is written:
 *
 *   secrets     values under keys that name a credential — tokens, passwords,
 *               signatures, cookies, API keys, encrypted columns — are dropped
 *               whatever they contain;
 *   content     transcript text, summaries, questions, answers, message bodies
 *               are replaced by their length. §19.1 is explicit: transcript
 *               content never enters logs, because a log store is the least
 *               controlled place it could land;
 *   patterns    inside any remaining string: JWTs, bearer credentials, signed
 *               URL query parameters, provider keys, email addresses and phone
 *               numbers are masked.
 *
 * Debugging references ids and offsets instead. An engineer who needs the text
 * reads it through the application, which writes an audit row (NFR-034).
 *
 * Every area should log through this module rather than `console.*`, so the
 * filter cannot be bypassed by accident.
 */

export type LogLevel = "debug" | "info" | "warn" | "error";
export type LogFields = Record<string, unknown>;

const RANK: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

/** Keys whose values never leave the process. */
const SECRET_KEY =
  /(pass(word|phrase)?|secret|token|authori[sz]ation|cookie|api[_-]?key|signature|^sig$|private[_-]?key|otp|verifier|credential|_enc$|^kek$|^dek$)/i;

/** Keys that hold meeting or message content. Replaced by a length. */
const CONTENT_KEY =
  /^(text|text_original|transcript|content|body|html|summary|overview|question|answer|quote|prompt|messages?|utterances?|rationale|notes?|excerpt|segments?|context|business_context|objective)$/i;

/** Masks applied inside every string that survives the key rules. */
const PATTERNS: [RegExp, string][] = [
  // JSON Web Tokens: three base64url segments, the first a JSON header.
  [/\beyJ[\w-]{6,}\.[\w-]{6,}\.[\w-]+/g, "[jwt]"],
  [/\b(Bearer|Basic)\s+[\w.~+/=-]+/gi, "$1 [redacted]"],
  // Credentials carried in a URL: signed media links, OAuth callbacks.
  [/([?&](?:sig|signature|token|access_token|refresh_token|id_token|code|key|apikey|api_key|secret)=)[^&\s#"']+/gi, "$1[redacted]"],
  // Provider key formats (Stripe sk_/rk_/whsec_, Resend re_, Slack, GitHub).
  [/\b(?:sk|rk|pk|whsec|re|xox[abprs]|ghp|gho)_[A-Za-z0-9_-]{8,}/g, "[key]"],
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[email]"],
  // E.164, and Israeli local formats (050-123-4567, 03 123 4567).
  [/\+\d[\d\s-]{7,16}\d/g, "[phone]"],
  [/\b0(?:5\d|7\d|[23489])[-\s]?\d{3}[-\s]?\d{4}\b/g, "[phone]"],
];

const MAX_STRING = 1000;
const MAX_ITEMS = 50;
const MAX_DEPTH = 6;

/** Masks credentials and personal data inside one string. */
export function redactString(input: string): string {
  let out = input;
  for (const [pattern, replacement] of PATTERNS) out = out.replace(pattern, replacement);
  if (out.length > MAX_STRING) {
    // A string this long in a log line is almost always content (a transcript
    // chunk, a model response). Keep the head for context, drop the rest.
    out = `${out.slice(0, 200)}… [truncated ${out.length - 200} chars]`;
  }
  return out;
}

/**
 * Applies the filter to any value. Exported for tests and for code that must
 * hand a value to something other than this logger (a span attribute, say).
 */
export function redact(value: unknown, key?: string, depth = 0): unknown {
  if (value === null || value === undefined) return value;
  if (key !== undefined) {
    if (SECRET_KEY.test(key)) return "[redacted]";
    if (CONTENT_KEY.test(key)) {
      if (typeof value === "string") return `[content ${value.length} chars]`;
      if (typeof value === "number" || typeof value === "boolean") return value;
      return "[content]";
    }
  }
  if (typeof value === "string") return redactString(value);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "function" || typeof value === "symbol") return undefined;
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Uint8Array) return `[bytes ${value.byteLength}]`;
  if (value instanceof Error) return errorFields(value, depth);
  if (depth >= MAX_DEPTH) return "[depth]";
  if (Array.isArray(value)) {
    const items = value.slice(0, MAX_ITEMS).map((v) => redact(v, undefined, depth + 1));
    if (value.length > MAX_ITEMS) items.push(`[+${value.length - MAX_ITEMS} more]`);
    return items;
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    let n = 0;
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (n++ >= MAX_ITEMS) {
        out["…"] = "[more keys]";
        break;
      }
      const r = redact(v, k, depth + 1);
      if (r !== undefined) out[k] = r;
    }
    return out;
  }
  return String(value);
}

/** An error as loggable fields: name, redacted message, code, and — outside production — a redacted stack. */
export function errorFields(err: unknown, depth = 0): Record<string, unknown> {
  if (!(err instanceof Error)) return { message: redact(String(err)) };
  const fields: Record<string, unknown> = { name: err.name, message: redactString(err.message) };
  const code = (err as { code?: unknown }).code;
  if (typeof code === "string" || typeof code === "number") fields.code = code;
  if (!env.isProduction && err.stack) fields.stack = redactString(err.stack.split("\n").slice(0, 8).join("\n"));
  const cause = (err as { cause?: unknown }).cause;
  if (cause !== undefined && depth < 2) fields.cause = errorFields(cause, depth + 1);
  return fields;
}

function threshold(): LogLevel {
  const configured = env.logLevel as LogLevel;
  return configured in RANK ? configured : "info";
}

function traceFields(): Record<string, string> {
  const ctx = trace.getActiveSpan()?.spanContext();
  if (!ctx || !ctx.traceId || /^0+$/.test(ctx.traceId)) return {};
  return { trace_id: ctx.traceId, span_id: ctx.spanId };
}

function emit(level: LogLevel, msg: string, bindings: LogFields, fields?: LogFields): void {
  if (RANK[level] < RANK[threshold()]) return;
  const merged = { ...bindings, ...(fields ?? {}) };
  const line: Record<string, unknown> = {
    ts: new Date().toISOString(),
    level,
    msg: redactString(msg),
    service: env.otelServiceName,
    ...traceFields(),
    ...(redact(merged) as Record<string, unknown>),
  };
  let text: string;
  try {
    text = JSON.stringify(line);
  } catch {
    text = JSON.stringify({ ts: line.ts, level, msg: line.msg, note: "fields were not serialisable" });
  }
  // stderr for what a human should look at, stdout for the rest — the split
  // most log shippers already key their severity on.
  if (level === "error" || level === "warn") console.error(text);
  else console.log(text);
}

export interface Logger {
  debug(msg: string, fields?: LogFields): void;
  info(msg: string, fields?: LogFields): void;
  warn(msg: string, fields?: LogFields): void;
  error(msg: string, fields?: LogFields): void;
  /** A logger that adds `bindings` to every line — a module, a queue, a job id. */
  child(bindings: LogFields): Logger;
}

function make(bindings: LogFields): Logger {
  return {
    debug: (msg, fields) => emit("debug", msg, bindings, fields),
    info: (msg, fields) => emit("info", msg, bindings, fields),
    warn: (msg, fields) => emit("warn", msg, bindings, fields),
    error: (msg, fields) => emit("error", msg, bindings, fields),
    child: (more) => make({ ...bindings, ...more }),
  };
}

export const log: Logger = make({});
