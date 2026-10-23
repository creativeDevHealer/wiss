import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { accountIsNew, NEW_ACCOUNT_WINDOW_MS } from "../../src/lib/growth/cohort";

const NOW = new Date("2026-10-23T12:00:00Z");
const minutesAgo = (m: number) => new Date(NOW.getTime() - m * 60_000);

describe("growth cohort: only a newly created account records a signup", () => {
  it("a veteran signing in through the Google callback after launch records nothing", () => {
    // The reviewer's scenario: an account from before the tracking shipped
    // signs in today. It must not enter today's cohort.
    assert.equal(accountIsNew(new Date("2026-09-15T08:00:00Z"), NOW), false);
    assert.equal(accountIsNew(minutesAgo(90), NOW), false);
  });

  it("an account provisioned moments ago does", () => {
    assert.equal(accountIsNew(minutesAgo(0), NOW), true);
    assert.equal(accountIsNew(minutesAgo(5), NOW), true);
  });

  it("a slow email-confirmation hop stays inside the window; beyond it does not", () => {
    assert.equal(accountIsNew(new Date(NOW.getTime() - NEW_ACCOUNT_WINDOW_MS), NOW), true);
    assert.equal(accountIsNew(new Date(NOW.getTime() - NEW_ACCOUNT_WINDOW_MS - 1), NOW), false);
  });

  it("tolerates a minute of clock skew, not more", () => {
    assert.equal(accountIsNew(new Date(NOW.getTime() + 30_000), NOW), true);
    assert.equal(accountIsNew(new Date(NOW.getTime() + 120_000), NOW), false);
  });
});
