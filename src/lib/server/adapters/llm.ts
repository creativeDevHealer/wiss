import "server-only";
import { env } from "../env";
import { log } from "../log";
import { problem } from "../problem";
import { parseObject, readRefusal, transportKind } from "./failure";

/**
 * Language model adapter. [ADR-04], [ADR-09], §10.2
 *
 * Two things this interface exists to guarantee:
 *
 *   Constrained output. Every structured call requests strict JSON against a
 *   schema — and the same schema is then enforced *here*, locally, because a
 *   provider's "strict" mode is a request, not a guarantee (and an
 *   OpenAI-compatible endpoint behind LLM_BASE_URL may not implement it at
 *   all). The `citations` field is required at every level, which is what makes
 *   grounding enforceable rather than aspirational.
 *
 *   Attribution. Every call returns the exact model string and token counts,
 *   which the caller stores on the generated row. A regression is then
 *   attributable to a model version and a prompt version, and a re-run is
 *   reproducible.
 */

export interface LlmMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface LlmResult<T> {
  value: T;
  model: string;
  inputTokens: number | null;
  outputTokens: number | null;
}

export interface LlmAdapter {
  readonly name: string;
  /** Free-form completion. */
  complete(messages: LlmMessage[], options?: { model?: string; temperature?: number }): Promise<LlmResult<string>>;
  /** Strict-JSON completion requested against `schema`. §10.2 */
  structured<T>(
    messages: LlmMessage[],
    schema: { name: string; schema: Record<string, unknown> },
    options?: { model?: string; temperature?: number },
  ): Promise<LlmResult<T>>;
  /** Streamed prose, for chat answers over SSE (C13). */
  stream(
    messages: LlmMessage[],
    options?: { model?: string; temperature?: number },
  ): AsyncGenerator<string, { model: string }, undefined>;
}

export class LlmError extends Error {
  readonly retryable: boolean;
  constructor(message: string, retryable: boolean) {
    super(message);
    this.name = "LlmError";
    this.retryable = retryable;
  }
}

/**
 * §10.2 step 5: the output failed schema or grounding validation after the
 * permitted repair attempt. Not retryable — the same prompt over the same
 * transcript will fail the same way — and mapped to the closed-set failure
 * code `llm_invalid_output` by the caller, never surfaced as the validator's
 * message.
 */
export class LlmInvalidOutputError extends LlmError {
  readonly detail: string;
  constructor(detail: string) {
    super(`llm_invalid_output: ${detail}`, false);
    this.name = "LlmInvalidOutputError";
    this.detail = detail;
  }
}

/** The provider returned text that is not JSON: a schema failure, repairable. */
class OutputParseError extends Error {}

/**
 * A transport failure — a timeout, an abort, a dropped connection — as a
 * retryable LlmError, never the raw exception: the caller's retry policy keys
 * on `retryable`, and a TimeoutError carries none.
 */
function transportError(err: unknown, call: string): LlmError {
  const kind = transportKind(err);
  log.warn("LLM request did not complete", { call, kind });
  return new LlmError(
    kind === "timeout" ? "LLM request timed out" : kind === "aborted" ? "LLM request was aborted" : "LLM provider unreachable",
    true,
  );
}

// ---------------------------------------------------------------------------
// Local JSON-schema validation. §10.2 step 1
//
// The subset of JSON Schema the prompt schemas use — type (including unions
// with "null"), enum, required, properties, additionalProperties: false,
// items, min/maxItems, min/maxLength, minimum/maximum. Anything else in a
// schema is ignored rather than guessed at. The message names the path, which
// is what the repair prompt feeds back to the model.
// ---------------------------------------------------------------------------
export class SchemaViolation extends Error {}

type Schema = Record<string, unknown>;

function typeOf(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
  return typeof value;
}

