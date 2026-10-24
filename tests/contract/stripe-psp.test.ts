/**
 * Contract: the Stripe REST API as psp() in adapters/psp.ts calls it through
 * lib/server/stripe.ts (PSP_PROVIDER=stripe, STRIPE_API_VERSION=2024-06-20),
 * plus the pure webhook signature check and event normalisation.
 *
 * Pins form-encoded requests to /v1/checkout/sessions, /v1/subscriptions,
 * /v1/payment_intents, /v1/refunds and /v1/customers (bearer key, a pinned
 * Stripe-Version, Idempotency-Key on every mutating call); the mapping of
 * checkout.session, subscription (both the 2024 shape and the newer one with
 * the period end on items), payment_intent, refund and an expanded default
 * payment method onto the PaymentProvider types; PspError for 401/402/404/429/
 * 5xx and transport failures, with our sentence rather than Stripe's message;
 * and Stripe's `t=…,v1=…` webhook signature scheme.
 *
 * Fixtures follow Stripe's documented objects (checkout.session, subscription,
 * payment_intent, refund, customer, event) and its error envelope
 * {error:{type, code, decline_code, message, doc_url}}.
 */
// Configuration before the modules read it — must stay the first import.
import "./env/stripe-psp";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { ELEMENTS_API_VERSION, SUBSCRIPTION_CHECKOUT_API_VERSION, psp, verifyStripeSignature } from "../../src/lib/server/adapters/psp";
import { PspError } from "../../src/lib/server/stripe";
import { fixture, formBody, rejection, withFetch } from "./harness";

const API = "https://api.stripe.com/v1";
const WS = "01J9ZK3M4N5P6Q7R8S9T0V1W2X";
const SUB = "sub_1Q2w3E4r5T6y7U8i";
const CUS = "cus_Qa1b2C3d4E5f6G";

const CHECKOUT_INPUT = {
  priceId: "price_1PqRsTuVwXyZpro",
  customerId: null,
  customerEmail: "dana@example.com",
  trialEnd: 1758264000,
  successUrl: "https://app.wiss.test/billing?session_id={CHECKOUT_SESSION_ID}",
  cancelUrl: "https://app.wiss.test/billing?cancelled=1",
  clientReferenceId: WS,
  metadata: { workspace_id: WS, plan_code: "pro" },
  submitMessage: "תחויבו ב-₪149 ב-19 בספטמבר 2026, בסוף תקופת הניסיון.",
  idempotencyKey: `checkout:${WS}:pro:monthly`,
};

function sign(payload: string, secret: string, timestamp: number): string {
  return createHmac("sha256", secret).update(`${timestamp}.${payload}`).digest("hex");
}

// ---------------------------------------------------------------------------
// requests and mapping
// ---------------------------------------------------------------------------

test("createSubscriptionCheckout posts a card-gated trial checkout, form-encoded, with key, version and idempotency", async () => {
  const provider = psp();
  assert.equal(provider.name, "stripe");
  assert.equal(provider.configured, true);
  await withFetch([{ method: "POST", url: `${API}/checkout/sessions`, response: { json: fixture("stripe", "checkout-session") } }], async (mock) => {
    const result = await provider.createSubscriptionCheckout(CHECKOUT_INPUT);
    assert.deepEqual(result, {
      id: "cs_test_a1B2c3D4e5F6g7H8i9J0kLmNoPqRsTuVwXyZ",
      url: "https://checkout.stripe.com/c/pay/cs_test_a1B2c3D4e5F6g7H8i9J0kLmNoPqRsTuVwXyZ#fidkdWxOYHwnPyd1blpxYHZxWjA0",
      clientSecret: null,
    });

    assert.equal(mock.calls.length, 1);
    const [call] = mock.calls;
    assert.equal(call.method, "POST");
    assert.equal(call.url, `${API}/checkout/sessions`);
    assert.equal(call.headers.authorization, "Bearer test-key");
    assert.equal(call.headers["stripe-version"], SUBSCRIPTION_CHECKOUT_API_VERSION);
    assert.equal(call.headers["content-type"], "application/x-www-form-urlencoded");
    assert.equal(call.headers["idempotency-key"], CHECKOUT_INPUT.idempotencyKey);
    assert.ok(call.signal, "the request is bounded by an abort signal");
    assert.deepEqual(Object.fromEntries(formBody(call)), {
      mode: "subscription",
      "line_items[0][price]": "price_1PqRsTuVwXyZpro",
      "line_items[0][quantity]": "1",
      success_url: CHECKOUT_INPUT.successUrl,
      cancel_url: CHECKOUT_INPUT.cancelUrl,
      client_reference_id: WS,
      payment_method_collection: "always",
      "payment_method_types[0]": "card",
      "payment_method_options[card][restrictions][funding_types_blocked][0]": "debit",
      "subscription_data[billing_mode][type]": "classic",
      "metadata[workspace_id]": WS,
      "metadata[plan_code]": "pro",
      "subscription_data[metadata][workspace_id]": WS,
      "subscription_data[metadata][plan_code]": "pro",
      customer_email: "dana@example.com",
      "subscription_data[trial_end]": "1758264000",
      "subscription_data[trial_settings][end_behavior][missing_payment_method]": "cancel",
      "custom_text[submit][message]": CHECKOUT_INPUT.submitMessage,
    });
  });
});

