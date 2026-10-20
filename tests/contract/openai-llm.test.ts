/**
 * Contract: OpenAI Chat Completions as adapters/llm.ts calls it
 * (LLM_BASE_URL=https://api.openai.com/v1).
 *
 * Pins POST /chat/completions for free-form, strict-JSON-schema and streamed
 * calls (bearer key, model, temperature, response_format.json_schema with
 * strict:true, stream:true); the mapping of choices[0].message.content and
 * usage onto LlmResult; the §10.2 repair loop for output that is not JSON, and
 * the schema outcome it reports per generation (§19.3); best-effort properties,
 * requested strictly but dropped rather than repaired when missing or
 * off-schema (the summary's suggested title); SSE frames split
 * across reads; and LlmError.retryable for 4xx/429/5xx, timeouts, aborts and
 * malformed or empty payloads — with a message that carries the status and
 * the provider's code, never the provider's text.
 *
 * Fixtures follow OpenAI's documented chat.completion and
 * chat.completion.chunk objects and its error envelope
 * {error:{message,type,param,code}}.
 */
// Configuration before the modules read it — must stay the first import.
import "./env/openai-llm";
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  isRetryableLlmError,
  llm,
  LlmError,
  LlmInvalidOutputError,
  structuredWithRepair,
  type LlmMessage,
} from "../../src/lib/server/adapters/llm";
import { fixture, jsonBody, rejection, withFetch, type RecordedResponse } from "./harness";

const ENDPOINT = "https://api.openai.com/v1/chat/completions";
const CITATION = "01J9ZK3M4N5P6Q7R8S9T0V1W2X";
const MESSAGES: LlmMessage[] = [
  { role: "system", content: "Answer only from the transcript. Cite utterance ids." },
  {
    role: "user",
    content: `Transcript:\n[${CITATION}] דנה כהן: הצעת המחיר תישלח עד יום חמישי\n\nQuestion:\nמתי תישלח הצעת המחיר?`,
  },
];
const SCHEMA = {
  name: "grounded_answer",
  schema: {
    type: "object",
    additionalProperties: false,
    required: ["answer", "citations"],
    properties: {
      answer: { type: "string", maxLength: 600 },
      citations: { type: "array", minItems: 1, items: { type: "string" } },
    },
  },
};
interface Answer {
  answer: string;
  citations: string[];
}

function sse(): Uint8Array[] {
  const frames = fixture<unknown[]>("openai", "chat-completion-stream");
  const text = frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join("") + "data: [DONE]\n\n";
  const bytes = new TextEncoder().encode(text);
  // 29-byte reads split frames mid-line and Hebrew mid-character, as a socket does.
  const chunks: Uint8Array[] = [];
  for (let i = 0; i < bytes.length; i += 29) chunks.push(bytes.slice(i, i + 29));
  return chunks;
}

test("complete() posts model, messages and temperature with the bearer key, and maps content and usage", async () => {
  await withFetch([{ method: "POST", url: ENDPOINT, response: { json: fixture("openai", "chat-completion") } }], async (mock) => {
    const result = await llm().complete(MESSAGES);

    assert.equal(mock.calls.length, 1);
    const [call] = mock.calls;
    assert.equal(call.method, "POST");
    assert.equal(call.url, ENDPOINT);
    assert.equal(call.headers.authorization, "Bearer test-key");
    assert.equal(call.headers["content-type"], "application/json");
    assert.ok(call.signal, "the request is bounded by an abort signal");
    assert.deepEqual(jsonBody(call), { model: "gpt-4.1-mini", messages: MESSAGES, temperature: 0.2 });

    assert.deepEqual(result, {
      value: "בפגישה סוכם שהצעת המחיר תישלח עד יום חמישי.",
      model: "gpt-4.1-mini",
      inputTokens: 412,
      outputTokens: 23,
    });
  });
});

test("a per-call model and temperature override the configured ones", async () => {
  await withFetch([{ method: "POST", url: ENDPOINT, response: { json: fixture("openai", "chat-completion") } }], async (mock) => {
    const result = await llm().complete(MESSAGES, { model: "gpt-4.1", temperature: 0.7 });
    const body = jsonBody(mock.calls[0]);
    assert.equal(body.model, "gpt-4.1");
    assert.equal(body.temperature, 0.7);
    assert.equal(result.model, "gpt-4.1");
  });
});

