/**
 * Contract: POST /api/v1/ops/whatsapp-test (POST_whatsappTest in api/ops.ts)
 * against the Meta WhatsApp Cloud API.
 *
 * Pins the operator guard (Bearer CRON_SECRET), the phone validation, the one
 * template send through whatsapp() — the meeting_summary template, five body
 * parameters, the number without its "+" — and the answer: Meta's message id
 * on success, Meta's refusal code and reason (502) when it declines. The
 * number is masked in every answer.
 */
// Configuration before the modules read it — must stay the first import.
import "./env/whatsapp-test-endpoint";
import { test } from "node:test";
import assert from "node:assert/strict";
import { POST_whatsappTest } from "../../src/lib/server/api/ops";
import { fixture, jsonBody, withFetch } from "./harness";

const ENDPOINT = "https://graph.facebook.com/v24.0/106540352242922/messages";

function request(body: unknown, secret: string | null = "operator-secret"): Request {
  return new Request("https://app.wiss.test/api/v1/ops/whatsapp-test", {
    method: "POST",
    headers: { "content-type": "application/json", ...(secret ? { authorization: `Bearer ${secret}` } : {}) },
    body: JSON.stringify(body),
  });
}

test("refuses a caller without the operator secret, and sends nothing", async () => {
  await withFetch([], async (mock) => {
    const res = await POST_whatsappTest(request({ to: "+18312045550" }, null));
    assert.equal(res.status, 401);
    const wrong = await POST_whatsappTest(request({ to: "+18312045550" }, "guess"));
    assert.equal(wrong.status, 401);
    assert.equal(mock.calls.length, 0);
  });
});

test("rejects a value that is not a phone number", async () => {
  await withFetch([], async (mock) => {
    const res = await POST_whatsappTest(request({ to: "hello" }));
    assert.equal(res.status, 422);
    assert.equal(mock.calls.length, 0);
  });
});

test("sends the summary template to the number and answers with Meta's message id", async () => {
  await withFetch([{ method: "POST", url: ENDPOINT, response: { json: fixture("meta", "message-sent") } }], async (mock) => {
    const res = await POST_whatsappTest(request({ to: "+18312045550" }));
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.sent, true);
    assert.equal(body.provider, "meta");
    assert.equal(body.to, "•••5550", "the number is masked in the answer");
    assert.match(body.message_id, /^wamid\./);

    assert.equal(mock.calls.length, 1);
    const sent = jsonBody(mock.calls[0]) as {
      to: string;
      type: string;
      template: { name: string; language: { code: string }; components: { parameters: unknown[] }[] };
    };
    assert.equal(sent.to, "18312045550");
    assert.equal(sent.type, "template");
    assert.equal(sent.template.name, "meeting_summary");
    assert.equal(sent.template.language.code, "he");
    assert.equal(sent.template.components[0].parameters.length, 5);
  });
});

test("a local Israeli number is normalised before sending", async () => {
  await withFetch([{ method: "POST", url: ENDPOINT, response: { json: fixture("meta", "message-sent") } }], async (mock) => {
    const res = await POST_whatsappTest(request({ to: "050-123-4567" }));
    assert.equal(res.status, 200);
    assert.equal((jsonBody(mock.calls[0]) as { to: string }).to, "972501234567");
  });
});

test("Meta's refusal comes back as a 502 with its code and reason", async () => {
  await withFetch(
    [{ method: "POST", url: ENDPOINT, response: { status: 400, json: fixture("meta", "error-132001") } }],
    async () => {
      const res = await POST_whatsappTest(request({ to: "+18312045550" }));
      assert.equal(res.status, 502);
      const body = await res.json();
      assert.equal(body.sent, false);
      assert.equal(body.error, "template_rejected");
      assert.equal(body.retryable, false);
      assert.equal(typeof body.detail, "string");
    },
  );
});