test("createPaymentCheckout prices inline in lower-case currency and keeps the card for off-session use", async () => {
  await withFetch([{ method: "POST", url: `${API}/checkout/sessions`, response: { json: fixture("stripe", "checkout-session") } }], async (mock) => {
    await psp().createPaymentCheckout({
      unitAmountAgorot: 4500,
      quantity: 2,
      currency: "ILS",
      productName: "10 שעות תמלול",
      description: "חבילת שעות נוספות",
      customerId: CUS,
      customerEmail: "dana@example.com",
      saveCard: true,
      successUrl: "https://app.wiss.test/billing?topup=ok",
      cancelUrl: "https://app.wiss.test/billing",
      clientReferenceId: WS,
      metadata: { workspace_id: WS, kind: "topup" },
      submitMessage: null,
      idempotencyKey: `topup:${WS}:1`,
    });
    const form = formBody(mock.calls[0]);
    assert.equal(form.get("mode"), "payment");
    assert.equal(form.get("line_items[0][price_data][currency]"), "ils");
    assert.equal(form.get("line_items[0][price_data][unit_amount]"), "4500");
    assert.equal(form.get("line_items[0][quantity]"), "2");
    assert.equal(form.get("customer"), CUS);
    assert.equal(form.get("customer_email"), null, "an existing customer is not re-identified by email");
    assert.equal(form.get("payment_intent_data[setup_future_usage]"), "off_session");
    assert.equal(form.get("payment_intent_data[metadata][workspace_id]"), WS);
    assert.equal(form.get("custom_text[submit][message]"), null);
    assert.equal(mock.calls[0].headers["idempotency-key"], `topup:${WS}:1`);
  });
});

test("a checkout paid on this site is an Elements session at its own Stripe-Version, returning the client secret", async () => {
  // Stripe's Elements session (ui_mode "elements"): no hosted url, a client
  // secret for Stripe.js's initCheckoutElementsSdk.
  const elements = {
    ...(fixture("stripe", "checkout-session") as Record<string, unknown>),
    ui_mode: "elements",
    url: null,
    client_secret: "cs_test_a1B2c3D4e5F6g7H8i9J0kLmNoPqRsTuVwXyZ_secret_Zyx987",
  };
  const RETURN = "https://app.wiss.test/settings?tab=billing&checkout=success";
  await withFetch([
    { method: "POST", url: `${API}/checkout/sessions`, response: { json: elements } },
    { method: "POST", url: `${API}/checkout/sessions`, response: { json: elements } },
  ], async (mock) => {
    const result = await psp().createSubscriptionCheckout({ ...CHECKOUT_INPUT, embedded: { returnUrl: RETURN } });
    assert.deepEqual(result, {
      id: "cs_test_a1B2c3D4e5F6g7H8i9J0kLmNoPqRsTuVwXyZ",
      url: null,
      clientSecret: "cs_test_a1B2c3D4e5F6g7H8i9J0kLmNoPqRsTuVwXyZ_secret_Zyx987",
    });
    // "elements" exists only from dahlia, the release @stripe/stripe-js 9
    // loads; this request alone leaves the pinned version.
    assert.equal(mock.calls[0].headers["stripe-version"], SUBSCRIPTION_CHECKOUT_API_VERSION);
    assert.equal(SUBSCRIPTION_CHECKOUT_API_VERSION, "2026-08-26.dahlia");
    assert.equal(ELEMENTS_API_VERSION, "2026-03-25.dahlia");
    const form = formBody(mock.calls[0]);
    assert.equal(form.get("payment_method_options[card][restrictions][funding_types_blocked][0]"), "debit");
    assert.equal(form.get("payment_method_types[0]"), "card");
    assert.equal(form.get("ui_mode"), "elements");
    assert.equal(form.get("return_url"), RETURN);
    assert.equal(form.get("wallet_options[link][display]"), "never");
    // Stripe rejects these on an Elements session: success and cancel pages,
    // the embedded form's redirect setting, and text beside its own pay button
    // (this site's summary says it instead).
    assert.equal(form.get("success_url"), null);
    assert.equal(form.get("cancel_url"), null);
    assert.equal(form.get("redirect_on_completion"), null);
    assert.equal(form.get("custom_text[submit][message]"), null);
    // At dahlia a new subscription would default to flexible billing mode.
    assert.equal(form.get("subscription_data[billing_mode][type]"), "classic");
    // The rest of the checkout is unchanged: the same card-gated trial and metadata.
    assert.equal(form.get("mode"), "subscription");
    assert.equal(form.get("payment_method_collection"), "always");
    assert.equal(form.get("subscription_data[trial_end]"), "1758264000");
    assert.equal(form.get("subscription_data[trial_settings][end_behavior][missing_payment_method]"), "cancel");
    assert.equal(form.get("subscription_data[metadata][workspace_id]"), WS);

    await psp().createPaymentCheckout({
      embedded: { returnUrl: "https://app.wiss.test/settings?tab=billing&topup=success" },
      unitAmountAgorot: 4500, quantity: 2, currency: "ILS", productName: "10 שעות", description: "שעות",
      customerId: CUS, customerEmail: "dana@example.com", saveCard: true,
      successUrl: "https://app.wiss.test/billing?topup=ok", cancelUrl: "https://app.wiss.test/billing",
      clientReferenceId: WS, metadata: { workspace_id: WS, kind: "topup" },
      submitMessage: "השעות תקפות עד 31 באוקטובר.", idempotencyKey: `topup:${WS}:2`,
    });
    assert.equal(mock.calls[1].headers["stripe-version"], "2026-03-25.dahlia");
    const topup = formBody(mock.calls[1]);
    assert.equal(topup.get("payment_method_options[card][restrictions][funding_types_blocked][0]"), null, "top-ups keep their existing card policy");
    assert.equal(topup.get("ui_mode"), "elements");
    assert.equal(topup.get("mode"), "payment");
    assert.equal(topup.get("success_url"), null);
    assert.equal(topup.get("custom_text[submit][message]"), null);
    assert.equal(topup.get("subscription_data[billing_mode][type]"), null, "billing mode is a subscription's");
    assert.equal(topup.get("payment_intent_data[setup_future_usage]"), "off_session");
    assert.equal(topup.get("wallet_options[link][display]"), "never");
  });
});