test("structured() requests strict json_schema output at temperature 0 and parses the content", async () => {
  await withFetch([{ method: "POST", url: ENDPOINT, response: { json: fixture("openai", "chat-completion-structured") } }], async (mock) => {
    const result = await llm().structured<Answer>(MESSAGES, SCHEMA);

    assert.deepEqual(jsonBody(mock.calls[0]), {
      model: "gpt-4.1-mini",
      messages: MESSAGES,
      temperature: 0,
      response_format: { type: "json_schema", json_schema: { name: "grounded_answer", strict: true, schema: SCHEMA.schema } },
    });
    assert.deepEqual(result, {
      value: { answer: "הצעת המחיר תישלח עד יום חמישי.", citations: [CITATION] },
      model: "gpt-4.1-mini",
      inputTokens: 530,
      outputTokens: 41,
    });
  });
});

test("output that is not JSON is repaired once, with the validator's reason fed back", async () => {
  await withFetch(
    [
      {
        method: "POST",
        url: ENDPOINT,
        response: [{ json: fixture("openai", "chat-completion-not-json") }, { json: fixture("openai", "chat-completion-structured") }],
      },
    ],
    async (mock) => {
      const result = await structuredWithRepair<Answer>(MESSAGES, SCHEMA, (value) => {
        if (!value.citations.includes(CITATION)) throw new Error("citation not in the transcript");
      });
      assert.deepEqual(result.value.citations, [CITATION]);
      assert.equal(mock.calls.length, 2);

      const retry = jsonBody<{ messages: LlmMessage[] }>(mock.calls[1]).messages;
      assert.equal(retry.length, MESSAGES.length + 1);
      assert.equal(retry.at(-1)?.role, "user");
      assert.match(retry.at(-1)?.content ?? "", /rejected by the validator: The response was not valid JSON/);
    },
  );
});

test("output that stays unparseable after the repair is LlmInvalidOutputError, not retryable", async () => {
  await withFetch([{ method: "POST", url: ENDPOINT, response: { json: fixture("openai", "chat-completion-not-json") } }], async (mock) => {
    const err = await rejection(structuredWithRepair<Answer>(MESSAGES, SCHEMA, () => {}));
    assert.ok(err instanceof LlmInvalidOutputError);
    assert.ok(err instanceof LlmError);
    assert.equal(err.retryable, false);
    assert.equal(isRetryableLlmError(err), false);
    assert.equal(mock.calls.length, 2, "LLM_MAX_RETRIES=1: the first attempt and one repair");
  });
});

test("structuredWithRepair reports each generation's schema outcome: unparseable or off-schema false, valid true", async () => {
  const offSchema = {
    ...fixture<Record<string, unknown>>("openai", "chat-completion-structured"),
    choices: [{ index: 0, message: { role: "assistant", content: JSON.stringify({ answer: "חסר ציטוט" }) }, finish_reason: "stop" }],
  };
  for (const [label, first] of [["not JSON", fixture("openai", "chat-completion-not-json")], ["off-schema", offSchema]] as const) {
    await withFetch(
      [{ method: "POST", url: ENDPOINT, response: [{ json: first }, { json: fixture("openai", "chat-completion-structured") }] }],
      async () => {
        const outcomes: boolean[] = [];
        await structuredWithRepair<Answer>(MESSAGES, SCHEMA, () => {}, { onSchemaCheck: (ok) => outcomes.push(ok) });
        assert.deepEqual(outcomes, [false, true], label);
      },
    );
  }
});

/** SCHEMA with a best-effort extra beside the answer, as the summary carries the meeting's suggested title. */
const WITH_TITLE = {
  name: SCHEMA.name,
  schema: {
    ...SCHEMA.schema,
    required: [...SCHEMA.schema.required, "suggested_title"],
    properties: { ...SCHEMA.schema.properties, suggested_title: { type: "string" } },
  },
};

function answering(content: Record<string, unknown>) {
  return {
    ...fixture<Record<string, unknown>>("openai", "chat-completion-structured"),
    choices: [{ index: 0, message: { role: "assistant", content: JSON.stringify(content) }, finish_reason: "stop" }],
  };
}

test("a best-effort property is still requested, and one that is missing or off-schema is dropped without a repair", async () => {
  const answer = { answer: "הצעת המחיר תישלח עד יום חמישי.", citations: [CITATION] };
  const cases: [string, Record<string, unknown>, string | undefined][] = [
    ["well-formed", { suggested_title: "מועד הצעת המחיר" }, "מועד הצעת המחיר"],
    ["missing", {}, undefined],
    ["off-schema", { suggested_title: 42 }, undefined],
    ["null", { suggested_title: null }, undefined],
  ];
  for (const [label, extra, expected] of cases) {
    await withFetch([{ method: "POST", url: ENDPOINT, response: { json: answering({ ...answer, ...extra }) } }], async (mock) => {
      const outcomes: boolean[] = [];
      const result = await structuredWithRepair<Answer & { suggested_title?: string }>(MESSAGES, WITH_TITLE, () => {}, {
        onSchemaCheck: (ok) => outcomes.push(ok),
        bestEffort: ["suggested_title"],
      });
      assert.equal(mock.calls.length, 1, `${label}: no repair`);
      assert.deepEqual(outcomes, [true], label);
      // Requested all the same: strict mode wants every property in `required`.
      const sent = jsonBody<{ response_format: { json_schema: { strict: boolean; schema: unknown } } }>(mock.calls[0]);
      assert.equal(sent.response_format.json_schema.strict, true);
      assert.deepEqual(sent.response_format.json_schema.schema, WITH_TITLE.schema, label);
      assert.deepEqual(result.value, expected === undefined ? answer : { ...answer, suggested_title: expected }, label);
    });
  }
});

