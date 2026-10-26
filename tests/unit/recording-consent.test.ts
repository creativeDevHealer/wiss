import { test } from "node:test";
import assert from "node:assert/strict";
import { hasCurrentRecordingConsent, RECORDING_CONSENT_VERSION } from "../../src/lib/recording-consent";
import { FAILURE_CODES } from "../../src/lib/server/problem";

test("a new account with quota still requires explicit recording consent", () => {
  assert.equal(hasCurrentRecordingConsent(null, null), false);
  assert.equal(hasCurrentRecordingConsent(null, RECORDING_CONSENT_VERSION), false);
  assert.equal(hasCurrentRecordingConsent(new Date(), null), false);
  assert.equal(hasCurrentRecordingConsent(new Date(), "outdated"), false);
  assert.equal(hasCurrentRecordingConsent(new Date(), RECORDING_CONSENT_VERSION), true);
});
test("missing consent must not direct the customer to buy more quota or retry automatically", () => {
  assert.equal(FAILURE_CODES.consent_required.retryable, false);
  assert.equal(FAILURE_CODES.consent_required.stage, "dispatch");
  assert.equal(FAILURE_CODES.quota_exceeded.retryable, "after_topup");
});