test("a hosted checkout keeps the pinned version and its pay-button text", async () => {
  await withFetch([{ method: "POST", url: `${API}/checkout/sessions`, response: { json: fixture("stripe", "checkout-session") } }], async (mock) => {
    await psp().createPaymentCheckout({
      unitAmountAgorot: 4500, quantity: 1, currency: "ILS", productName: "שעה", description: "שעה",
      customerId: CUS, customerEmail: "dana@example.com", saveCard: true,
      successUrl: "https://app.wiss.test/billing?topup=ok", cancelUrl: "https://app.wiss.test/billing",
      clientReferenceId: WS, metadata: { workspace_id: WS, kind: "topup" },
      submitMessage: "השעות תקפות עד 31 באוקטובר.", idempotencyKey: `topup:${WS}:3`,
    });
    assert.equal(mock.calls[0].headers["stripe-version"], "2024-06-20");
    const form = formBody(mock.calls[0]);
    assert.equal(form.get("ui_mode"), null, "Stripe's default: its hosted page");
    assert.equal(form.get("custom_text[submit][message]"), "השעות תקפות עד 31 באוקטובר.");
    assert.equal(form.get("success_url"), "https://app.wiss.test/billing?topup=ok");
  });
});

test("getSubscription GETs the subscription and maps the 2024-06-20 shape", async () => {
  await withFetch([{ method: "GET", url: `${API}/subscriptions/${SUB}`, response: { json: fixture("stripe", "subscription") } }], async (mock) => {
    assert.deepEqual(await psp().getSubscription(SUB), {
      id: SUB,
      customerId: CUS,
      status: "trialing",
      currentPeriodEnd: 1758264000,
      cancelAtPeriodEnd: false,
      trialEnd: 1758264000,
      metadata: { workspace_id: WS, plan_code: "pro" },
      items: [{ id: "si_Qa1b2C3d4E5f6G", priceId: "price_1PqRsTuVwXyZpro", unitAmount: 14900, currency: "ils", quantity: 3 }],
    });
    const [call] = mock.calls;
    assert.equal(call.method, "GET");
    assert.equal(call.body, null);
    assert.equal(call.headers["content-type"], undefined);
    assert.equal(call.headers["idempotency-key"], undefined);
    assert.equal(call.headers["stripe-version"], "2024-06-20");
  });
});

test("invoicePaymentRef reads the payment off the invoice at the pinned version", async () => {
  const INV = "in_1Q2w3E4r5T6y7U8i";
  await withFetch(
    [{ method: "GET", url: `${API}/invoices/${INV}`, response: { json: { id: INV, object: "invoice", payment_intent: "pi_3Q2w3E4r5T6y7U8i", charge: "ch_3Q2w3E4r5T6y7U8i" } } }],
    async (mock) => {
      assert.equal(await psp().invoicePaymentRef(INV), "pi_3Q2w3E4r5T6y7U8i");
      assert.equal(mock.calls.length, 1);
      assert.equal(mock.calls[0].headers["stripe-version"], "2024-06-20");
    },
  );
});

