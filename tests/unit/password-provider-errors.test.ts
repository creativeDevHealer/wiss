import { test } from "node:test";
import assert from "node:assert/strict";
import { passwordFailureCode, passwordLongEnough } from "../../src/lib/password-policy";
test("long enough passwords may be compromised, not too short", () => {
 assert.equal(passwordLongEnough("example-long-value"), true);
 assert.equal(passwordFailureCode({code:"weak_password",reasons:["pwned"]}), "password_compromised");
 assert.equal(passwordFailureCode({reasons:["min_length"]}), "password_too_short");
 assert.equal(passwordFailureCode({reasons:["characters"]}), "password_weak");
 assert.equal(passwordFailureCode({}), "password_weak");
});
