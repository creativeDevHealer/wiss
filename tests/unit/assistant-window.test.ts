import assert from "node:assert/strict";
import { test } from "node:test";
import { assistantWindowFeatures, assistantWindowPath } from "../../src/lib/assistant-window";

test("assistant URL preserves popup mode and encodes the session ID", () => {
  assert.equal(assistantWindowPath("session/a"), "/live/session%2Fa/float?window=1");
});

test("assistant requests a compact popup positioned within the available screen", () => {
  assert.equal(assistantWindowFeatures({ availWidth: 1920, availHeight: 1080 }),
    "popup=yes,width=560,height=460,left=1336,top=72,resizable=yes,scrollbars=yes");
  assert.equal(assistantWindowFeatures({ availWidth: 320, availHeight: 400 }),
    "popup=yes,width=320,height=400,left=0,top=0,resizable=yes,scrollbars=yes");
});

test("assistant positioning supports monitors above and to the left of the primary display", () => {
  assert.equal(assistantWindowFeatures({ availWidth: 1920, availHeight: 1080, availLeft: -1920, availTop: -1080 }),
    "popup=yes,width=560,height=460,left=-584,top=-1008,resizable=yes,scrollbars=yes");
});