test("invoicePaymentRef falls back to the expanded payments list of newer API versions", async () => {
  const INV = "in_1Q2w3E4r5T6y7U8j";
  await withFetch(
    [
      {
        method: "GET",
        url: /\/invoices\/in_1Q2w3E4r5T6y7U8j\?expand/,
        response: { json: { id: INV, payments: { data: [{ payment: { type: "payment_intent", payment_intent: "pi_3Q2w3E4r5T6y7U8j" } }] } } },
      },
      { method: "GET", url: `${API}/invoices/${INV}`, response: { json: { id: INV, object: "invoice" } } },
    ],
    async (mock) => {
      assert.equal(await psp().invoicePaymentRef(INV), "pi_3Q2w3E4r5T6y7U8j");
      assert.equal(mock.calls.length, 2);
      assert.match(mock.calls[1].url, /expand(\[\]|%5B%5D)=payments/);
    },
  );
});

test("a plan change is paid or not made: error_if_incomplete, and a trial ended on request", async () => {
  await withFetch([{ method: "POST", url: `${API}/subscriptions/${SUB}`, response: { json: fixture("stripe", "subscription") } }], async (mock) => {
    await psp().updateSubscription(
      SUB,
      { items: [{ id: "si_Qa1b2C3d4E5f6G", priceId: "price_business" }], proration: "always_invoice", endTrialNow: true, paymentBehavior: "error_if_incomplete" },
      "plan:test",
    );
    const form = Object.fromEntries(formBody(mock.calls[0]));
    assert.equal(form.payment_behavior, "error_if_incomplete");
    assert.equal(form.trial_end, "now");
    assert.equal(form.proration_behavior, "always_invoice");
  });
});

test("getSubscription maps Stripe's 404 resource_missing to null", async () => {
  await withFetch([{ method: "GET", url: `${API}/subscriptions/sub_missing`, response: { status: 404, json: fixture("stripe", "error-404") } }], async () => {
    assert.equal(await psp().getSubscription("sub_missing"), null);
  });
});

test("updateSubscription and cancelSubscriptionNow carry their idempotency keys", async () => {
  const canceled = { ...fixture<Record<string, unknown>>("stripe", "subscription"), status: "canceled", canceled_at: 1757661000, ended_at: 1757661000 };
  await withFetch(
    [
      { method: "POST", url: `${API}/subscriptions/${SUB}`, response: { json: fixture("stripe", "subscription") } },
      { method: "DELETE", url: `${API}/subscriptions/${SUB}`, response: { json: canceled } },
    ],
    async (mock) => {
      await psp().updateSubscription(
        SUB,
        {
          cancelAtPeriodEnd: false,
          items: [{ id: "si_Qa1b2C3d4E5f6G", priceId: "price_business", quantity: 5 }],
          metadata: { plan_code: "business" },
          proration: "always_invoice",
        },
        `plan-change:${WS}:business`,
      );
      assert.deepEqual(Object.fromEntries(formBody(mock.calls[0])), {
        cancel_at_period_end: "false",
        "items[0][id]": "si_Qa1b2C3d4E5f6G",
        "items[0][price]": "price_business",
        "items[0][quantity]": "5",
        "metadata[plan_code]": "business",
        proration_behavior: "always_invoice",
      });
      assert.equal(mock.calls[0].headers["idempotency-key"], `plan-change:${WS}:business`);

      const result = await psp().cancelSubscriptionNow(SUB, `cancel:${WS}`);
      assert.equal(result.status, "canceled");
      const cancel = mock.calls[1];
      assert.equal(cancel.method, "DELETE");
      assert.equal(cancel.body, null);
      assert.equal(cancel.headers["idempotency-key"], `cancel:${WS}`);
    },
  );
});

test("chargeOffSession confirms an off-session payment intent; refund refunds against it", async () => {
  await withFetch(
    [
      { method: "POST", url: `${API}/payment_intents`, response: { json: fixture("stripe", "payment-intent") } },
      { method: "POST", url: `${API}/refunds`, response: { json: fixture("stripe", "refund") } },
    ],
    async (mock) => {
      const charge = await psp().chargeOffSession({
        customerId: CUS,
        paymentMethodId: "pm_1Q2w3E4r5T6y7U8iVisa",
        amountAgorot: 4500,
        currency: "ILS",
        description: "10 שעות תמלול נוספות",
        metadata: { workspace_id: WS, kind: "auto_recharge" },
        idempotencyKey: `recharge:${WS}:2026-09`,
      });
      assert.deepEqual(charge, { paymentRef: "pi_3Q2w3E4r5T6y7U8i0Recharge", status: "succeeded" });
      assert.deepEqual(Object.fromEntries(formBody(mock.calls[0])), {
        amount: "4500",
        currency: "ils",
        customer: CUS,
        payment_method: "pm_1Q2w3E4r5T6y7U8iVisa",
        off_session: "true",
        confirm: "true",
        description: "10 שעות תמלול נוספות",
        "metadata[workspace_id]": WS,
        "metadata[kind]": "auto_recharge",
      });
      assert.equal(mock.calls[0].headers["idempotency-key"], `recharge:${WS}:2026-09`);

      const refund = await psp().refund({
        paymentRef: charge.paymentRef,
        amountAgorot: 1500,
        metadata: { workspace_id: WS, reason: "cancellation" },
        idempotencyKey: `refund:${WS}:1`,
      });
      assert.deepEqual(refund, { id: "re_3Q2w3E4r5T6y7U8i0Refund", amountAgorot: 1500, status: "succeeded" });
      const form = formBody(mock.calls[1]);
      assert.equal(form.get("payment_intent"), "pi_3Q2w3E4r5T6y7U8i0Recharge");
      assert.equal(form.get("amount"), "1500");
      assert.equal(form.get("reason"), "requested_by_customer");
      assert.equal(mock.calls[1].headers["idempotency-key"], `refund:${WS}:1`);
    },
  );
});

