import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { normalizeIsraeliPhone, phoneProven, phoneAccountEmail, deliverableAccountEmail } from "../../src/lib/phoneAuth";
import { mailboxProven } from "../../src/lib/server/auth";
import type { User } from "@supabase/supabase-js";

describe("SMS identity", () => {
  it("normalizes only Israeli mobile destinations", () => {
    assert.equal(normalizeIsraeliPhone("050-123 4567"), "+972501234567");
    assert.equal(normalizeIsraeliPhone("972501234567"), "+972501234567");
    assert.equal(normalizeIsraeliPhone("+972501234567"), "+972501234567");
    for (const input of ["+15551234567", "031234567", "05012345678", "0501234abc", "", "++972501234567"]) assert.equal(normalizeIsraeliPhone(input), null);
  });
  it("requires Auth's confirmation, not user-editable metadata", () => {
    const user = { phone: "972501234567", user_metadata: { phone_verified: true, email_verified: true } };
    assert.equal(phoneProven(user), false);
    assert.equal(phoneProven({ ...user, phone_confirmed_at: "bad" }), false);
    assert.equal(phoneProven({ ...user, phone_confirmed_at: "2026-10-24T00:00:00Z" }), true);
    assert.equal(phoneProven({ phone_confirmed_at: "2026-10-24T00:00:00Z" }), false);
    assert.equal(mailboxProven(user as unknown as User), false);
  });
  it("phone identities never become deliverable emails or another user's mailbox", () => {
    const key = phoneAccountEmail("12345678-1234-1234-1234-123456789012");
    assert.equal(deliverableAccountEmail(key), undefined);
    assert.equal(deliverableAccountEmail(""), undefined);
    assert.equal(deliverableAccountEmail("owner@example.com"), "owner@example.com");
    assert.throws(() => phoneAccountEmail("owner@example.com"));
  });
});
