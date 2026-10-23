import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { failureLabel, safeErrorFields } from "../../src/lib/payment-failure";

describe("payment failure: only allowlisted values ever surface", () => {
  it("a well-shaped token is still refused — shape is not an allowlist", () => {
    // The review's exact counter-example: matches [a-zA-Z0-9_.-] perfectly.
    const forged = { code: "cs_live_LEAKME_secret_123", type: "cs_live_x", name: "cs_live_y" };
    assert.deepEqual(safeErrorFields(forged), { name: null, type: null, code: null });
    assert.equal(failureLabel("loadActions", forged), "loadActions");
  });

  it("known Stripe values pass, with code preferred over type over name", () => {
    assert.equal(failureLabel("loadActions", { type: "invalid_request_error", code: "resource_missing" }), "loadActions (resource_missing)");
    assert.equal(failureLabel("loadActions", { type: "api_connection_error" }), "loadActions (api_connection_error)");
    assert.equal(failureLabel("element_loaderror", new TypeError("x")), "element_loaderror (TypeError)");
  });

  it("messages and arbitrary fields never reach the label", () => {
    const err = { message: "secret cs_live_abc_secret_def and email a@b.com", decline_code: "do_not_show" };
    assert.equal(failureLabel("init_timeout_20s", err), "init_timeout_20s");
    assert.deepEqual(safeErrorFields(err), { name: null, type: null, code: null });
  });

  it("null, undefined and non-objects degrade to the stage alone", () => {
    assert.equal(failureLabel("loadActions"), "loadActions");
    assert.equal(failureLabel("loadActions", null), "loadActions");
    assert.equal(failureLabel("loadActions", "raw string with cs_live_zzz"), "loadActions");
    assert.equal(failureLabel("loadActions", 42), "loadActions");
  });
});