test("defaultPaymentMethod expands the customer's default card and maps it", async () => {
  await withFetch([{ method: "GET", url: `${API}/customers/${CUS}?`, response: { json: fixture("stripe", "customer-expanded") } }], async (mock) => {
    assert.deepEqual(await psp().defaultPaymentMethod(CUS), {
      id: "pm_1Q2w3E4r5T6y7U8iVisa",
      brand: "visa",
      last4: "4242",
      expMonth: 12,
      expYear: 2029,
    });
    assert.equal(mock.calls.length, 1, "no fallback listing when the default is expanded");
    assert.equal(new URL(mock.calls[0].url).searchParams.get("expand[]"), "invoice_settings.default_payment_method");
  });
});

// ---------------------------------------------------------------------------
// failures
// ---------------------------------------------------------------------------

test("429 is a transient PspError whose message is ours, not Stripe's", async () => {
  await withFetch(
    [
      {
        method: "POST",
        url: `${API}/checkout/sessions`,
        response: { status: 429, headers: { "stripe-should-retry": "true", "request-id": "req_RateLimit0001" }, json: fixture("stripe", "error-429") },
      },
    ],
    async (mock) => {
      const err = await rejection(psp().createSubscriptionCheckout(CHECKOUT_INPUT));
      assert.ok(err instanceof PspError);
      assert.equal(err.httpStatus, 429);
      assert.equal(err.pspType, "invalid_request_error");
      assert.equal(err.pspCode, "rate_limit");
      assert.equal(err.isTransient, true);
      assert.equal(err.isCardError, false);
      assert.equal(err.code, "conflict");
      assert.equal(err.meta.code, "psp_refused");
      assert.equal(err.message, "The payment provider refused the request.");
      assert.equal(mock.calls.length, 1);
    },
  );
});

test("401 and 403 are a non-transient PspError that does not carry Stripe's message", async () => {
  for (const status of [401, 403]) {
    await withFetch([{ method: "POST", url: `${API}/checkout/sessions`, response: { status, json: fixture("stripe", "error-401") } }], async () => {
      const err = await rejection(psp().createSubscriptionCheckout(CHECKOUT_INPUT));
      assert.ok(err instanceof PspError, `status ${status}`);
      assert.equal(err.httpStatus, status);
      assert.equal(err.isTransient, false);
      assert.equal(err.meta.code, "psp_refused");
      assert.equal(err.message, "The payment provider refused the request.");
    });
  }
});

test("a 402 card_error is a card decline with its decline code", async () => {
  await withFetch([{ method: "POST", url: `${API}/payment_intents`, response: { status: 402, json: fixture("stripe", "error-402-card") } }], async () => {
    const err = await rejection(
      psp().chargeOffSession({
        customerId: CUS,
        paymentMethodId: "pm_1Q2w3E4r5T6y7U8iVisa",
        amountAgorot: 4500,
        currency: "ils",
        description: "auto-recharge",
        metadata: {},
        idempotencyKey: `recharge:${WS}:2026-09`,
      }),
    );
    assert.ok(err instanceof PspError);
    assert.equal(err.isCardError, true);
    assert.equal(err.isTransient, false);
    assert.equal(err.pspCode, "card_declined");
    assert.equal(err.declineCode, "insufficient_funds");
    assert.equal(err.meta.code, "card_declined");
    assert.equal(err.message, "The card was declined by the payment provider.");
  });
});

test("a transport timeout is a transient psp_unreachable PspError, not a hang", { timeout: 5_000 }, async () => {
  await withFetch([{ method: "POST", url: `${API}/checkout/sessions`, response: { delayMs: 25, timeout: "TimeoutError" } }], async () => {
    const err = await rejection(psp().createSubscriptionCheckout(CHECKOUT_INPUT));
    assert.ok(err instanceof PspError);
    assert.equal(err.httpStatus, 0);
    assert.equal(err.pspType, "api_connection_error");
    assert.equal(err.isTransient, true);
    assert.equal(err.meta.code, "psp_unreachable");
    assert.equal(err.message, "The payment provider could not be reached.");
  });
});

test("a 5xx with a non-JSON body is still a transient PspError", async () => {
  await withFetch(
    [{ method: "POST", url: `${API}/checkout/sessions`, response: { status: 502, text: "<html><body>502 Bad Gateway</body></html>" } }],
    async () => {
      const err = await rejection(psp().createSubscriptionCheckout(CHECKOUT_INPUT));
      assert.ok(err instanceof PspError);
      assert.equal(err.httpStatus, 502);
      assert.equal(err.pspType, null);
      assert.equal(err.isTransient, true);
    },
  );
});