test("a best-effort property excuses nothing else: the rest of the output is still repaired", async () => {
  await withFetch(
    [
      {
        method: "POST",
        url: ENDPOINT,
        response: [
          { json: answering({ answer: "חסר ציטוט", suggested_title: "מועד הצעת המחיר" }) },
          { json: answering({ answer: "הצעת המחיר תישלח עד יום חמישי.", citations: [CITATION], suggested_title: 42 }) },
        ],
      },
    ],
    async (mock) => {
      const outcomes: boolean[] = [];
      const result = await structuredWithRepair<Answer>(MESSAGES, WITH_TITLE, () => {}, {
        onSchemaCheck: (ok) => outcomes.push(ok),
        bestEffort: ["suggested_title"],
      });
      assert.equal(mock.calls.length, 2);
      assert.deepEqual(outcomes, [false, true]);
      assert.match(jsonBody<{ messages: LlmMessage[] }>(mock.calls[1]).messages.at(-1)?.content ?? "", /missing required property "citations"/);
      assert.deepEqual(result.value, { answer: "הצעת המחיר תישלח עד יום חמישי.", citations: [CITATION] });
    },
  );
});

test("without best-effort, a property in `required` is required: missing, it is repaired", async () => {
  await withFetch(
    [
      {
        method: "POST",
        url: ENDPOINT,
        response: [
          { json: answering({ answer: "הצעת המחיר תישלח עד יום חמישי.", citations: [CITATION] }) },
          { json: answering({ answer: "הצעת המחיר תישלח עד יום חמישי.", citations: [CITATION], suggested_title: "מועד" }) },
        ],
      },
    ],
    async (mock) => {
      const result = await structuredWithRepair<Answer & { suggested_title?: string }>(MESSAGES, WITH_TITLE, () => {});
      assert.equal(mock.calls.length, 2);
      assert.equal(result.value.suggested_title, "מועד");
    },
  );
});

test("a completion with no choices is a retryable LlmError", async () => {
  await withFetch([{ method: "POST", url: ENDPOINT, response: { json: fixture("openai", "chat-completion-no-choices") } }], async () => {
    const err = await rejection(llm().complete(MESSAGES));
    assert.ok(err instanceof LlmError);
    assert.equal(err.message, "LLM returned no content");
    assert.equal(err.retryable, true);
  });
});

test("429 and 5xx are retryable LlmErrors, left to the job's retry policy (one request each)", async () => {
  for (const [status, name, message] of [
    [429, "error-429", "LLM 429 (rate_limit_exceeded)"],
    [500, "error-500", "LLM 500 (server_error)"],
    [503, "error-500", "LLM 503 (server_error)"],
  ] as const) {
    await withFetch(
      [{ method: "POST", url: ENDPOINT, response: { status, headers: { "retry-after": "3" }, json: fixture("openai", name) } }],
      async (mock) => {
        const err = await rejection(llm().complete(MESSAGES));
        assert.ok(err instanceof LlmError, `status ${status}`);
        assert.equal(err.retryable, true, `status ${status}`);
        assert.equal(isRetryableLlmError(err), true);
        // Status and provider code; the provider's own sentence stays in the log.
        assert.equal(err.message, message);
        assert.equal(mock.calls.length, 1);
      },
    );
  }
});

test("400, 401 and 403 are non-retryable LlmErrors that do not carry the provider's message", async () => {
  for (const status of [400, 401, 403]) {
    await withFetch([{ method: "POST", url: ENDPOINT, response: { status, json: fixture("openai", "error-401") } }], async () => {
      const err = await rejection(llm().complete(MESSAGES));
      assert.ok(err instanceof LlmError, `status ${status}`);
      assert.equal(err.retryable, false, `status ${status}`);
      assert.equal(err.message, `LLM ${status} (invalid_api_key)`);
      assert.ok(!err.message.includes("Incorrect API key"));
    });
  }
});

