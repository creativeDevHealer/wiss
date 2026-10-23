import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveMirroredPlan } from "../../src/lib/server/plan-resolution";
import { PAY_ERROR_KEYS, payErrorKind, payErrorText } from "../../src/lib/payment-errors";
import { translate } from "../../src/lib/i18n/translate";

/**
 * A plan switch that charges is a pending update: its items change only once
 * paid, and it carries no metadata. The mirror must read the plan from the
 * billed price, and a refused payment must be said for what it was.
 */

test("the mirror reads the plan from the billed price first, then metadata, then its own row", () => {
  const existing = { plan_code: "pro", interval: "monthly" };
  // A paid switch: the price is Business, the metadata still says Pro.
  assert.deepEqual(
    resolveMirroredPlan({ billed: { planCode: "business", interval: "annual" }, metadata: { plan_code: "pro", interval: "monthly" }, existing }),
    { planCode: "business", interval: "annual" },
  );
  // A pending (unpaid) switch: the price is still Pro — so is the plan.
  assert.deepEqual(
    resolveMirroredPlan({ billed: { planCode: "pro", interval: "monthly" }, metadata: { plan_code: "pro" }, existing }),
    { planCode: "pro", interval: "monthly" },
  );
  // A price this database does not know: the metadata.
  assert.deepEqual(resolveMirroredPlan({ billed: null, metadata: { plan_code: "business", interval: "annual" }, existing }), {
    planCode: "business",
    interval: "annual",
  });
  // Neither: the row as it was.
  assert.deepEqual(resolveMirroredPlan({ billed: null, metadata: {}, existing }), { planCode: "pro", interval: "monthly" });
  assert.deepEqual(resolveMirroredPlan({ billed: null, metadata: {}, existing: null }), { planCode: null, interval: "monthly" });
});

test("a Radar block is said as a block, never as a card to update", () => {
  assert.equal(payErrorKind({ outcome: "blocked", code: "card_declined" }), "blocked");
  assert.equal(payErrorKind({ code: "card_declined", declineCode: "fraudulent" }), "blocked");
  assert.equal(payErrorKind({ code: "card_declined", declineCode: "merchant_blacklist" }), "blocked");
});

test("each named reason gets its own line; any other decline is the generic decline", () => {
  assert.equal(payErrorKind({ code: "card_declined", declineCode: "insufficient_funds" }), "insufficient_funds");
  assert.equal(payErrorKind({ code: "incorrect_cvc" }), "incorrect_cvc");
  assert.equal(payErrorKind({ code: "card_declined", declineCode: "incorrect_cvc" }), "incorrect_cvc");
  assert.equal(payErrorKind({ code: "expired_card" }), "expired_card");
  assert.equal(payErrorKind({ code: "payment_intent_authentication_failure" }), "authentication");
  assert.equal(payErrorKind({ code: "card_declined", declineCode: "authentication_required" }), "authentication");
  assert.equal(payErrorKind({ code: "processing_error" }), "processing");
  assert.equal(payErrorKind({ code: "card_declined", declineCode: "generic_decline" }), "declined");
  assert.equal(payErrorKind({ code: "card_declined" }), "declined");
  // Stripe Checkout's own refusal code, with its decline code.
  assert.equal(payErrorKind({ code: "paymentFailed", declineCode: "insufficient_funds" }), "insufficient_funds");
  assert.equal(payErrorKind({ code: "paymentFailed" }), "declined");
});

test("anything else shows the provider's own message, else the generic line", () => {
  const t = (key: string) => translate("he", key);
  assert.equal(payErrorKind({ code: "payment_intent_unexpected_state" }), null);
  assert.equal(payErrorText(t, { code: "payment_intent_unexpected_state", message: "המסר של Stripe." }), "המסר של Stripe.");
  assert.equal(payErrorText(t, { code: "payment_intent_unexpected_state" }), translate("he", "plat.checkout.payError.generic"));
  assert.match(payErrorText(t, { outcome: "blocked" }), /בדיקות האבטחה של ספק התשלום/);
});

test("every reason has its wording in Hebrew and English", () => {
  for (const key of Object.values(PAY_ERROR_KEYS)) {
    for (const locale of ["he", "en"] as const) {
      const text = translate(locale, key);
      assert.notEqual(text, key, `${locale}: ${key} is missing`);
      assert.ok(text.length > 20, `${locale}: ${key} says something`);
    }
  }
  assert.match(translate("en", PAY_ERROR_KEYS.blocked), /security checks blocked/);
});

test("a switch ends the trial from the provider's own status, whatever the mirror says", async () => {
  const { endsTrialNow } = await import("../../src/lib/server/api/billing");
  // Pro trial to Business (no trial): ends, so the full price is charged today.
  assert.equal(endsTrialNow({ status: "trialing" }, { trial_days: null }), true);
  assert.equal(endsTrialNow({ status: "trialing" }, { trial_days: 0 }), true);
  // To a plan that offers a trial of its own: the running trial carries on.
  assert.equal(endsTrialNow({ status: "trialing" }, { trial_days: 7 }), false);
  // Already paying: nothing to end.
  assert.equal(endsTrialNow({ status: "active" }, { trial_days: null }), false);
  assert.equal(endsTrialNow({ status: "past_due" }, { trial_days: null }), false);
});

test("explicit debit policy rejection is clear in Checkout, without relabelling bank declines", () => {
  for (const message of ["כרטיסי חיוב מידי אינם מתקבלים.", "Debit cards are not accepted.", "Your debit card is not supported."]) {
    assert.equal(payErrorKind({ code: "paymentFailed", message }), "debit_unsupported");
    assert.match(payErrorText(k => translate("he", k), { code: null, message }), /אנחנו לא מקבלים כרטיסי דביט/);
  }
  for (const message of ["Your card was declined.", "Your debit card has expired.", "Credit cards are not supported."]) {
    assert.equal(payErrorKind({ code: "paymentFailed", message }), "declined");
  }
});