test("a 200 whose body is not a Stripe object is a transient psp_unreachable PspError, never an empty checkout", async () => {
  for (const text of ["<html>maintenance</html>", ""]) {
    await withFetch([{ method: "POST", url: `${API}/checkout/sessions`, response: { text } }], async () => {
      const err = await rejection(psp().createSubscriptionCheckout(CHECKOUT_INPUT));
      assert.ok(err instanceof PspError);
      assert.equal(err.httpStatus, 0);
      assert.equal(err.isTransient, true);
      assert.equal(err.meta.code, "psp_unreachable");
    });
  }
});

test("a network failure and an abort are transient psp_unreachable PspErrors too", async () => {
  for (const response of [{ networkError: true as const }, { timeout: "AbortError" as const }]) {
    await withFetch([{ method: "GET", url: `${API}/subscriptions/${SUB}`, response }], async () => {
      const err = await rejection(psp().getSubscription(SUB));
      assert.ok(err instanceof PspError);
      assert.equal(err.isTransient, true);
      assert.equal(err.meta.code, "psp_unreachable");
    });
  }
});

// ---------------------------------------------------------------------------
// webhooks
// ---------------------------------------------------------------------------

test("verifyStripeSignature accepts Stripe's t=…,v1=… HMAC-SHA256 over `${t}.${body}`, including during rotation", () => {
  const secret = "whsec_test-key";
  const payload = JSON.stringify(fixture("stripe", "event-checkout-completed"));
  const t = Math.floor(Date.now() / 1000);
  const sig = sign(payload, secret, t);

  assert.equal(verifyStripeSignature(payload, `t=${t},v1=${sig}`, secret), true);
  assert.equal(verifyStripeSignature(payload, `t=${t},v1=${"0".repeat(64)},v1=${sig}`, secret), true, "any v1 may match");
  assert.equal(verifyStripeSignature(payload, `t=${t},v0=${sig}`, secret), false, "only the v1 scheme counts");
  assert.equal(verifyStripeSignature(payload.replace("4500", "45000"), `t=${t},v1=${sig}`, secret), false, "tampered body");
  assert.equal(verifyStripeSignature(payload, `t=${t},v1=${sign(payload, "whsec_other", t)}`, secret), false, "wrong secret");
  assert.equal(verifyStripeSignature(payload, `v1=${sig}`, secret), false, "no timestamp");
  assert.equal(verifyStripeSignature(payload, "", secret), false, "no header");
});

test("verifyStripeSignature refuses a timestamp outside the five-minute replay window", () => {
  const secret = "whsec_test-key";
  const payload = JSON.stringify(fixture("stripe", "event-checkout-completed"));
  const now = Math.floor(Date.now() / 1000);
  for (const [t, ok] of [[now - 290, true], [now - 310, false], [now + 310, false]] as const) {
    assert.equal(verifyStripeSignature(payload, `t=${t},v1=${sign(payload, secret, t)}`, secret), ok, `offset ${t - now}s`);
  }
});

test("verifyWebhook reads the stripe-signature header with STRIPE_WEBHOOK_SECRET; parseWebhook reads the envelope", () => {
  const raw = JSON.stringify(fixture("stripe", "event-checkout-completed"));
  const t = Math.floor(Date.now() / 1000);
  const provider = psp();
  assert.equal(provider.verifyWebhook(raw, new Headers({ "stripe-signature": `t=${t},v1=${sign(raw, "whsec_test-key", t)}` })), true);
  assert.equal(provider.verifyWebhook(raw, new Headers()), false);
  assert.deepEqual(provider.parseWebhook(raw), { id: "evt_1Q2w3E4r5T6y7U8iCheckout", type: "checkout.session.completed", created: 1757660650 });
  assert.equal(provider.parseWebhook("not json"), null);
});

test("normalizeEvent maps checkout.session.completed onto checkout.completed", () => {
  const event = fixture("stripe", "event-checkout-completed");
  assert.deepEqual(psp().normalizeEvent("checkout.session.completed", event), {
    type: "checkout.completed",
    mode: "payment",
    checkoutId: "cs_test_b2C3d4E5f6G7h8I9j0K1lMnOpQrStUvWxYzA",
    customerId: CUS,
    subscriptionId: null,
    paymentRef: "pi_3Q2w3E4r5T6y7U8i0Topup",
    amountTotal: 4500,
    currency: "ils",
    clientReferenceId: WS,
    metadata: { workspace_id: WS, kind: "topup", hours: "10" },
  });
});