export function validateJsonSchema(value: unknown, schema: Schema, path = "$"): void {
  const types = schema.type === undefined ? null : ([] as string[]).concat(schema.type as string | string[]);
  const actual = typeOf(value);
  if (types && !types.some((t) => t === actual || (t === "number" && actual === "integer"))) {
    throw new SchemaViolation(`${path}: expected ${types.join(" or ")}, got ${actual}`);
  }
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    throw new SchemaViolation(`${path}: must be one of ${schema.enum.join(", ")}`);
  }

  if (actual === "string") {
    const s = value as string;
    if (typeof schema.maxLength === "number" && s.length > schema.maxLength) {
      throw new SchemaViolation(`${path}: longer than ${schema.maxLength} characters (${s.length})`);
    }
    if (typeof schema.minLength === "number" && s.length < schema.minLength) {
      throw new SchemaViolation(`${path}: shorter than ${schema.minLength} characters`);
    }
  }

  if (actual === "number" || actual === "integer") {
    const n = value as number;
    if (typeof schema.minimum === "number" && n < schema.minimum) {
      throw new SchemaViolation(`${path}: below the minimum ${schema.minimum}`);
    }
    if (typeof schema.maximum === "number" && n > schema.maximum) {
      throw new SchemaViolation(`${path}: above the maximum ${schema.maximum}`);
    }
  }

  if (actual === "array") {
    const list = value as unknown[];
    if (typeof schema.minItems === "number" && list.length < schema.minItems) {
      throw new SchemaViolation(`${path}: expected at least ${schema.minItems} item(s)`);
    }
    if (typeof schema.maxItems === "number" && list.length > schema.maxItems) {
      throw new SchemaViolation(`${path}: expected at most ${schema.maxItems} item(s), got ${list.length}`);
    }
    if (schema.items && typeof schema.items === "object") {
      list.forEach((item, i) => validateJsonSchema(item, schema.items as Schema, `${path}[${i}]`));
    }
  }

  if (actual === "object") {
    const obj = value as Record<string, unknown>;
    const properties = (schema.properties ?? {}) as Record<string, Schema>;
    for (const key of (schema.required as string[] | undefined) ?? []) {
      if (!(key in obj)) throw new SchemaViolation(`${path}: missing required property "${key}"`);
    }
    for (const [key, child] of Object.entries(obj)) {
      if (key in properties) validateJsonSchema(child, properties[key], `${path}.${key}`);
      else if (schema.additionalProperties === false) {
        throw new SchemaViolation(`${path}: unexpected property "${key}"`);
      }
    }
  }
}

/**
 * The schema as it is checked locally when some top-level properties are
 * best-effort: the same, less their place in `required`.
 */
function withoutRequired(schema: Schema, keys: readonly string[]): Schema {
  if (!keys.length) return schema;
  const required = ((schema.required as string[] | undefined) ?? []).filter((k) => !keys.includes(k));
  return { ...schema, required };
}

/**
 * Removes each best-effort property that fails its own schema, so the rest of
 * the output is judged without it: an extra is either well-formed or absent.
 */
function dropInvalidExtras(value: unknown, schema: Schema, keys: readonly string[]): void {
  if (!keys.length || typeOf(value) !== "object") return;
  const obj = value as Record<string, unknown>;
  const properties = (schema.properties ?? {}) as Record<string, Schema>;
  for (const key of keys) {
    if (!(key in obj) || !(key in properties)) continue;
    try {
      validateJsonSchema(obj[key], properties[key], `$.${key}`);
    } catch {
      delete obj[key];
    }
  }
}

// ---------------------------------------------------------------------------
// OpenAI-compatible provider. Talks to any endpoint implementing /chat/completions,
// which is what keeps LLM_BASE_URL a configuration change rather than a rewrite.
// ---------------------------------------------------------------------------
function generationOptions(model: string, temperature: number) {
  // Final reasoning must not inherit live latency settings or send temperature
  // to a reasoning-only model. Pinned snapshots share the same capability.
  if (/^gpt-6(?:\.1)?-(?:astra|sol)(?:$|-)/.test(model)) return { reasoning_effort: "medium" };
  if (/^gpt-6-luna(?:$|-)/.test(model)) return { temperature, reasoning_effort: "none" };
  return { temperature };
}

