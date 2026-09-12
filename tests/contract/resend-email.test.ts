/**
 * Contract: the Resend email API as email() in adapters/delivery.ts calls it
 * (RESEND_API_KEY set, stubs off).
 *
 * Pins POST https://api.resend.com/emails (bearer key, Idempotency-Key capped
 * at 256 characters, from/to[]/subject/html/text, List-Unsubscribe headers
 * with RFC 8058 one-click, tags as {name,value}, a bounding abort signal); the
 * mapping of {id} onto messageId; and the DeliveryError classification —
 * 408/409/425/429/5xx and every transport failure retryable, 401/403
 * provider_rejected, a 422 about the `to` address invalid_recipient, any other
 * 4xx a non-retryable send_failed. A message carries "status (code)" only; the
 * provider's words go to the redacting log.
 *
 * Fixtures follow Resend's documented POST /emails response {id} and its error
 * body {statusCode, message, name} (missing_api_key, invalid_api_key,
 * validation_error, rate_limit_exceeded, application_error).
 */
// Configuration before the modules read it — must stay the first import.
import "./env/resend-email";
import { test } from "node:test";
import assert from "node:assert/strict";
import { DeliveryError, email, emailConfigured, type EmailMessage } from "../../src/lib/server/adapters/delivery";
import { fixture, jsonBody, rejection, withFetch, type RecordedResponse } from "./harness";

const ENDPOINT = "https://api.resend.com/emails";
const SESSION = "01J9ZK3M4N5P6Q7R8S9T0V1W2X";
const MESSAGE: EmailMessage = {
  to: "dana@example.com",
  subject: "סיכום פגישה: סקירת רבעון Q3",
  html: '<!doctype html><html dir="rtl" lang="he"><body><p>תקציר הפגישה</p></body></html>',
  text: "סיכום פגישה: סקירת רבעון Q3\n\nתקציר הפגישה",
  idempotencyKey: `delivery:${SESSION}:email:dana@example.com`,
  unsubscribe: { url: "https://app.wiss.test/api/v1/public/unsubscribe?t=abc123", oneClick: true },
  tags: { kind: "summary", session: SESSION },
};
const RATE_LIMIT_HEADERS = { "ratelimit-limit": "2", "ratelimit-remaining": "0", "ratelimit-reset": "1", "retry-after": "1" };

/** One send answered by `response`; resolves to the DeliveryError it must reject with. */
async function expectDeliveryError(response: RecordedResponse, code: string, retryable: boolean, label: string) {
  return withFetch([{ method: "POST", url: ENDPOINT, response }], async (mock) => {
    const err = await rejection(email().send(MESSAGE));
    assert.ok(err instanceof DeliveryError, label);
    assert.equal(err.code, code, label);
    assert.equal(err.retryable, retryable, label);
    assert.equal(mock.calls.length, 1, "retries belong to the delivery job, not the adapter");
    return err;
  });
}

/** Runs `fn` with console.error captured and returns the structured lines written there (log.ts sends warn and error to it). */
async function captureLog(fn: () => Promise<void>): Promise<Record<string, unknown>[]> {
  const lines: Record<string, unknown>[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    try {
      lines.push(JSON.parse(String(args[0])) as Record<string, unknown>);
    } catch {
      /* not a structured line */
    }
  };
  try {
    await fn();
  } finally {
    console.error = original;
  }
  return lines;
}

test("posts the message with the bearer key, an idempotency key and one-click unsubscribe headers", async () => {
  assert.equal(emailConfigured(), true);
  await withFetch([{ method: "POST", url: ENDPOINT, response: { json: fixture("resend", "email-sent") } }], async (mock) => {
    const result = await email().send(MESSAGE);
    assert.deepEqual(result, { messageId: "49a3999c-0ce1-4ea6-ab68-afcd6dc2e794" });

    assert.equal(mock.calls.length, 1);
    const [call] = mock.calls;
    assert.equal(call.method, "POST");
    assert.equal(call.url, ENDPOINT);
    assert.equal(call.headers.authorization, "Bearer test-key");
    assert.equal(call.headers["content-type"], "application/json");
    assert.equal(call.headers["idempotency-key"], MESSAGE.idempotencyKey);
    assert.ok(call.signal, "the request is bounded by an abort signal");
    assert.deepEqual(jsonBody(call), {
      from: "Wiss <summaries@wiss.test>",
      to: ["dana@example.com"],
      subject: MESSAGE.subject,
      html: MESSAGE.html,
      text: MESSAGE.text,
      headers: {
        "List-Unsubscribe": "<https://app.wiss.test/api/v1/public/unsubscribe?t=abc123>",
        "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
      },
      tags: [
        { name: "kind", value: "summary" },
        { name: "session", value: SESSION },
      ],
    });
  });
});

