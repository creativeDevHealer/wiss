import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  buildCapiBody,
  CAPI_MAX_EVENT_AGE_MS,
  CAPI_SOURCE_URL,
  classifyCapiResponse,
  cleanFbc,
  cleanFbp,
  decideCapiSend,
  type CapiCandidate,
  type CapiConsent,
} from "../../src/lib/meta-capi-rules";
import { readFile } from "node:fs/promises";
import { metaEventUrl } from "../../src/lib/marketing";

const now = Date.parse("2026-11-01T12:00:00Z");
const REG = `registration-${"ab".repeat(32)}`;
const TRIAL = "01J00000000000000000000TRL";

const event: CapiCandidate = {
  eventName: "CompleteRegistration",
  eventId: REG,
  eventTime: new Date(now - 10 * 60_000),
  livemode: true,
  testAccount: false,
};
const consent: CapiConsent = {
  granted: true,
  decidedAt: new Date(now - 60 * 60_000),
  fbp: "fb.1.1761900000000.1234567890",
  fbc: "fb.1.1761900000000.AbCdEf12345",
  userAgent: "Mozilla/5.0 Test",
};
const off = { testEventCode: null, allowPriorEvents: false };

describe("Meta CAPI: only with explicit, current consent", () => {
  it("a conversion after an explicit grant, with the browser's ids, is sent", () => {
    assert.deepEqual(decideCapiSend(event, consent, off, now), { send: true, testEventCode: null });
  });

  it("no consent record means nothing is sent (nothing is inferred)", () => {
    assert.deepEqual(decideCapiSend(event, null, off, now), { send: false, status: "skipped", reason: "no_consent" });
  });

  it("a withdrawn consent cancels, whatever was queued before", () => {
    const d = decideCapiSend(event, { ...consent, granted: false, fbp: null, fbc: null, userAgent: null }, off, now);
    assert.deepEqual(d, { send: false, status: "cancelled", reason: "consent_revoked" });
  });

  it("by default a conversion that happened before the consent is not sent", () => {
    const d = decideCapiSend(event, { ...consent, decidedAt: new Date(now - 60_000) }, off, now);
    assert.deepEqual(d, { send: false, status: "skipped", reason: "before_consent" });
  });

  it("…unless META_CAPI_ALLOW_PRIOR_EVENTS is explicitly on, and then only within Meta's seven days", () => {
    const later = { ...consent, decidedAt: new Date(now - 60_000) };
    assert.equal(decideCapiSend(event, later, { ...off, allowPriorEvents: true }, now).send, true);
    const old = { ...event, eventTime: new Date(now - CAPI_MAX_EVENT_AGE_MS - 1) };
    assert.deepEqual(decideCapiSend(old, later, { ...off, allowPriorEvents: true }, now), {
      send: false,
      status: "skipped",
      reason: "too_old",
    });
  });

  it("old and future-dated conversions are never sent", () => {
    const early = { ...consent, decidedAt: new Date(now - 30 * 86_400_000) };
    assert.equal(decideCapiSend({ ...event, eventTime: new Date(now - 8 * 86_400_000) }, early, off, now).send, false);
    assert.equal(decideCapiSend({ ...event, eventTime: new Date(now + 5 * 60_000) }, consent, off, now).send, false);
  });

  it("without the browser's own Meta ids there is nothing to match, so nothing is sent", () => {
    const d = decideCapiSend(event, { ...consent, fbp: null, fbc: null }, off, now);
    assert.deepEqual(d, { send: false, status: "skipped", reason: "no_browser_ids" });
  });

  it("test accounts reach Meta only as Test Events, and only when a test code is configured", () => {
    const test = { ...event, testAccount: true };
    assert.deepEqual(decideCapiSend(test, consent, off, now), { send: false, status: "skipped", reason: "test_account" });
    assert.deepEqual(decideCapiSend(test, consent, { ...off, testEventCode: "TEST123" }, now), {
      send: true,
      testEventCode: "TEST123",
    });
    // A customer is never turned into a test event by the code being set.
    assert.deepEqual(decideCapiSend(event, consent, { ...off, testEventCode: "TEST123" }, now), { send: true, testEventCode: null });
  });

  it("a provider test-mode trial is never sent as a real conversion", () => {
    const t = { ...event, eventName: "StartTrial" as const, eventId: TRIAL, livemode: false };
    assert.deepEqual(decideCapiSend(t, consent, off, now), { send: false, status: "skipped", reason: "provider_test_mode" });
  });

  it("an event id other than the pixel's two shapes is refused", () => {
    assert.equal(decideCapiSend({ ...event, eventId: "user@example.com" }, consent, off, now).send, false);
  });
});

