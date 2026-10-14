// Configuration before the modules read it — must stay the first import.
import "./env/billing-consent";
import { test } from "node:test";
import assert from "node:assert/strict";
import { AUDIT_ACTIONS, audit, auditStrict, type AuditEntry } from "../../src/lib/server/audit";
import {
  CONSENT_TEXT_KEYS,
  consentEntry,
  consentText,
  recordTermsConsent,
  termsRequiredAtCheckout,
} from "../../src/lib/server/billing-consent";
import { ProblemError } from "../../src/lib/server/problem";

/**
 * Spec §14: consent to the terms is the press that commits. The checkout
 * opened for the payment form carries none; its pay press is recorded first,
 * and that record is the evidence — so it fails loudly.
 */

const WHO = { workspaceId: "01J9ZK3M4N5P6Q7R8S9T0V1W2X", userId: "01J9ZK3M4N5P6Q7R8S9T0V1W2Y", ip: "203.0.113.7", userAgent: "test" };
const BODY = {
  session_id: "cs_test_a1B2c3D4e5F6g7H8i9J0kLmNoPqRsTuVwXyZ",
  plan_code: "pro",
  interval: "monthly",
  button: "start_trial",
  locale: "he",
};
const NOW = new Date("2026-10-15T09:30:00.000Z");

test("checkout requires accepted_terms for a plan switch and the hosted page, not for the payment form's session", () => {
  // A new subscription paid in this site's form: opened, nothing accepted yet.
  assert.equal(termsRequiredAtCheckout({ hosted: false, publishableKey: true, change: false }), false);
  // The switch charges on this very request: it is the consent.
  assert.equal(termsRequiredAtCheckout({ hosted: false, publishableKey: true, change: true }), true);
  // The hosted page's button is the consent.
  assert.equal(termsRequiredAtCheckout({ hosted: true, publishableKey: true, change: false }), true);
  // Without a publishable key the server can only make a hosted page.
  assert.equal(termsRequiredAtCheckout({ hosted: false, publishableKey: false, change: false }), true);
});

test("the consent row names the session, plan, button, the exact text shown, the locale and the server's time", () => {
  const entry = consentEntry(WHO, BODY, NOW);
  assert.equal(entry.action, "billing.terms_accepted");
  assert.ok((AUDIT_ACTIONS as readonly string[]).includes("billing.terms_accepted"));
  assert.equal(entry.workspaceId, WHO.workspaceId);
  assert.equal(entry.actorUserId, WHO.userId);
  assert.equal(entry.targetType, "checkout_session");
  // audit_log.target_id is char(26): a Stripe session id never fits, and putting
  // one there failed every payment in production (22001). It goes in metadata.
  assert.equal(entry.targetId, null);
  assert.equal(entry.ip, WHO.ip);
  assert.deepEqual(entry.metadata, {
    session_id: BODY.session_id,
    plan_code: "pro",
    interval: "monthly",
    button: "start_trial",
    text_key: "plat.checkout.consent.startFree",
    text: "בלחיצה על „התחילו עכשיו בחינם” אני מאשר/ת את תנאי השימוש ואת מדיניות הפרטיות.",
    locale: "he",
    accepted_at: "2026-10-15T09:30:00.000Z",
  });
  assert.equal(CONSENT_TEXT_KEYS.pay, "plat.checkout.consent.pay");
  assert.match(consentText("pay", "en"), /^By pressing “Pay” I accept the terms of use and the privacy policy\.$/);
});

test("a body that names no checkout session, plan, cycle or consent button is refused", () => {
  for (const bad of [
    { ...BODY, session_id: "sub_123" },
    { ...BODY, session_id: undefined },
    { ...BODY, plan_code: "" },
    { ...BODY, interval: "weekly" },
    { ...BODY, button: "switch" },
  ]) {
    assert.throws(() => consentEntry(WHO, bad, NOW), (err: unknown) => err instanceof ProblemError && err.status === 422);
  }
});

test("recording the consent writes the row once, and fails when the row cannot be written", async () => {
  const entry = consentEntry(WHO, BODY, NOW);
  const written: AuditEntry[] = [];
  assert.deepEqual(await recordTermsConsent(entry, async (e) => void written.push(e)), {
    recorded: true,
    accepted_at: "2026-10-15T09:30:00.000Z",
  });
  assert.deepEqual(written, [entry]);

  await assert.rejects(
    recordTermsConsent(entry, async () => {
      throw new Error("insert failed");
    }),
    /insert failed/,
  );
});

test("auditStrict throws when the database refuses the write; audit() swallows the same failure", async () => {
  const entry = consentEntry(WHO, BODY, NOW);
  await assert.rejects(auditStrict(entry));
  await assert.doesNotReject(audit(entry));
  // The route's default writer is the strict one.
  await assert.rejects(recordTermsConsent(entry));
});

test("a client return_path is used only when it stays on this site", async () => {
  const { returnPath } = await import("../../src/lib/server/api/billing");
  assert.equal(returnPath({ return_path: "/onboarding?trial=paid" }), "/onboarding?trial=paid");
  assert.equal(returnPath({ return_path: "/settings?tab=billing&paid=topup" }), "/settings?tab=billing&paid=topup");
  // Another origin, however it is spelled, falls back to the server's own path.
  for (const bad of ["//evil.example/x", "/\\evil.example", "https://evil.example/", "evil", "/a b", "", 42, null]) {
    assert.equal(returnPath({ return_path: bad }), null, String(bad));
  }
  assert.equal(returnPath({ return_path: `/${"a".repeat(300)}` }), null, "too long");
  assert.equal(returnPath({}), null);
});

test("a plan-switch press is recorded with the switch's own line, naming the plan, and no oversized target id", async () => {
  const { switchConsentEntry, shownPlanName } = await import("../../src/lib/server/billing-consent");
  const entry = switchConsentEntry(
    WHO,
    { subscriptionId: "sub_1Q2w3E4r5T6y7U8iLongerThanTwentySix", planCode: "business", planName: shownPlanName("business", "Business", "he"), interval: "annual", locale: "he" },
    NOW,
  );
  assert.equal(entry.action, "billing.terms_accepted");
  assert.equal(entry.targetId, null, "target_id is char(26); the subscription id is in the metadata");
  assert.equal(entry.metadata?.subscription_id, "sub_1Q2w3E4r5T6y7U8iLongerThanTwentySix");
  assert.equal(entry.metadata?.button, "switch");
  assert.equal(entry.metadata?.text_key, "plat.checkout.consent.switch");
  assert.equal(entry.metadata?.text, "בלחיצה על „מעבר לביזנס” אני מאשר/ת את תנאי השימוש ואת מדיניות הפרטיות.");
  assert.equal(entry.metadata?.accepted_at, "2026-10-15T09:30:00.000Z");
});
