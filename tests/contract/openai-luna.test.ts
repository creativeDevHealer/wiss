// Configuration must precede server imports: env.ts reads process.env once.
import "./env/openai-luna";
import { test } from "node:test";
import assert from "node:assert/strict";
import { env } from "../../src/lib/server/env";
import { llm, structuredWithRepair, type LlmMessage } from "../../src/lib/server/adapters/llm";
import { jsonBody, withFetch } from "./harness";

const ENDPOINT = "https://api.openai.com/v1/chat/completions";
const MESSAGES: LlmMessage[] = [{ role: "user", content: "Summarise the meeting." }];
const SCHEMA = {
  name: "meeting_summary",
  schema: {
    type: "object", additionalProperties: false, required: ["summary"],
    properties: { summary: { type: "string" } },
  },
};
const SUMMARY = { summary: "The launch is on Monday." };
const completion = (content: string) => ({
  model: "gpt-6-luna",
  choices: [{ message: { role: "assistant", content }, finish_reason: "stop" }],
  usage: { prompt_tokens: 40, completion_tokens: 12 },
});

test("final summaries use Sol (the default since #41) while live drafts and suggestions use Luna", () => {
  assert.equal(env.llmSummaryModel, "gpt-6-sol");
  assert.equal(env.llmTriggerModel, "gpt-6-luna");
  assert.equal(env.llmSuggestModel ?? env.llmTriggerModel, "gpt-6-luna");
});

test("default final prose uses Sol reasoning and retains usage", async () => {
  await withFetch([{ method: "POST", url: ENDPOINT, response: { json: completion(SUMMARY.summary) } }], async mock => {
    const result = await llm().complete(MESSAGES);
    assert.deepEqual(jsonBody(mock.calls[0]), {
      model: "gpt-6-sol", messages: MESSAGES, reasoning_effort: "medium",
    });
    assert.deepEqual(result, { value: SUMMARY.summary, model: "gpt-6-sol", inputTokens: 40, outputTokens: 12 });
  });
});

test("final and live requests retain strict JSON with their respective model settings", async () => {
  await withFetch([{ method: "POST", url: ENDPOINT, response: { json: completion(JSON.stringify(SUMMARY)) } }], async mock => {
    for (const options of [{}, { model: env.llmTriggerModel }, { model: env.llmSuggestModel ?? env.llmTriggerModel, temperature: 0.2 }]) {
      const result = await llm().structured(MESSAGES, SCHEMA, options);
      assert.deepEqual(result.value, SUMMARY);
      const final = !options.model;
      assert.equal(result.model, final ? "gpt-6-sol" : "gpt-6-luna");
      assert.deepEqual(jsonBody(mock.calls.at(-1)!), {
        model: final ? "gpt-6-sol" : "gpt-6-luna", messages: MESSAGES,
        ...(final ? { reasoning_effort: "medium" } : { temperature: options.temperature ?? 0, reasoning_effort: "none" }),
        response_format: { type: "json_schema", json_schema: { name: SCHEMA.name, strict: true, schema: SCHEMA.schema } },
      });
    }
  });
});

test("streamed Ask Wiss replies use Luna without reasoning", async () => {
  const chunks = [
    `data: ${JSON.stringify({ choices: [{ delta: { content: "The launch " } }] })}\n\n`,
    `data: ${JSON.stringify({ choices: [{ delta: { content: "is on Monday." } }] })}\n\n`,
    "data: [DONE]\n\n",
  ];
  await withFetch([{ method: "POST", url: ENDPOINT, response: { chunks } }], async mock => {
    const stream = llm().stream(MESSAGES, { model: env.llmTriggerModel });
    let text = "";
    let step = await stream.next();
    while (!step.done) { text += step.value; step = await stream.next(); }
    assert.equal(text, SUMMARY.summary);
    assert.deepEqual(step.value, { model: "gpt-6-luna" });
    assert.deepEqual(jsonBody(mock.calls[0]), {
      model: "gpt-6-luna", messages: MESSAGES, temperature: 0.2, reasoning_effort: "none", stream: true,
    });
  });
});

test("repair requests keep the default model and reasoning setting", async () => {
  await withFetch([{ method: "POST", url: ENDPOINT, response: [
    { json: completion("not JSON") }, { json: completion(JSON.stringify(SUMMARY)) },
  ] }], async mock => {
    const result = await structuredWithRepair(MESSAGES, SCHEMA, () => {});
    assert.deepEqual(result.value, SUMMARY);
    assert.equal(mock.calls.length, 2);
    for (const call of mock.calls) {
      const body = jsonBody(call);
      assert.equal(body.model, "gpt-6-sol");
      assert.equal(body.reasoning_effort, "medium");
    }
  });
});

test("explicit legacy model overrides do not receive Luna-only parameters", async () => {
  await withFetch([{ method: "POST", url: ENDPOINT, response: { json: completion(SUMMARY.summary) } }], async mock => {
    const result = await llm().complete(MESSAGES, { model: "gpt-4.1-mini", temperature: 0.7 });
    assert.equal(result.model, "gpt-4.1-mini");
    assert.deepEqual(jsonBody(mock.calls[0]), { model: "gpt-4.1-mini", messages: MESSAGES, temperature: 0.7 });
  });
});