test("the idempotency key is capped at Resend's 256 characters; the legacy unsubscribeUrl is not one-click", async () => {
  const long = { ...MESSAGE, idempotencyKey: "k".repeat(300), unsubscribe: undefined, unsubscribeUrl: "https://app.wiss.test/settings/notifications", tags: undefined };
  await withFetch([{ method: "POST", url: ENDPOINT, response: { json: fixture("resend", "email-sent") } }], async (mock) => {
    await email().send(long);
    const [call] = mock.calls;
    assert.equal(call.headers["idempotency-key"], "k".repeat(256));
    const body = jsonBody(call);
    assert.deepEqual(body.headers, { "List-Unsubscribe": "<https://app.wiss.test/settings/notifications>" });
    assert.deepEqual(body.tags, []);
  });
});

test("429 and 5xx are a retryable send_failed", async () => {
  for (const [status, name] of [[429, "error-429"], [500, "error-500"]] as const) {
    await expectDeliveryError({ status, headers: RATE_LIMIT_HEADERS, json: fixture("resend", name) }, "send_failed", true, `HTTP ${status}`);
  }
});

test("408, 409 and 425 are retryable; any other 4xx is a non-retryable send_failed", async () => {
  for (const [status, name] of [[408, "application_error"], [409, "concurrent_idempotent_requests"], [425, "application_error"]] as const) {
    await expectDeliveryError({ status, json: { statusCode: status, message: "Try the request again later.", name } }, "send_failed", true, `HTTP ${status}`);
  }
  for (const [status, name] of [[400, "invalid_parameter"], [404, "not_found"]] as const) {
    await expectDeliveryError({ status, json: { statusCode: status, message: "The request was refused.", name } }, "send_failed", false, `HTTP ${status}`);
  }
});

test("a 409 for an Idempotency-Key reused with a different payload is not retried: it would be refused again", async () => {
  const body = { statusCode: 409, message: "Same idempotency key used with a different request payload.", name: "invalid_idempotent_request" };
  await expectDeliveryError({ status: 409, json: body }, "send_failed", false, "invalid_idempotent_request");
});

test("a 422 rejecting the `to` address is a non-retryable invalid_recipient", async () => {
  await expectDeliveryError({ status: 422, json: fixture("resend", "error-422-recipient") }, "invalid_recipient", false, "HTTP 422");
});

test("a 422 about the `from` address is our configuration, not an invalid recipient", async () => {
  // invalid_recipient suppresses the address (workers/deliver.ts), so the sender's own mistake must not read as one.
  const body = {
    statusCode: 422,
    message: "Invalid `from` field. The email address needs to follow the `email@example.com` or `Name <email@example.com>` format.",
    name: "validation_error",
  };
  await expectDeliveryError({ status: 422, json: body }, "send_failed", false, "from");
});

test("401 and 403 are a non-retryable provider_rejected", async () => {
  for (const [status, name] of [[401, "error-401"], [403, "error-403"]] as const) {
    await expectDeliveryError({ status, json: fixture("resend", name) }, "provider_rejected", false, `HTTP ${status}`);
  }
});

test("a refusal's message is its status and code; the provider's words go to the redacting log", async () => {
  let err: unknown;
  const lines = await captureLog(() =>
    withFetch([{ method: "POST", url: ENDPOINT, response: { status: 422, json: fixture("resend", "error-422-recipient") } }], async () => {
      err = await rejection(email().send(MESSAGE));
    }),
  );
  assert.ok(err instanceof DeliveryError);
  assert.equal(err.message, "resend 422 (validation_error)");

  const refused = lines.find((line) => line.msg === "provider refused a request");
  assert.ok(refused, "the refusal is logged");
  assert.equal(refused.provider, "resend");
  assert.equal(refused.status, 422);
  assert.equal(refused.provider_code, "validation_error");
  assert.match(String(refused.provider_response), /Invalid `to` field/);
  assert.ok(!String(refused.provider_response).includes("email@example.com"), "addresses in the body are masked");
});

test("a timeout, an abort or a dropped connection is a retryable send_failed, not the transport's own error", { timeout: 5_000 }, async () => {
  for (const [label, response, message] of [
    ["timeout", { delayMs: 20, timeout: "TimeoutError" }, "resend timed out"],
    ["abort", { timeout: "AbortError" }, "resend request aborted"],
    ["network", { networkError: true }, "resend unreachable"],
  ] as [string, RecordedResponse, string][]) {
    const err = await expectDeliveryError(response, "send_failed", true, label);
    assert.equal(err.message, message);
  }
});

test("a 200 that is not JSON, or names no id, is a retryable send_failed: the Idempotency-Key makes the retry safe", async () => {
  await expectDeliveryError({ text: "OK", headers: { "content-type": "text/plain" } }, "send_failed", true, "not JSON");
  await expectDeliveryError({ json: {} }, "send_failed", true, "no id");
});