test("a timeout, an abort or a dropped connection is a retryable LlmError, never the transport's own exception", { timeout: 5_000 }, async () => {
  const cases: [string, RecordedResponse, string][] = [
    ["timeout", { delayMs: 20, timeout: "TimeoutError" }, "LLM request timed out"],
    ["abort", { timeout: "AbortError" }, "LLM request was aborted"],
    ["network", { networkError: true }, "LLM provider unreachable"],
  ];
  for (const [label, response, message] of cases) {
    await withFetch([{ method: "POST", url: ENDPOINT, response }], async () => {
      const err = await rejection(llm().complete(MESSAGES));
      assert.ok(err instanceof LlmError, label);
      assert.equal(err.retryable, true, label);
      assert.equal(isRetryableLlmError(err), true, label);
      assert.equal(err.message, message, label);
    });
  }
});

test("a 200 whose body is not a JSON object is a retryable LlmError, never a SyntaxError or a completion", async () => {
  const cases: RecordedResponse[] = [
    { text: "<html><body>502 upstream reset</body></html>", headers: { "content-type": "text/html" } },
    { text: "" },
    { json: [] },
  ];
  for (const response of cases) {
    await withFetch([{ method: "POST", url: ENDPOINT, response }], async (mock) => {
      const err = await rejection(llm().complete(MESSAGES));
      assert.ok(err instanceof LlmError);
      assert.equal(err.message, "LLM returned a malformed payload");
      assert.equal(err.retryable, true);
      assert.equal(mock.calls.length, 1);
    });
  }
});

test("stream() posts stream:true and yields the deltas of SSE frames split across reads", async () => {
  await withFetch(
    [{ method: "POST", url: ENDPOINT, response: { headers: { "content-type": "text/event-stream" }, chunks: sse() } }],
    async (mock) => {
      const gen = llm().stream(MESSAGES);
      const parts: string[] = [];
      let step = await gen.next();
      while (!step.done) {
        parts.push(step.value);
        step = await gen.next();
      }
      assert.deepEqual(step.value, { model: "gpt-4.1-mini" });
      assert.equal(parts.join(""), `לפי מה שנאמר, הצעת המחיר תישלח עד יום חמישי [${CITATION}]`);

      const [call] = mock.calls;
      assert.equal(call.headers.authorization, "Bearer test-key");
      assert.deepEqual(jsonBody(call), { model: "gpt-4.1-mini", messages: MESSAGES, temperature: 0.2, stream: true });
    },
  );
});

test("stream() classifies 429 as retryable and 401 as not", async () => {
  for (const [status, name, retryable] of [[429, "error-429", true], [401, "error-401", false]] as const) {
    await withFetch([{ method: "POST", url: ENDPOINT, response: { status, json: fixture("openai", name) } }], async () => {
      const err = await rejection(llm().stream(MESSAGES).next());
      assert.ok(err instanceof LlmError);
      assert.equal(err.retryable, retryable, `status ${status}`);
    });
  }
});

test("stream() turns a transport timeout into a retryable LlmError", { timeout: 5_000 }, async () => {
  await withFetch([{ method: "POST", url: ENDPOINT, response: { delayMs: 20, timeout: "TimeoutError" } }], async () => {
    const err = await rejection(llm().stream(MESSAGES).next());
    assert.ok(err instanceof LlmError);
    assert.equal(err.retryable, true);
    assert.equal(err.message, "LLM request timed out");
  });
});

test("a stream that closes without any content is a retryable LlmError, not an empty answer", async () => {
  for (const chunks of [["data: [DONE]\n\n"], [": keep-alive\n\n"]]) {
    await withFetch(
      [{ method: "POST", url: ENDPOINT, response: { headers: { "content-type": "text/event-stream" }, chunks } }],
      async () => {
        const err = await rejection(llm().stream(MESSAGES).next());
        assert.ok(err instanceof LlmError);
        assert.equal(err.retryable, true);
        assert.equal(err.message, "LLM stream ended without content");
      },
    );
  }
});

test("final Astra uses reasoning without unsupported sampling parameters; live Luna stays fast", async () => {
  await withFetch([
    { method: "POST", url: ENDPOINT, response: { json: fixture("openai", "chat-completion-structured") } },
    { method: "POST", url: ENDPOINT, response: { json: fixture("openai", "chat-completion") } },
  ], async (mock) => {
    await llm().structured<Answer>(MESSAGES, SCHEMA, { model: "gpt-6-astra", temperature: 0 });
    await llm().complete(MESSAGES, { model: "gpt-6-luna" });
    const final = jsonBody(mock.calls[0]);
    assert.equal(final.reasoning_effort, "medium");
    assert.equal(final.temperature, undefined);
    assert.equal(final.model, "gpt-6-astra");
    const live = jsonBody(mock.calls[1]);
    assert.equal(live.reasoning_effort, "none");
    assert.equal(live.model, "gpt-6-luna");
  });
});
