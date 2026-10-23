/**
 * Contract: the Meta WhatsApp Cloud API as whatsapp() in adapters/delivery.ts
 * calls it with WHATSAPP_PROVIDER=meta.
 *
 * Pins POST https://graph.facebook.com/v24.0/{phone-number-id}/messages (the
 * default WHATSAPP_API_VERSION)
 * (bearer token, a `template` message — never free text — with the approved
 * template's name and language and positional body parameters sanitised the
 * way Meta requires, a bounding abort signal, and no idempotency header: the
 * Cloud API has none); the mapping of messages[0].id onto messageId; and the
 * DeliveryError classification of the Graph error envelope by HTTP status and
 * error.code — 131026/131030/131021 recipient, 132xxx template, 190/10 auth,
 * 100 and the other request errors provider_rejected (never invalid_recipient),
 * throttling codes, 408/409/425/429/5xx and transport failures retryable. A
 * message carries "status (code)" only.
 *
 * Fixtures follow Meta's documented send-message response
 * {messaging_product, contacts[], messages[{id, message_status}]} and the Graph
 * error envelope {error:{message, type, code, error_subcode, error_data, fbtrace_id}}.
 */
// Configuration before the modules read it — must stay the first import.
import "./env/meta-whatsapp";
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DeliveryError,
  whatsapp,
  whatsappConfigured,
  type WhatsappTemplateMessage,
} from "../../src/lib/server/adapters/delivery";
import { fixture, jsonBody, rejection, withFetch, type RecordedResponse } from "./harness";

const ENDPOINT = "https://graph.facebook.com/v24.0/106540352242922/messages";
const MESSAGE: WhatsappTemplateMessage = {
  to: "+972501234567",
  template: "meeting_summary",
  variables: [
    "דנה",
    "סקירת רבעון Q3",
    "הוחלט:\nלשלוח הצעת מחיר\tעד יום חמישי",
    "https://app.wiss.test/s/01J9ZK3M4N5P6Q7R8S9T0V1W2X",
  ],
  idempotencyKey: "delivery:01J9ZK3M4N5P6Q7R8S9T0V1W2X:whatsapp",
};

/** A Graph error envelope, for codes without a recorded fixture. */
function graphError(code: number, message: string) {
  return { error: { message, type: "OAuthException", code, fbtrace_id: "H4iJ6kL8mN0oP2qR4sT6uV8" } };
}

/** One send answered by `response`; resolves to the DeliveryError it must reject with. */
async function expectDeliveryError(response: RecordedResponse, code: string, retryable: boolean, label = `HTTP ${response.status ?? 200}`) {
  return withFetch([{ method: "POST", url: ENDPOINT, response }], async (mock) => {
    const err = await rejection(whatsapp().sendTemplate(MESSAGE));
    assert.ok(err instanceof DeliveryError, label);
    assert.equal(err.code, code, label);
    assert.equal(err.retryable, retryable, label);
    assert.equal(mock.calls.length, 1, "retries belong to the delivery job, not the adapter");
    return err;
  });
}

test("posts an approved template message with the bearer token and sanitised positional parameters", async () => {
  assert.equal(whatsappConfigured(), true);
  assert.equal(whatsapp().name, "meta");
  await withFetch([{ method: "POST", url: ENDPOINT, response: { json: fixture("meta", "message-sent") } }], async (mock) => {
    await whatsapp().sendTemplate(MESSAGE);

    assert.equal(mock.calls.length, 1);
    const [call] = mock.calls;
    assert.equal(call.method, "POST");
    assert.equal(call.url, ENDPOINT);
    assert.equal(call.headers.authorization, "Bearer test-key");
    assert.equal(call.headers["content-type"], "application/json");
    assert.ok(call.signal, "the request is bounded by an abort signal");
    // The Cloud API has no idempotency header; the dedupe is ours (deliveries.idempotency_key).
    assert.ok(!Object.keys(call.headers).some((name) => name.includes("idempotency")), "no invented idempotency header");
    assert.deepEqual(jsonBody(call), {
      messaging_product: "whatsapp",
      to: "972501234567",
      type: "template",
      template: {
        name: "meeting_summary",
        language: { code: "he" },
        components: [
          {
            type: "body",
            parameters: [
              { type: "text", text: "דנה" },
              { type: "text", text: "סקירת רבעון Q3" },
              // Meta rejects newlines and tabs inside a parameter.
              { type: "text", text: "הוחלט: · לשלוח הצעת מחיר · עד יום חמישי" },
              { type: "text", text: "https://app.wiss.test/s/01J9ZK3M4N5P6Q7R8S9T0V1W2X" },
            ],
          },
        ],
      },
    });
  });
});

