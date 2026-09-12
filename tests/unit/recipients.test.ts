import { test } from "node:test";
import assert from "node:assert/strict";
import * as notify from "../../src/lib/server/notify";

/**
 * The pure half of recipient resolution: the §13.2 delivery key. A retried
 * send collapses onto the same key; a genuinely new send (a regenerated
 * summary) does not; the recipient is compared case-insensitively.
 */
const deliveryKey = (notify as unknown as {
  deliveryKey?: (sessionId: string, channel: string, recipient: string, version: number) => string;
}).deliveryKey;

test("the delivery key is deterministic and content-derived (§13.2)", { skip: typeof deliveryKey !== "function" }, () => {
  const a = deliveryKey!("01J8Z3K4M5N6P7Q8R9S0T1V2W3", "email", "Dana@Example.com", 1);
  assert.equal(a, deliveryKey!("01J8Z3K4M5N6P7Q8R9S0T1V2W3", "email", "dana@example.com", 1));
  assert.match(a, /^[0-9a-f]{64}$/);
  assert.notEqual(a, deliveryKey!("01J8Z3K4M5N6P7Q8R9S0T1V2W3", "email", "dana@example.com", 2));
  assert.notEqual(a, deliveryKey!("01J8Z3K4M5N6P7Q8R9S0T1V2W3", "whatsapp", "dana@example.com", 1));
  assert.notEqual(a, deliveryKey!("01J8Z3K4M5N6P7Q8R9S0T1V2W4", "email", "dana@example.com", 1));
});
