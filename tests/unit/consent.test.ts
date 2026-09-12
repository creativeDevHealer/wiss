import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CONSENT_MAX_AGE_SECONDS,
  PREFERENCE_KEYS,
  canStore,
  parseConsent,
  readCookie,
  serializeConsent,
} from "../../src/lib/consent";

const now = () => Math.floor(Date.now() / 1000);

test("the consent cookie round-trips", () => {
  const at = now();
  for (const preferences of [true, false]) {
    const parsed = parseConsent(serializeConsent({ preferences, decidedAt: at }));
    assert.deepEqual(parsed, { version: 1, preferences, decidedAt: at });
  }
});

test("anything else is no answer, so the banner asks", () => {
  for (const raw of [null, undefined, "", "yes", "v1.p2.1", "v2.p1.1", "v1.p1.", "v1.p1.abc"]) {
    assert.equal(parseConsent(raw), null, String(raw));
  }
});

test("an answer older than the cookie's lifetime has lapsed", () => {
  assert.equal(parseConsent(`v1.p1.${now() - CONSENT_MAX_AGE_SECONDS - 60}`), null);
  assert.ok(parseConsent(`v1.p1.${now() - CONSENT_MAX_AGE_SECONDS + 60}`));
});

test("readCookie picks one cookie out of a header", () => {
  const header = "sb-abc-auth-token=xyz; wiss_consent=v1.p0.1757000000; other=1";
  assert.equal(readCookie(header, "wiss_consent"), "v1.p0.1757000000");
  assert.equal(readCookie(header, "missing"), null);
});

test("without an answer, only necessary storage may be written", () => {
  // No document here: the same as a visitor who has not answered.
  assert.equal(canStore("necessary"), true);
  assert.equal(canStore("preferences"), false);
});

test("the preference keys include the store's two writes", () => {
  for (const key of ["wiss.theme", "wiss.layout.v2"]) assert.ok((PREFERENCE_KEYS as readonly string[]).includes(key), key);
});