function openAiAdapter(): LlmAdapter {
  const key = () => {
    if (!env.llmApiKey) throw problem.notConfigured("Summarisation (LLM_API_KEY)");
    return env.llmApiKey;
  };

  async function call(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    // Resolved first: a missing key is a configuration problem, not a transport one.
    const authorization = `Bearer ${key()}`;
    let res: Response;
    let text = "";
    try {
      res = await fetch(`${env.llmBaseUrl}/chat/completions`, {
        method: "POST",
        headers: { authorization, "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(120_000),
      });
      if (res.ok) text = await res.text();
    } catch (err) {
      throw transportError(err, "completion");
    }
    if (!res.ok) {
      // The provider's words go to the log; the error keeps status and code.
      const { detail } = await readRefusal("llm", res);
      // 429 and 5xx are worth another attempt; 4xx is a bug in our request and
      // retrying it just burns the rate limit.
      throw new LlmError(`LLM ${detail}`, res.status === 429 || res.status >= 500);
    }
    const json = parseObject(text);
    if (!json) {
      // A proxy's error page under a 200, or a body cut short: plausibly
      // transient, and never a completion.
      log.warn("LLM returned a malformed payload", { status: res.status, bytes: text.length });
      throw new LlmError("LLM returned a malformed payload", true);
    }
    return json;
  }

  function usage(json: Record<string, unknown>) {
    const u = json.usage as { prompt_tokens?: number; completion_tokens?: number } | undefined;
    return { inputTokens: u?.prompt_tokens ?? null, outputTokens: u?.completion_tokens ?? null };
  }

  function content(json: Record<string, unknown>): string {
    const choices = json.choices as { message?: { content?: string } }[] | undefined;
    const text = choices?.[0]?.message?.content;
    if (typeof text !== "string") throw new LlmError("LLM returned no content", true);
    return text;
  }

  return {
    name: "openai",

    async complete(messages, options = {}) {
      const model = options.model ?? env.llmSummaryModel;
      const json = await call({
        model,
        messages,
        ...generationOptions(model, options.temperature ?? 0.2),
      });
      return { value: content(json), model, ...usage(json) };
    },

    async structured<T>(messages: LlmMessage[], schema: { name: string; schema: Record<string, unknown> }, options: { model?: string; temperature?: number } = {}) {
      const model = options.model ?? env.llmSummaryModel;
      const json = await call({
        model,
        messages,
        ...generationOptions(model, options.temperature ?? 0),
        response_format: {
          type: "json_schema",
          json_schema: { name: schema.name, strict: true, schema: schema.schema },
        },
      });
      const text = content(json);
      let value: T;
      try {
        value = JSON.parse(text) as T;
      } catch {
        throw new OutputParseError("The response was not valid JSON.");
      }
      return { value, model, ...usage(json) };
    },

    async *stream(messages, options = {}) {
      const model = options.model ?? env.llmSummaryModel;
      const authorization = `Bearer ${key()}`;
      let res: Response;
      try {
        res = await fetch(`${env.llmBaseUrl}/chat/completions`, {
          method: "POST",
          headers: { authorization, "content-type": "application/json" },
          body: JSON.stringify({
            model,
            messages,
            ...generationOptions(model, options.temperature ?? 0.2),
            stream: true,
          }),
          signal: AbortSignal.timeout(120_000),
        });
      } catch (err) {
        throw transportError(err, "stream");
      }
      if (!res.ok) {
        const { detail } = await readRefusal("llm", res);
        throw new LlmError(`LLM stream ${detail}`, res.status === 429 || res.status >= 500);
      }
      if (!res.body) throw new LlmError("LLM stream returned no body", true);
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let produced = false;
      // A stream that closes having said nothing is an empty payload, not an
      // empty answer: the caller would otherwise show the user a blank reply.
      const empty = () => new LlmError("LLM stream ended without content", true);
      while (true) {
        let chunk: Awaited<ReturnType<typeof reader.read>>;
        try {
          chunk = await reader.read();
        } catch (err) {
          throw transportError(err, "stream");
        }
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.startsWith("data: ")) continue;
          const data = line.slice(6).trim();
          if (data === "[DONE]") {
            if (!produced) throw empty();
            return { model };
          }
          try {
            const parsed = JSON.parse(data) as { choices?: { delta?: { content?: string } }[] };
            const delta = parsed.choices?.[0]?.delta?.content;
            if (delta) {
              produced = true;
              yield delta;
            }
          } catch {
            /* a partial frame; the next read completes it */
          }
        }
      }
      if (!produced) throw empty();
      return { model };
    },
  };
}

