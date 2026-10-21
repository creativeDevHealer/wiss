// Configuration before the modules read it — must stay the first import.
import "./env/openai-llm";
import { test } from "node:test";
import assert from "node:assert/strict";
import { LlmInvalidOutputError } from "../../src/lib/server/adapters/llm";
import { localizeWhatsappSummary } from "../../src/lib/server/whatsapp-summary";
import { jsonBody, withFetch } from "./harness";

const ENDPOINT = "https://api.openai.com/v1/chat/completions";

test("leaves Hebrew summary content untouched", async () => {
  const content = { title: "תכנון", keyPoints: ["לשלוח את העדכון"] };
  await withFetch([], async (mock) => {
    assert.equal(await localizeWhatsappSummary(content, "he", "he"), content);
    assert.equal(mock.calls.length, 0);
  });
});

test("translates the title and key points into Hebrew", async () => {
  const translated = { title: "תכנון", key_points: ["לשלוח את העדכון"] };
  await withFetch(
    [{
      method: "POST",
      url: ENDPOINT,
      response: {
        json: {
          choices: [{ index: 0, message: { role: "assistant", content: JSON.stringify(translated) }, finish_reason: "stop" }],
          usage: { prompt_tokens: 10, completion_tokens: 8 },
        },
      },
    }],
    async (mock) => {
      const content = await localizeWhatsappSummary(
        { title: "Planning", keyPoints: ["Ship the update"] },
        "en",
        "he",
      );
      assert.deepEqual(content, { title: "תכנון", keyPoints: ["לשלוח את העדכון"] });
      const request = jsonBody<{ messages: { role: string; content: string }[]; response_format: { json_schema: { schema: { required: string[] } } } }>(mock.calls[0]);
      assert.match(request.messages[0].content, /Hebrew/);
      assert.deepEqual(JSON.parse(request.messages[1].content), { title: "Planning", keyPoints: ["Ship the update"] });
      assert.deepEqual(request.response_format.json_schema.schema.required, ["title", "key_points"]);
    },
  );
});

test("fails explicitly when the translator changes the number of key points", async () => {
  await withFetch(
    [{
      method: "POST",
      url: ENDPOINT,
      response: {
        json: {
          choices: [{ index: 0, message: { role: "assistant", content: JSON.stringify({ title: "תכנון", key_points: [] }) }, finish_reason: "stop" }],
          usage: { prompt_tokens: 10, completion_tokens: 8 },
        },
      },
    }],
    async () => {
      await assert.rejects(
        localizeWhatsappSummary({ title: "Planning", keyPoints: ["Ship the update"] }, "en", "he"),
        LlmInvalidOutputError,
      );
    },
  );
});


test("rich summaries translate the overview with the title and points", async () => {
  const translated = {title:"תכנון",key_points:["לשלוח עדכון"],overview:"הצוות קבע לשלוח עדכון מחר."};
  await withFetch([{method:"POST",url:ENDPOINT,response:{json:{choices:[{index:0,message:{role:"assistant",content:JSON.stringify(translated)},finish_reason:"stop"}],usage:{prompt_tokens:10,completion_tokens:8}}}}], async mock => {
    const result=await localizeWhatsappSummary({title:"Planning",keyPoints:["Send update"],overview:"Team agreed to send an update tomorrow."},"en","he");
    assert.equal(result.overview, translated.overview);
    const request=jsonBody<{response_format:{json_schema:{schema:{required:string[]}}}}>(mock.calls[0]);
    assert.ok(request.response_format.json_schema.schema.required.includes("overview"));
  });
});