test("normalizeEvent reads the newer subscription shape: period end on items, cancel_at, expanded customer", () => {
  const event = fixture("stripe", "event-subscription-updated");
  assert.deepEqual(psp().normalizeEvent("customer.subscription.updated", event), {
    type: "subscription.changed",
    subscription: {
      id: SUB,
      customerId: CUS,
      status: "active",
      currentPeriodEnd: 1760942400,
      cancelAtPeriodEnd: true,
      trialEnd: null,
      metadata: { workspace_id: WS, plan_code: "pro" },
      items: [{ id: "si_Qa1b2C3d4E5f6G", priceId: "price_1PqRsTuVwXyZpro", unitAmount: 14900, currency: "ils", quantity: 3 }],
    },
  });
  assert.deepEqual(psp().normalizeEvent("radar.early_fraud_warning.created", event), {
    type: "ignored",
    providerType: "radar.early_fraud_warning.created",
  });
});

// ---------------------------------------------------------------------------
// plan switches that charge: preview, pending update, the card
// ---------------------------------------------------------------------------

const PRORATION = 1792060200;

test("previewSubscriptionChange previews the switch's invoice at a fixed proration date", async () => {
  await withFetch(
    [{ method: "POST", url: `${API}/invoices/create_preview`, response: { json: { object: "invoice", amount_due: 70800, currency: "ils" } } }],
    async (mock) => {
      const preview = await psp().previewSubscriptionChange({
        subscriptionId: SUB,
        items: [
          { id: "si_base", priceId: "price_business" },
          { id: "si_seat", deleted: true },
        ],
        endTrialNow: true,
        prorationDate: PRORATION,
      });
      assert.deepEqual(preview, { amountDue: 70800, currency: "ils" });
      assert.equal(mock.calls[0].headers["stripe-version"], "2024-06-20");
      assert.deepEqual(Object.fromEntries(formBody(mock.calls[0])), {
        subscription: SUB,
        "subscription_details[proration_behavior]": "always_invoice",
        "subscription_details[proration_date]": String(PRORATION),
        "subscription_details[items][0][id]": "si_base",
        "subscription_details[items][0][price]": "price_business",
        "subscription_details[items][1][id]": "si_seat",
        "subscription_details[items][1][deleted]": "true",
        "subscription_details[trial_end]": "now",
      });
    },
  );
});

/** A subscription answering a pending update whose attempt Radar blocked. */
function pendingSubscription(overrides: Record<string, unknown> = {}) {
  return {
    ...(fixture("stripe", "subscription") as Record<string, unknown>),
    default_payment_method: "pm_1Q2w3E4r5T6y7U8iSaved",
    pending_update: { expires_at: 1792146600, subscription_items: [{ id: "si_base", price: "price_business" }] },
    latest_invoice: {
      id: "in_1Q2w3E4r5T6y7U8k",
      object: "invoice",
      status: "open",
      hosted_invoice_url: "https://invoice.stripe.com/i/acct_1/test_inv",
      payment_intent: {
        id: "pi_3Q2w3E4r5T6y7U8k",
        object: "payment_intent",
        client_secret: "pi_3Q2w3E4r5T6y7U8k_secret_Abc",
        status: "requires_payment_method",
        payment_method: null,
        last_payment_error: {
          type: "card_error",
          code: "card_declined",
          decline_code: "fraudulent",
          payment_method: { id: "pm_1Q2w3E4r5T6y7U8iSaved", object: "payment_method" },
        },
        latest_charge: { id: "ch_3Q2w3E4r5T6y7U8k", object: "charge", outcome: { type: "blocked", reason: "highest_risk_level" } },
      },
    },
    ...overrides,
  };
}

test("requestSubscriptionChange sends a pending update — no metadata, no deletions — and returns what the browser confirms", async () => {
  await withFetch([{ method: "POST", url: `${API}/subscriptions/${SUB}`, response: { json: pendingSubscription() } }], async (mock) => {
    const change = await psp().requestSubscriptionChange(
      SUB,
      { items: [{ id: "si_base", priceId: "price_business" }], endTrialNow: true, prorationDate: PRORATION },
      `plan:${SUB}:business:annual:2026-10-15T09:30:00.000Z`,
    );
    const [call] = mock.calls;
    assert.equal(call.headers["idempotency-key"], `plan:${SUB}:business:annual:2026-10-15T09:30:00.000Z`);
    assert.deepEqual(Object.fromEntries(formBody(call)), {
      payment_behavior: "pending_if_incomplete",
      proration_behavior: "always_invoice",
      proration_date: String(PRORATION),
      "expand[0]": "latest_invoice.payment_intent.latest_charge",
      "items[0][id]": "si_base",
      "items[0][price]": "price_business",
      trial_end: "now",
    });
    assert.equal(change.pending, true, "a populated pending_update: nothing is applied yet");
    assert.deepEqual(change.payment, {
      invoiceId: "in_1Q2w3E4r5T6y7U8k",
      hostedInvoiceUrl: "https://invoice.stripe.com/i/acct_1/test_inv",
      intentId: "pi_3Q2w3E4r5T6y7U8k",
      clientSecret: "pi_3Q2w3E4r5T6y7U8k_secret_Abc",
      intentStatus: "requires_payment_method",
      paymentMethodId: "pm_1Q2w3E4r5T6y7U8iSaved",
      errorCode: "card_declined",
      declineCode: "fraudulent",
      outcomeType: "blocked",
    });
  });
});

