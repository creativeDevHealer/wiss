import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { isFunnelHost, isReportableTrial, isTestRow, parseEmailList, TRIAL_REPORT_WINDOW_MS, type TrialCandidate } from "../../src/lib/funnel-rules";
import { DraftStore, draftToServer, EMPTY_GUEST_ANSWERS, parseDraft, type DraftStorage } from "../../src/lib/onboarding-draft";
import { attributionFromLanding, encodeAttribution } from "../../src/lib/growth/attribution";

describe("funnel: only the production site is counted", () => {
  it("production hosts count; previews, localhost and look-alikes do not", () => {
    for (const h of ["app.wiss.co.il", "wiss.co.il", "www.wiss.co.il", "APP.WISS.CO.IL", "app.wiss.co.il:443"]) {
      assert.equal(isFunnelHost(h), true, h);
    }
    for (const h of [
      "wiss-abc123-deploys-projects-bbc03710.vercel.app",
      "localhost:5208",
      "127.0.0.1:3000",
      "app.wiss.co.il.evil.com",
      "",
      null,
    ]) {
      assert.equal(isFunnelHost(h), false, String(h));
    }
  });

  it("a forwarded-host list is judged by its first (client-facing) host", () => {
    assert.equal(isFunnelHost("app.wiss.co.il, internal.vercel"), true);
    assert.equal(isFunnelHost("preview.vercel.app, app.wiss.co.il"), false);
  });
});

describe("funnel: tests are separated, customers never hidden", () => {
  const tests = parseEmailList(" Adir@dply.co , qa@example.com,not-an-email ");

  it("parses the operator lists into whole lowercase addresses", () => {
    assert.deepEqual(tests, ["adir@dply.co", "qa@example.com"]);
  });

  it("a provider test-mode trial is a test whoever owns it", () => {
    assert.equal(isTestRow({ livemode: false, email: "customer@gmail.com" }, tests), true);
  });

  it("a listed account is a test, case-insensitively", () => {
    assert.equal(isTestRow({ livemode: true, email: "ADIR@dply.co" }, tests), true);
  });

  it("a customer at the same domain as a listed address is still a customer (no wildcards)", () => {
    assert.equal(isTestRow({ livemode: true, email: "office@dply.co" }, tests), false);
  });

  it("anonymous milestones (no account) are never guessed to be tests", () => {
    assert.equal(isTestRow({ livemode: true, email: null }, tests), false);
  });
});

function memoryStorage(): DraftStorage {
  const m = new Map<string, string>();
  return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => void m.set(k, v), removeItem: (k) => void m.delete(k) };
}

describe("funnel: the onboarding run's id and labels ride the existing draft", () => {
  const attr = encodeAttribution(
    attributionFromLanding({
      visitorId: "v-12345678",
      url: new URL("https://app.wiss.co.il/onboarding?utm_source=facebook&utm_campaign=launch"),
      referrer: "https://l.facebook.com/",
    }),
  );

  it("answer writes (which carry no id) never drop the run id or its first-touch labels", () => {
    const store = new DraftStore(memoryStorage());
    store.write({ step: 0, answers: EMPTY_GUEST_ANSWERS, savedAt: Date.now(), flowId: "run-0001-abcd", attr });
    // The flow persists {step, answers, savedAt} only:
    store.write({ step: 3, answers: { ...EMPTY_GUEST_ANSWERS, display_name: "Dana" }, savedAt: Date.now() });
    const d = store.read()!;
    assert.equal(d.step, 3);
    assert.equal(d.flowId, "run-0001-abcd");
    assert.equal(d.attr, attr);
  });

  it("the first touch is kept: a later visit's labels do not overwrite it", () => {
    const store = new DraftStore(memoryStorage());
    store.write({ step: 0, answers: EMPTY_GUEST_ANSWERS, savedAt: Date.now(), flowId: "run-0002-abcd", attr });
    const read = store.read()!;
    assert.equal(read.attr, attr, "the page only writes a new id/labels when the draft has none");
  });

  it("a forged id or label payload is refused or clamped on read", () => {
    const raw = JSON.stringify({
      v: 1,
      step: 1,
      savedAt: Date.now(),
      answers: {},
      flowId: "<script>",
      attr: encodeURIComponent(JSON.stringify({ s: "x".repeat(400), r: "not a host" })),
    });
    const d = parseDraft(raw)!;
    assert.equal(d.flowId, undefined);
    const labels = JSON.parse(decodeURIComponent(d.attr!));
    assert.ok(labels.s.length <= 100);
    assert.equal(labels.r, undefined);
  });

  it("adoption carries the labels for the new account's signup row", () => {
    const s = draftToServer({ step: 7, answers: EMPTY_GUEST_ANSWERS, savedAt: Date.now(), flowId: "run-0003-abcd", attr });
    assert.equal(s.attr, attr);
    assert.ok(!("flowId" in s.answers), "the run id is not an onboarding answer");
  });
});

describe("funnel: StartTrial is reported only for a fresh, running, webhook-recorded trial", () => {
  const now = Date.parse("2026-11-01T12:00:00Z");
  const fresh: TrialCandidate = {
    occurredAt: new Date(now - 5 * 60_000),
    livemode: true,
    reported: false,
    backfilled: false,
    subscriptionStatus: "trialing",
    trialEnd: new Date(now + 7 * 86_400_000),
  };

  it("a trial the webhook just recorded is reported", () => {
    assert.equal(isReportableTrial(fresh, now), true);
  });

  it("a backfilled historical trial is never reported as a new one, even while still running", () => {
    assert.equal(isReportableTrial({ ...fresh, backfilled: true }, now), false);
  });

  it("a trial older than the window is not dated today", () => {
    assert.equal(isReportableTrial({ ...fresh, occurredAt: new Date(now - TRIAL_REPORT_WINDOW_MS - 1) }, now), false);
    assert.equal(isReportableTrial({ ...fresh, occurredAt: new Date(now - 3 * 86_400_000) }, now), false);
  });

  it("an ended, cancelled or converted trial is not reported", () => {
    assert.equal(isReportableTrial({ ...fresh, trialEnd: new Date(now - 1) }, now), false);
    for (const status of ["canceled", "active", "past_due", "incomplete", null]) {
      assert.equal(isReportableTrial({ ...fresh, subscriptionStatus: status }, now), false, String(status));
    }
    assert.equal(isReportableTrial({ ...fresh, trialEnd: null }, now), false);
  });

  it("test mode, already reported, or a future timestamp is not reported", () => {
    assert.equal(isReportableTrial({ ...fresh, livemode: false }, now), false);
    assert.equal(isReportableTrial({ ...fresh, reported: true }, now), false);
    assert.equal(isReportableTrial({ ...fresh, occurredAt: new Date(now + 5 * 60_000) }, now), false);
  });
});
