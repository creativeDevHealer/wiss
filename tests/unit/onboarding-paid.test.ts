import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { finishAfterPayment, hasLiveTrialOrPlan, PAID_FINISH_BACKOFF_MS } from "../../src/lib/onboarding-paid";

/**
 * A paid trial must never leave the account on the paywall: production had
 * one (paid 10-29, onboarding never completed) because completion ran before
 * the server had the subscription and was refused with 402.
 */

const paymentRequired = Object.assign(new Error("Activate your trial to get started."), { status: 402 });
const noSleep = async () => {};

describe("finishing onboarding after payment", () => {
  it("reads the subscription back before completing", async () => {
    const calls: string[] = [];
    await finishAfterPayment({
      sync: async () => void calls.push("sync"),
      complete: async () => void calls.push("complete"),
      sleep: noSleep,
    });
    assert.deepEqual(calls, ["sync", "complete"]);
  });

  it("a completion refused because the subscription is not there yet is retried after another read-back", async () => {
    const calls: string[] = [];
    let refusals = 2;
    const waits: number[] = [];
    await finishAfterPayment({
      sync: async () => void calls.push("sync"),
      complete: async () => {
        calls.push("complete");
        if (refusals-- > 0) throw paymentRequired;
      },
      sleep: async (ms) => void waits.push(ms),
    });
    assert.deepEqual(calls, ["sync", "complete", "sync", "complete", "sync", "complete"]);
    assert.deepEqual(waits, PAID_FINISH_BACKOFF_MS.slice(0, 2));
  });

  it("a failed read-back is not fatal: the webhook may still have landed", async () => {
    let completed = false;
    await finishAfterPayment({
      sync: async () => {
        throw new Error("provider unavailable");
      },
      complete: async () => {
        completed = true;
      },
      sleep: noSleep,
    });
    assert.equal(completed, true);
  });

  it("any other error is reported at once, never retried", async () => {
    let attempts = 0;
    const other = Object.assign(new Error("validation"), { status: 422 });
    await assert.rejects(
      finishAfterPayment({
        sync: async () => {},
        complete: async () => {
          attempts++;
          throw other;
        },
        sleep: noSleep,
      }),
      other,
    );
    assert.equal(attempts, 1);
  });

  it("gives up after the backoff and shows the error, rather than spinning forever", async () => {
    let attempts = 0;
    await assert.rejects(
      finishAfterPayment({
        sync: async () => {},
        complete: async () => {
          attempts++;
          throw paymentRequired;
        },
        sleep: noSleep,
      }),
      paymentRequired,
    );
    assert.equal(attempts, PAID_FINISH_BACKOFF_MS.length + 1);
  });
});

describe("an account that already paid is not offered checkout again", () => {
  const now = Date.parse("2026-11-01T12:00:00Z");
  const later = new Date(now + 4 * 86_400_000).toISOString();
  const earlier = new Date(now - 1000).toISOString();

  it("a running trial or a paid period counts, as on the server", () => {
    assert.equal(hasLiveTrialOrPlan({ status: "trialing", trial_end: later }, now), true);
    assert.equal(hasLiveTrialOrPlan({ status: "active", current_period_end: later }, now), true);
  });

  it("an ended, cancelled, unpaid or missing subscription does not", () => {
    assert.equal(hasLiveTrialOrPlan({ status: "trialing", trial_end: earlier }, now), false);
    assert.equal(hasLiveTrialOrPlan({ status: "trialing", trial_end: null }, now), false);
    assert.equal(hasLiveTrialOrPlan({ status: "active", current_period_end: earlier }, now), false);
    for (const status of ["canceled", "incomplete", "past_due", "unpaid"]) {
      assert.equal(hasLiveTrialOrPlan({ status, trial_end: later, current_period_end: later }, now), false, status);
    }
    assert.equal(hasLiveTrialOrPlan(null, now), false);
  });

  it("the onboarding trial step uses both: the paid finish and the already-paid check", async () => {
    const page = await readFile("src/app/onboarding/page.tsx", "utf8");
    assert.match(page, /finishAfterPayment\(\{/);
    assert.match(page, /hasLiveTrialOrPlan\(r\.subscription\)/);
  });
});

describe("calendar dispatch skips workspaces that may not record", () => {
  it("the scan's eligibility uses the same activation rule as the recording gate", async () => {
    const scan = await readFile("src/lib/server/workers/calendar.ts", "utf8");
    const eligible = scan.slice(scan.indexOf("const ELIGIBLE"), scan.indexOf("async function dispatchEvent"));
    assert.match(eligible, /\$\{workspaceActivatedSql\("w"\)\}/);
    const gate = await readFile("src/lib/server/trial-activation.ts", "utf8");
    assert.match(gate, /select \$\{workspaceActivatedSql\("w"\)\} as allowed/);
  });
});