test("a switch whose attempt was paid comes back applied, not pending", async () => {
  const paid = pendingSubscription({
    pending_update: null,
    latest_invoice: {
      id: "in_paid",
      object: "invoice",
      status: "paid",
      payment_intent: { id: "pi_paid", object: "payment_intent", status: "succeeded", client_secret: "pi_paid_secret_x", payment_method: "pm_card" },
    },
  });
  await withFetch([{ method: "POST", url: `${API}/subscriptions/${SUB}`, response: { json: paid } }], async () => {
    const change = await psp().requestSubscriptionChange(
      SUB,
      { items: [{ id: "si_base", priceId: "price_business" }], endTrialNow: false, prorationDate: PRORATION },
      "key",
    );
    assert.equal(change.pending, false);
    assert.equal(change.payment?.intentStatus, "succeeded");
    assert.equal(change.payment?.declineCode, null);
  });
});

test("subscriptionCard reads the subscription's own default card, else the customer's", async () => {
  const card = { id: "pm_sub", object: "payment_method", card: { brand: "visa", last4: "2525", exp_month: 4, exp_year: 2029 } };
  await withFetch(
    [{ method: "GET", url: `${API}/subscriptions/${SUB}?expand[]=default_payment_method`, response: { json: { id: SUB, customer: CUS, default_payment_method: card } } }],
    async () => {
      assert.deepEqual(await psp().subscriptionCard(SUB), { id: "pm_sub", brand: "visa", last4: "2525", expMonth: 4, expYear: 2029 });
    },
  );
  await withFetch(
    [
      { method: "GET", url: `${API}/subscriptions/${SUB}?expand[]=default_payment_method`, response: { json: { id: SUB, customer: CUS, default_payment_method: null } } },
      { method: "GET", url: /\/customers\/cus_Qa1b2C3d4E5f6G\?expand/, response: { json: fixture("stripe", "customer-expanded") } },
    ],
    async (mock) => {
      const fallback = await psp().subscriptionCard(SUB);
      assert.equal(mock.calls.length, 2);
      assert.ok(fallback?.id, "the customer's default card");
    },
  );
});

test("invoice.paid names the charged price; pending_update_applied is a subscription change", () => {
  const event = psp().normalizeEvent("invoice.paid", { data: { object: {
    id: "in_1",
    object: "invoice",
    customer: CUS,
    subscription: SUB,
    payment_intent: "pi_1",
    amount_paid: 70000,
    currency: "ils",
    billing_reason: "subscription_update",
    subscription_details: { metadata: { workspace_id: WS, plan_code: "pro" } },
    lines: {
      data: [
        { amount: -800, description: "Unused time on Pro", price: { id: "price_pro" } },
        { amount: 70800, description: "Remaining time on Business", price: { id: "price_business" } },
      ],
    },
  } } });
  assert.equal(event.type, "invoice.paid");
  if (event.type === "invoice.paid") {
    assert.equal(event.chargedPriceId, "price_business", "the plan paid for, not the metadata's old one");
    assert.equal(event.metadata.plan_code, "pro");
  }
  const applied = psp().normalizeEvent("customer.subscription.pending_update_applied", { data: { object: fixture("stripe", "subscription") } });
  assert.equal(applied.type, "subscription.changed");
});

test("normalizeEvent carries an invoice's billing_reason on payment failure, so a failed switch is told from a failed renewal", () => {
  // The newer shape: the subscription sits under parent.subscription_details.
  const failed = (reason: string) =>
    psp().normalizeEvent("invoice.payment_failed", {
      data: {
        object: {
          id: "in_1Q",
          customer: CUS,
          billing_reason: reason,
          parent: { subscription_details: { subscription: SUB, metadata: { workspace_id: WS } } },
        },
      },
    });
  assert.deepEqual(failed("subscription_update"), {
    type: "invoice.payment_failed",
    invoiceId: "in_1Q",
    customerId: CUS,
    subscriptionId: SUB,
    billingReason: "subscription_update",
    metadata: { workspace_id: WS },
  });
  assert.equal((failed("subscription_cycle") as { billingReason: string }).billingReason, "subscription_cycle");
});

test("phone-only users do not send an internal identity address to Stripe", async () => {
  const email = "12345678-1234-1234-1234-123456789012@phone.wiss.invalid";
  await withFetch([{ method: "POST", url: `${API}/customers`, response: { json: { id: CUS } } }], async (mock) => {
    assert.equal(await psp().createCustomer({ email, metadata: { workspace_id: WS }, idempotencyKey: "phone-customer" }), CUS);
    assert.equal(formBody(mock.calls[0]).has("email"), false);
  });
  await withFetch([{ method: "POST", url: `${API}/checkout/sessions`, response: { json: fixture("stripe", "checkout-session") } }], async (mock) => {
    await psp().createSubscriptionCheckout({ ...CHECKOUT_INPUT, customerEmail: email });
    assert.equal(formBody(mock.calls[0]).has("customer_email"), false);
  });
});