// ---------------------------------------------------------------------------
// Deterministic stub. Selected only by USE_STUB_PROVIDERS, never by a missing
// key — see env.ts on why a credential-shaped fallback is a trap.
//
// It returns structurally valid, citation-bearing output built from the input,
// so the validation pipeline of §10.2, the delivery path and the UI can all be
// exercised end to end without a provider account.
// ---------------------------------------------------------------------------
function stubAdapter(): LlmAdapter {
  const model = "stub/deterministic-v1";

  /** The live window's lines, "[mm:ss] text", timestamps stripped. */
  function liveLines(whole: string, marker: RegExp): string[] {
    const at = whole.search(marker);
    if (at < 0) return [];
    return whole
      .slice(at)
      .split("\n")
      .slice(1)
      .map((l) => l.replace(/^\[[^\]]*\]\s*/, "").trim())
      .filter(Boolean);
  }

  /**
   * The live assistant: silent unless the conversation carries a trigger it
   * can recognise, or the user asked. Deterministic, so a test can say which.
   */
  function suggestion(whole: string) {
    const lines = liveLines(whole, /\nRecent conversation[^\n]*:/);
    const last = lines.at(-1) ?? "";
    const forced = whole.includes('pressed "help me now"');
    const doc = whole.match(/\[doc: ([^\]]+)\]/)?.[1] ?? null;
    const quote = (s: string) => `"${s.slice(0, 80)}"`;
    const pricing = lines.find((l) => /מחיר|תמחור|עלות|תקציב|price|pricing|cost|budget|₪/i.test(l));
    if (pricing) {
      return {
        should_suggest: true,
        trigger: "pricing_raised",
        text: doc ? "הציגו את המחיר מתוך המחירון, ושאלו איזה היקף מתאים להם." : "שאלו מה התקציב שהם מכוונים אליו לפני שתציעו מחיר.",
        rationale: `עלה נושא המחיר: ${quote(pricing)}`,
        source_document: doc,
      };
    }
    if (/\?\s*$/.test(last)) {
      return {
        should_suggest: true,
        trigger: "direct_question",
        text: "ענו בקצרה, ואז שאלו מה הכי חשוב להם בתשובה.",
        rationale: `נשאלה שאלה: ${quote(last)}`,
        source_document: null,
      };
    }
    if (forced && lines.length) {
      return {
        should_suggest: true,
        trigger: "manual",
        text: "סכמו במשפט מה ששמעתם עד עכשיו, ושאלו מה הצעד הבא מבחינתם.",
        rationale: `ביקשתם עזרה. הדבר האחרון שנאמר: ${quote(last)}`,
        source_document: null,
      };
    }
    return { should_suggest: false, trigger: "manual", text: "", rationale: "", source_document: null };
  }

  /** `[id] Speaker: text` pairs from the transcript part of a prompt, never its instructions. */
  function transcriptLines(whole: string): { id: string; text: string }[] {
    const marker = whole.search(/\n(Transcript|Retrieved excerpts|Recent conversation):/);
    const source = marker >= 0 ? whole.slice(marker) : whole;
    return [...source.matchAll(/\[([0-9A-HJKMNP-TV-Z]{26})\]\s*(?:[^:\n]{0,40}:)?\s*([^\n]+)/g)].map((m) => ({
      id: m[1],
      text: m[2].trim(),
    }));
  }

  /**
   * A question answered the way a careful model would: from the line sharing
   * the most words with it, or honestly not at all. Derived-artefact requests
   * (a recap, an email draft) always have material to work from.
   */
  function stubAnswer(whole: string): { found: boolean; text: string; id: string | null } {
    const lines = transcriptLines(whole);
    if (!lines.length) return { found: false, text: "", id: null };
    const artefact = /client-ready recap|follow-up email|every question the other side/.test(whole);
    if (artefact) return { found: true, text: lines[0].text.slice(0, 300), id: lines[0].id };

    const question = whole.match(/\nQuestion(?: or request)?:\n([^\n]+)/)?.[1] ?? "";
    const fold = (s: string) => s.toLowerCase().replace(/[ךםןףץ]/g, (c) => ({ ך: "כ", ם: "מ", ן: "נ", ף: "פ", ץ: "צ" })[c] ?? c);
    const words = new Set(
      fold(question)
        .split(/[^\p{L}\p{N}]+/u)
        .filter((w) => w.length > 2),
    );
    let best: { id: string; text: string; score: number } | null = null;
    for (const line of lines) {
      const text = fold(line.text);
      let score = 0;
      for (const w of words) if (text.includes(w) || (w.length > 4 && text.includes(w.slice(1)))) score++;
      if (score > 0 && (!best || score > best.score)) best = { ...line, score };
    }
    return best ? { found: true, text: best.text.slice(0, 300), id: best.id } : { found: false, text: "", id: null };
  }

  function synthesise<T>(schema: { name: string; schema: Record<string, unknown> }, messages: LlmMessage[]): T {
    const whole = messages.map((m) => m.content).join("\n");
    if (schema.name === "assistant_suggestion") return suggestion(whole) as T;
    if (schema.name === "interim_recap") {
      const lines = liveLines(whole, /\nConversation so far:/);
      return { points: lines.slice(0, 3).map((l) => l.slice(0, 160)) } as T;
    }
    if (schema.name === "live_meeting_notes") {
      const input = JSON.parse(messages.find(m => m.role === "user")?.content ?? "{}");
      const points: string[] = (input.transcript ?? []).map((line: { text: string }) => line.text.slice(0, 600));
      return {
        summary: points.slice(0, 2).join(" ").slice(0, 1600),
        key_points: [...new Set<string>([...(input.previous?.key_points ?? []), ...points])].slice(-16),
        decisions: [], action_items: [], open_questions: [],
      } as T;
    }
    if (schema.name === "ask_scope") {
      // scheduleAsk.ts: a question about the calendar, or about the meetings.
      // The day is read from the prompt so the answer is exact, not "now".
      const today = whole.match(/Today is \w+, (\d{4}-\d{2}-\d{2})/)?.[1] ?? "1970-01-01";
      const question = whole.match(/asked, in (?:Hebrew|English):\n"([^"]*)"/)?.[1] ?? "";
      const schedule = /\b(today|tomorrow|this week|next meeting|calendar|scheduled)\b|היום|מחר|השבוע|הפגישה הבאה|ביומן/i.test(question);
      return (schedule ? { kind: "schedule", from: today, to: today } : { kind: "content", from: null, to: null }) as T;
    }
    if (schema.name === "grounded_answer" || schema.name === "session_answer") {
      const a = stubAnswer(whole);
      const wantsFound = (schema.schema.required as string[] | undefined)?.includes("found");
      const body = a.found
        ? { answer: a.text, citations: [a.id!] }
        : { answer: "", citations: [] as string[] };
      return (wantsFound ? { found: a.found, ...body } : body) as T;
    }

    const lines = transcriptLines(whole);
    if (lines.length === 0) {
      return (schema.name === "action_items"
        ? { action_items: [] }
        : {
            overview: { text: "No transcript content.", citations: [] },
            key_points: [],
            decisions: [],
            open_questions: [],
          }) as T;
    }

    const at = (n: number) => lines[n % lines.length];
    const block = (n: number) => {
      const line = at(n);
      return { text: line.text.slice(0, 280), citations: [line.id] };
    };

    if (schema.name === "action_items") {
      return {
        action_items: lines.slice(0, 3).map((line) => ({
          text: line.text.slice(0, 280),
          // Left null: the stub has no basis to attribute an owner, and
          // [FR-SUM-011] prefers an empty owner over a guessed one.
          owner_participant_id: null,
          owner_confidence: null,
          due_date: null,
          source_utterance_id: line.id,
        })),
      } as T;
    }

    // A summary: the four parts, and one grounded item per template section.
    const summary: Record<string, unknown> = {
      overview: {
        text: lines
          .slice(0, 2)
          .map((l) => l.text)
          .join(" ")
          .slice(0, 600),
        citations: lines.slice(0, 2).map((l) => l.id),
      },
      key_points: [0, 1, 2].map(block),
      decisions: [block(3)],
      open_questions: [block(4)],
    };
    const props = schema.schema.properties as Record<string, { properties?: Record<string, { items?: { properties?: Record<string, unknown> } }> }> | undefined;
    const sections = props?.sections?.properties;
    if (sections) {
      summary.sections = Object.fromEntries(
        Object.entries(sections).map(([key, spec], i) => {
          const b = block(5 + i);
          return [key, [spec.items?.properties && "person" in spec.items.properties ? { person: "?", ...b } : b]];
        }),
      );
    }
    // The meeting's suggested name, when the schema asks for one: the opening words.
    if (props?.suggested_title) {
      summary.suggested_title = lines[0].text.split(/\s+/).slice(0, 6).join(" ");
    }
    return summary as T;
  }

  return {
    name: "stub",
    async complete(messages) {
      return { value: messages.at(-1)?.content.slice(0, 400) ?? "", model, inputTokens: 0, outputTokens: 0 };
    },
    async structured<T>(messages: LlmMessage[], schema: { name: string; schema: Record<string, unknown> }) {
      return { value: synthesise<T>(schema, messages), model, inputTokens: 0, outputTokens: 0 };
    },
    async *stream(messages) {
      // The streamed form of the same grounded answer: prose with inline ids.
      const a = stubAnswer(messages.map((m) => m.content).join("\n"));
      const text = a.found ? `${a.text} [${a.id}]` : "NOT_FOUND";
      for (const word of text.split(" ")) yield `${word} `;
      return { model };
    },
  };
}