describe("Meta CAPI: the request carries the pixel's id, the original time, and nothing personal", () => {
  it("StartTrial: same event id as the pixel, event_time of the conversion, the public page", () => {
    const at = new Date("2026-11-01T11:00:07Z");
    const body = buildCapiBody({ ...event, eventName: "StartTrial", eventId: TRIAL, eventTime: at }, consent, null);
    assert.equal(body.data.length, 1);
    const e = body.data[0];
    assert.equal(e.event_name, "StartTrial");
    assert.equal(e.event_id, TRIAL);
    assert.equal(e.event_time, Math.floor(at.getTime() / 1000));
    assert.equal(e.action_source, "website");
    assert.equal(e.event_source_url, "https://app.wiss.co.il/onboarding");
    assert.ok(!("test_event_code" in body));
  });

  it("only these fields leave Wiss: no email, phone, name, IP, account id or meeting data", () => {
    const body = buildCapiBody(event, consent, "TEST123");
    assert.deepEqual(Object.keys(body).sort(), ["data", "test_event_code"]);
    assert.deepEqual(Object.keys(body.data[0]).sort(), [
      "action_source",
      "event_id",
      "event_name",
      "event_source_url",
      "event_time",
      "user_data",
    ]);
    assert.deepEqual(Object.keys(body.data[0].user_data).sort(), ["client_user_agent", "fbc", "fbp"]);
    assert.equal(body.data[0].event_source_url, "https://app.wiss.co.il/register");
  });

  it("browser ids are accepted only in Meta's own shapes", () => {
    assert.equal(cleanFbp("fb.1.1761900000000.1234567890"), "fb.1.1761900000000.1234567890");
    assert.equal(cleanFbp("someone@example.com"), null);
    assert.equal(cleanFbc("fb.1.1761900000000.<script>"), null);
  });
});

describe("Meta CAPI: replies are classified, with only codes and trace ids kept", () => {
  it("accepted only when Meta says it received the event", () => {
    assert.deepEqual(classifyCapiResponse(200, { events_received: 1, fbtrace_id: "Ax1" }), {
      kind: "sent",
      eventsReceived: 1,
      fbtraceId: "Ax1",
    });
    assert.equal(classifyCapiResponse(200, { events_received: 0 }).kind, "rejected");
    assert.equal(classifyCapiResponse(200, null).kind, "rejected");
  });

  it("throttling, outages and transient errors are retried; other errors are final", () => {
    assert.equal(classifyCapiResponse(429, {}).kind, "retry");
    assert.equal(classifyCapiResponse(503, {}).kind, "retry");
    assert.equal(classifyCapiResponse(400, { error: { code: 2, is_transient: true } }).kind, "retry");
    const bad = classifyCapiResponse(400, { error: { code: 100, error_subcode: 2804003, message: "contains secret?", fbtrace_id: "T" } });
    assert.deepEqual(bad, { kind: "rejected", reason: "http_400_code_100_2804003", fbtraceId: "T" });
  });
});

describe("Meta CAPI: consent is recorded only from the settings buttons", () => {
  it("no other client code calls the consent endpoint", async () => {
    const { readdir, readFile } = await import("node:fs/promises");
    const { join } = await import("node:path");
    const callers: string[] = [];
    const walk = async (dir: string): Promise<void> => {
      for (const d of await readdir(dir, { withFileTypes: true })) {
        const p = join(dir, d.name);
        if (d.isDirectory()) {
          if (!p.includes(join("src", "app", "api"))) await walk(p);
        } else if (/\.(tsx?|mjs)$/.test(d.name) && (await readFile(p, "utf8")).includes("/privacy/marketing-consent")) {
          callers.push(p);
        }
      }
    };
    await walk("src/components");
    await walk("src/app");
    await walk("src/lib");
    assert.deepEqual(callers.filter((p) => !p.includes(join("lib", "server"))), [join("src", "components", "shell", "ConsentBanner.tsx")]);
  });
});

describe("the source URL is the page's real address, the same for browser, server and database", () => {
  const PAGE = { CompleteRegistration: "/register", StartTrial: "/onboarding" } as const;

  it("is on app.wiss.co.il, where middleware serves /register and /onboarding", () => {
    for (const url of Object.values(CAPI_SOURCE_URL)) assert.equal(new URL(url).origin, "https://app.wiss.co.il");
  });

  it("matches the dl the browser pixel reports for the same event", () => {
    for (const [name, page] of Object.entries(PAGE) as [keyof typeof PAGE, string][]) {
      const dl = new URL(metaEventUrl(name, page, now)!).searchParams.get("dl");
      assert.equal(CAPI_SOURCE_URL[name], dl, name);
    }
  });

  it("is exactly what the table's check constraint allows", async () => {
    const sql = await readFile("supabase/migrations/20261101120000_meta_capi.sql", "utf8");
    const allowed = /source_url in \(([^)]*)\)/.exec(sql)?.[1].match(/'[^']*'/g)?.map((v) => v.slice(1, -1)).sort();
    assert.deepEqual(allowed, Object.values(CAPI_SOURCE_URL).sort());
  });
});

describe("a new signup's CompleteRegistration is never sent by the server (documented limit)", () => {
  it("at signup there is no consent yet, and any consent given afterwards is later than the event", () => {
    const signup = { ...event, eventTime: new Date(now - 5 * 60_000) };
    assert.equal(decideCapiSend(signup, null, off, now).send, false);
    for (const minutesLater of [0.001, 1, 60, 24 * 60]) {
      const afterwards = { ...consent, decidedAt: new Date(signup.eventTime.getTime() + minutesLater * 60_000) };
      if (afterwards.decidedAt.getTime() > now) continue;
      assert.deepEqual(decideCapiSend(signup, afterwards, off, now), { send: false, status: "skipped", reason: "before_consent" });
    }
  });
});
