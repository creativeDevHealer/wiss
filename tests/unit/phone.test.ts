import { test } from "node:test";
import assert from "node:assert/strict";
import { formatPhone, isIsraeliMobile, maskPhone, toE164 } from "../../src/lib/phone";

test("toE164 accepts the formats people type in Israel", () => {
  for (const input of ["050-123-4567", "0501234567", "972501234567", "+972 50 123 4567", "00972501234567", "+972 0 50 123 4567"]) {
    assert.equal(toE164(input), "+972501234567", input);
  }
});

test("toE164 rejects what cannot be a phone number", () => {
  for (const input of ["", "   ", "hello", "12", "+1+2345678", "501234567"]) {
    assert.equal(toE164(input), null, input);
  }
});

test("toE164 keeps foreign numbers in E.164", () => {
  assert.equal(toE164("+44 20 7946 0958"), "+442079460958");
});

test("isIsraeliMobile distinguishes mobiles from landlines", () => {
  assert.equal(isIsraeliMobile("+972501234567"), true);
  assert.equal(isIsraeliMobile("+97231234567"), false);
});

test("formatPhone and maskPhone", () => {
  assert.equal(formatPhone("+972501234567"), "050-123-4567");
  assert.equal(formatPhone("+442079460958"), "+442079460958");
  assert.equal(maskPhone("+972501234567"), "•••4567");
});
