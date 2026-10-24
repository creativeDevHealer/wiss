import { test } from "node:test";
import assert from "node:assert/strict";
import { registrationMarker, confirmedRegistrationEvent } from "../../src/lib/server/marketingRegistration";

test("registration requires a server-issued new-account marker and verified email, including OAuth", () => {
  const previous = process.env.AUTH_SECRET;
  process.env.AUTH_SECRET = "unit-test-secret-not-a-real-credential";
  try {
    const marker = registrationMarker("new-google-account");
    assert.equal(confirmedRegistrationEvent("new-google-account", true), null);
    assert.equal(confirmedRegistrationEvent("new-google-account", false, marker), null);
    assert.equal(confirmedRegistrationEvent("different-existing-account", true, marker), null);
    assert.equal(confirmedRegistrationEvent("new-google-account", true, "forged"), null);
    assert.equal(confirmedRegistrationEvent("new-google-account", true, marker), `registration-${marker}`);
    assert.equal(marker.includes("google"), false);
  } finally {
    if (previous === undefined) delete process.env.AUTH_SECRET; else process.env.AUTH_SECRET = previous;
  }
});