let cached: LlmAdapter | null = null;

export function llm(): LlmAdapter {
  if (cached) return cached;
  cached = env.useStubProviders ? stubAdapter() : openAiAdapter();
  return cached;
}

/**
 * Runs a structured call through the §10.2 validation pipeline, with one
 * repair attempt (LLM_MAX_RETRIES, default 1).
 *
 *   1. the JSON parses and validates against `schema`, locally; a best-effort
 *      property that does not is dropped rather than failed
 *   2–4. `validate` — citation existence, plausibility, language, whatever the
 *        caller's grounding rules are — throws a human-readable reason
 *   5. on failure after the repair attempt: LlmInvalidOutputError, which the
 *      caller maps to `llm_invalid_output` without storing anything
 *
 * The reason is fed back to the model on the retry, which is markedly more
 * effective than a bare retry.
 */
export async function structuredWithRepair<T>(
  messages: LlmMessage[],
  schema: { name: string; schema: Record<string, unknown> },
  validate: (value: T) => void,
  options: {
    model?: string;
    /**
     * Step 1's outcome for each generation: false when the output did not
     * parse or failed the schema, true when it passed. Feeds the §19.3
     * schema-validation alert (understand.ts records it).
     */
    onSchemaCheck?: (ok: boolean) => void;
    /**
     * Top-level properties that ride beside the output rather than being part
     * of it — a meeting's suggested title beside its summary. The provider is
     * still asked for them, but one that is missing or fails its schema is
     * dropped from the value instead of failing the generation, and is never a
     * reason for a repair. The caller treats each as possibly absent.
     */
    bestEffort?: readonly string[];
  } = {},
): Promise<LlmResult<T>> {
  const { onSchemaCheck, bestEffort = [], ...callOptions } = options;
  const checked = withoutRequired(schema.schema, bestEffort);
  let lastError: Error | null = null;

  for (let attempt = 0; attempt <= env.llmMaxRetries; attempt++) {
    const conversation =
      attempt === 0
        ? messages
        : [
            ...messages,
            {
              role: "user" as const,
              content:
                `Your previous response was rejected by the validator: ${lastError?.message}\n` +
                `Return corrected JSON matching the schema exactly. Every citation must be an ` +
                `id that appears in the material above.`,
            },
          ];
    let result: LlmResult<T>;
    try {
      result = await llm().structured<T>(conversation, schema, callOptions);
    } catch (err) {
      if (err instanceof OutputParseError) {
        onSchemaCheck?.(false);
        lastError = err;
        continue;
      }
      throw err; // transport, rate limit, configuration: the job's retry policy decides
    }
    try {
      dropInvalidExtras(result.value, schema.schema, bestEffort);
      validateJsonSchema(result.value, checked);
    } catch (err) {
      onSchemaCheck?.(false);
      lastError = err instanceof Error ? err : new Error(String(err));
      continue;
    }
    onSchemaCheck?.(true);
    try {
      validate(result.value);
      return result;
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));
    }
  }

  // llm_invalid_output: output failed schema or grounding validation after the
  // permitted retries. A closed-set code, not the validator's message.
  throw new LlmInvalidOutputError(lastError?.message ?? "unknown validation failure");
}

export function isRetryableLlmError(err: unknown): boolean {
  return err instanceof LlmError ? err.retryable : false;
}
