import { test } from "node:test";
import assert from "node:assert/strict";
import { registrationMarker, confirmedRegistrationEvent } from "../../src/lib/server/marketingRegistration";

test("registration requires a server-issued new-account marker for a signed-in account, without requiring email proof", () => {
  const previous = process.env.AUTH_SECRET;
  process.env.AUTH_SECRET = "unit-test-secret-not-a-real-credential";
  try {
    const marker = registrationMarker("new-google-account");
    assert.equal(confirmedRegistrationEvent("new-google-account"), null);
    assert.equal(confirmedRegistrationEvent("different-existing-account", marker), null);
    assert.equal(confirmedRegistrationEvent("new-google-account", "forged"), null);
    assert.equal(confirmedRegistrationEvent("new-google-account", marker), `registration-${marker}`);
    assert.equal(marker.includes("google"), false);
  } finally {
    if (previous === undefined) delete process.env.AUTH_SECRET; else process.env.AUTH_SECRET = previous;
  }
});