test("uses the explicitly selected Hebrew template language", async () => {
  await withFetch([{ method: "POST", url: ENDPOINT, response: { json: fixture("meta", "message-sent") } }], async (mock) => {
    await whatsapp().sendTemplate({ ...MESSAGE, language: "he" });
    assert.equal(
      jsonBody<{ template: { language: { code: string } } }>(mock.calls[0]).template.language.code,
      "he",
    );
  });
});

test("maps messages[0].id onto messageId", async () => {
  await withFetch([{ method: "POST", url: ENDPOINT, response: { json: fixture("meta", "message-sent") } }], async () => {
    assert.deepEqual(await whatsapp().sendTemplate(MESSAGE), {
      messageId: "wamid.HBgMOTcyNTAxMjM0NTY3FQIAERgSQzE0RDI3N0I0QkQ3RkE5QjE2AA==",
    });
  });
});

test("HTTP 429 (throughput limit) is a retryable send_failed", async () => {
  await expectDeliveryError({ status: 429, json: fixture("meta", "error-130429") }, "send_failed", true);
});

test("5xx is a retryable send_failed, even when the body is a proxy's HTML page", async () => {
  await expectDeliveryError({ status: 500, json: { error: { message: "An unknown error occurred", type: "OAuthException", code: 1, fbtrace_id: "G3h" } } }, "send_failed", true);
  const err = await expectDeliveryError({ status: 502, text: "<html><body><h1>502 Bad Gateway</h1></body></html>" }, "send_failed", true);
  assert.equal(err.message, "meta 502");
});

test("throttling and outage codes Meta sends with a 400 are retryable, like a 429", async () => {
  for (const [code, message] of [
    [131056, "(Business Account, Consumer Account) pair rate limit hit"],
    [130429, "Rate limit hit"],
    [80007, "Rate limit issues"],
    [131016, "Service unavailable"],
  ] as const) {
    await expectDeliveryError({ status: 400, json: graphError(code, message) }, "send_failed", true, `code ${code}`);
  }
});

test("408, 409 and 425 are retryable; a 4xx with no known code is a non-retryable send_failed", async () => {
  for (const status of [408, 409, 425]) {
    await expectDeliveryError({ status, json: graphError(2, "Service temporarily unavailable") }, "send_failed", true);
  }
  await expectDeliveryError({ status: 400, json: graphError(131042, "Business eligibility payment issue") }, "send_failed", false);
});

test("an undeliverable recipient (131026) is a non-retryable invalid_recipient", async () => {
  await expectDeliveryError({ status: 400, json: fixture("meta", "error-131026") }, "invalid_recipient", false);
});

test("a number off the test allow-list (131030) or the sender's own (131021) is an invalid_recipient", async () => {
  await expectDeliveryError({ status: 400, json: graphError(131030, "Recipient phone number not in allowed list") }, "invalid_recipient", false, "131030");
  await expectDeliveryError({ status: 400, json: graphError(131021, "Recipient cannot be sender") }, "invalid_recipient", false, "131021");
});

test("Graph code 100 (invalid parameter) is a non-retryable provider_rejected: it says nothing about the number", async () => {
  await expectDeliveryError({ status: 400, json: fixture("meta", "error-100") }, "provider_rejected", false, "code 100");
  // The rest of the request-validation family, and two codes once misfiled as the recipient's.
  for (const [code, message] of [
    [131008, "Required parameter is missing"],
    [131009, "Parameter value is not valid"],
    [131047, "Re-engagement message"],
    [131051, "Unsupported message type"],
  ] as const) {
    await expectDeliveryError({ status: 400, json: graphError(code, message) }, "provider_rejected", false, `code ${code}`);
  }
});

test("a 132xxx template error is a non-retryable template_rejected", async () => {
  await expectDeliveryError({ status: 400, json: fixture("meta", "error-132001") }, "template_rejected", false);
});

test("401 (expired token, code 190) and 403 (permission, code 10) are a non-retryable provider_rejected", async () => {
  await expectDeliveryError({ status: 401, json: fixture("meta", "error-190") }, "provider_rejected", false);
  await expectDeliveryError({ status: 403, json: fixture("meta", "error-10") }, "provider_rejected", false);
});

test("a refusal's message is its status and Graph code, never Meta's words", async () => {
  const err = await expectDeliveryError({ status: 400, json: fixture("meta", "error-131026") }, "invalid_recipient", false);
  assert.equal(err.message, "meta 400 (131026)");
  const expired = await expectDeliveryError({ status: 401, json: fixture("meta", "error-190") }, "provider_rejected", false);
  assert.equal(expired.message, "meta 401 (190)");
});

test("a timeout, an abort or a dropped connection is a retryable send_failed, not the transport's own error", { timeout: 5_000 }, async () => {
  for (const [label, response, message] of [
    ["timeout", { delayMs: 20, timeout: "TimeoutError" }, "meta timed out"],
    ["abort", { timeout: "AbortError" }, "meta request aborted"],
    ["network", { networkError: true }, "meta unreachable"],
  ] as [string, RecordedResponse, string][]) {
    const err = await expectDeliveryError(response, "send_failed", true, label);
    assert.equal(err.message, message);
  }
});

