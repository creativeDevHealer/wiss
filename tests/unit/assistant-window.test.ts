import assert from "node:assert/strict";
import { test } from "node:test";
import { assistantWindowFeatures, assistantWindowPath, openAssistantWindow } from "../../src/lib/assistant-window";

test("assistant URL preserves popup mode and encodes the session ID", () => {
  assert.equal(assistantWindowPath("session/a"), "/live/session%2Fa/float?window=1");
});

function withWindow(value: unknown, check: () => void) {
  const original = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", { configurable: true, value });
  try {
    check();
  } finally {
    if (original) Object.defineProperty(globalThis, "window", original);
    else Reflect.deleteProperty(globalThis, "window");
  }
}

test("a blocked or throwing popup request returns null for the launcher fallback", () => {
  const screen = { availWidth: 1920, availHeight: 1080 };
  withWindow({ screen, open: () => null }, () => assert.equal(openAssistantWindow("test"), null));
  withWindow({ screen, open: () => { throw new DOMException("Denied", "SecurityError"); } },
    () => assert.equal(openAssistantWindow("test"), null));
});

test("a focus restriction does not discard a successfully opened assistant", () => {
  const popup = { focus: () => { throw new DOMException("Denied", "SecurityError"); } };
  withWindow({ screen: { availWidth: 1920, availHeight: 1080 }, open: () => popup },
    () => assert.equal(openAssistantWindow("test"), popup));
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