test("a 200 that is not JSON, or has no messages[], is a non-retryable send_failed: with no idempotency key a resend could duplicate", async () => {
  await expectDeliveryError({ text: "OK" }, "send_failed", false, "not JSON");
  await expectDeliveryError({ json: fixture("meta", "message-no-messages") }, "send_failed", false, "no messages[]");
});

import {sendWhatsappReply} from '../../src/lib/server/adapters/delivery';
test('a fresh inbound command gets a free-text service reply, without changing summary templates',async()=>{
  await withFetch([{method:'POST',url:ENDPOINT,response:{json:fixture('meta','message-sent')}}],async mock=>{
    await sendWhatsappReply({to:'+972501234567',text:'Wiss בדרך לפגישה',inboundAt:new Date()});
    assert.deepEqual(jsonBody(mock.calls[0]),{messaging_product:'whatsapp',to:'972501234567',type:'text',text:{body:'Wiss בדרך לפגישה',preview_url:false}});
  });
});
test('out-of-window or invalid replies never contact Meta',async()=>{
  await withFetch([],async mock=>{
    for(const inboundAt of [new Date(Date.now()-86400001),new Date('invalid'),new Date(Date.now()+120000)]) {
      await assert.rejects(sendWhatsappReply({to:'+972501234567',text:'test',inboundAt}),{code:'reply_window_expired'});
    }
    assert.equal(mock.calls.length,0);
  });
});


test("rich summary sends eight body fields and a separate URL button suffix", async () => {
  await withFetch([{ method: "POST", url: ENDPOINT, response: { json: fixture("meta", "message-sent") } }], async mock => {
    await whatsapp().sendTemplate({ ...MESSAGE, template: "meeting_summary_rich", variables: Array(8).fill("בדיקה"), urlButtonSuffix: "01M5DWAAYEX14Y2HSEKEN22A9K" });
    const body = jsonBody<{template: {name: string; components: unknown[]}}>(mock.calls[0]);
    assert.equal(body.template.name, "wiss_meeting_summary_v2");
    assert.deepEqual(body.template.components[1], {type: "button", sub_type: "url", index: "0", parameters: [{type: "text", text: "01M5DWAAYEX14Y2HSEKEN22A9K"}]});
  });
});

test("rich summary refuses missing or unsafe URL suffix and incorrect body arity without sending", async () => {
  await withFetch([], async mock => {
    for (const suffix of [undefined, "https://evil.test/", "../settings", "01M5DWAAYEX14Y2HSEKEN22A9K?share=public"]) {
      await assert.rejects(whatsapp().sendTemplate({...MESSAGE, template: "meeting_summary_rich", variables: Array(8).fill("בדיקה"), urlButtonSuffix: suffix}), DeliveryError);
    }
    await assert.rejects(whatsapp().sendTemplate({...MESSAGE, template: "meeting_summary_rich", urlButtonSuffix: "01M5DWAAYEX14Y2HSEKEN22A9K"}), DeliveryError);
    assert.equal(mock.calls.length, 0);
  });
});

test("compact summary uses matching approved arity and preserves the meeting button", async () => {
  for (let n = 0; n <= 3; n++) {
    await withFetch([{method:"POST",url:ENDPOINT,response:{json:fixture("meta","message-sent")}}], async mock => {
      await whatsapp().sendTemplate({...MESSAGE,template:"meeting_summary_compact",variables:Array(n+2).fill("בדיקה"),urlButtonSuffix:"01M5DWAAYEX14Y2HSEKEN22A9K"});
      const body = jsonBody<{template:{name:string;components:{parameters:{type:string;text:string}[]}[]}}>(mock.calls[0]);
      assert.equal(body.template.name, `wiss_meeting_summary_v3_${n}`);
      assert.equal(body.template.components[0].parameters.length,n+2);
      assert.equal(body.template.components[1].parameters[0].text,"01M5DWAAYEX14Y2HSEKEN22A9K");
    });
  }
});
test("compact rejects malformed destination and invalid arity without sending", async () => {
  await withFetch([], async mock => {
    for (const variables of [[],["one"],Array(6).fill("point")]) {
      await assert.rejects(whatsapp().sendTemplate({...MESSAGE,template:"meeting_summary_compact",variables,urlButtonSuffix:"01M5DWAAYEX14Y2HSEKEN22A9K"}),DeliveryError);
    }
    await assert.rejects(whatsapp().sendTemplate({...MESSAGE,template:"meeting_summary_compact",variables:["title","0"],urlButtonSuffix:"../settings"}),DeliveryError);
    assert.equal(mock.calls.length,0);
  });
});
