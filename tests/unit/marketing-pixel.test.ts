import { describe, it, before, beforeEach } from "node:test";
import assert from "node:assert/strict";

/**
 * The Meta image pixel, in a stubbed browser: consent from settings is still
 * required, a trial is sent with its server id as Meta's event id, the
 * server is told only after the pixel loaded, and no personal data rides.
 */

const images: { src: string; onload?: () => void; onerror?: () => void }[] = [];
const store = new Map<string, string>();
let cookie = "";

const g = globalThis as Record<string, unknown>;
g.location = { hostname: "app.wiss.co.il", search: "?fbclid=AbCdEf12345", protocol: "https:" };
g.document = {
  get cookie() {
    return cookie;
  },
  set cookie(v: string) {
    const [pair] = v.split(";");
    const [name] = pair.split("=");
    cookie = [...cookie.split("; ").filter((c) => c && !c.startsWith(`${name}=`)), pair].join("; ");
  },
};
g.localStorage = {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, v),
  removeItem: (k: string) => void store.delete(k),
};
g.Image = class {
  src = "";
  referrerPolicy = "";
  onload?: () => void;
  onerror?: () => void;
  constructor() {
    images.push(this);
  }
};
g.window = { addEventListener() {}, removeEventListener() {}, dispatchEvent() {} };

let trackMarketing: typeof import("../../src/lib/marketing").trackMarketing;

const consent = (allow: boolean) => {
  cookie = `wiss_marketing=v1.${allow ? 1 : 0}.${Math.floor(Date.now() / 1000)}`;
};

describe("Meta pixel: consent-gated, once, with the server's event id", () => {
  // Imported after the browser globals above exist.
  before(async () => {
    ({ trackMarketing } = await import("../../src/lib/marketing"));
  });
  beforeEach(() => {
    images.length = 0;
    store.clear();
  });

  it("without the settings consent nothing is sent", () => {
    consent(false);
    assert.equal(trackMarketing("StartTrial", "/onboarding", "01J0000000000000000000000A", { eventId: "01J0000000000000000000000A" }), false);
    assert.equal(images.length, 0);
  });

  it("with consent, StartTrial carries eid and reports back only after the pixel loaded", () => {
    consent(true);
    let acked = 0;
    const id = "01J0000000000000000000000B";
    assert.equal(trackMarketing("StartTrial", "/onboarding", id, { eventId: id, onSent: () => acked++ }), true);
    assert.equal(images.length, 1);
    const url = new URL(images[0].src);
    assert.equal(url.searchParams.get("ev"), "StartTrial");
    assert.equal(url.searchParams.get("eid"), id);
    assert.equal(acked, 0, "not acknowledged before the request completed");
    images[0].onload!();
    assert.equal(acked, 1);
    // Same browser again: deduplicated locally too.
    assert.equal(trackMarketing("StartTrial", "/onboarding", id, { eventId: id }), false);
  });

  it("a failed pixel request is not acknowledged, so it is retried rather than lost", () => {
    consent(true);
    let acked = 0;
    const id = "01J0000000000000000000000C";
    trackMarketing("StartTrial", "/onboarding", id, { eventId: id, onSent: () => acked++ });
    images[0].onerror!();
    assert.equal(acked, 0);
    assert.equal(trackMarketing("StartTrial", "/onboarding", id, { eventId: id }), true, "may try again later");
  });

  it("CompleteRegistration carries the signed registration marker as its event id", () => {
    consent(true);
    const id = `registration-${"a1".repeat(32)}`;
    assert.equal(trackMarketing("CompleteRegistration", "/register", id, { eventId: id }), true);
    const url = new URL(images[0].src);
    assert.equal(url.searchParams.get("ev"), "CompleteRegistration");
    assert.equal(url.searchParams.get("eid"), id);
    assert.equal(trackMarketing("CompleteRegistration", "/register", id, { eventId: id }), false, "once per browser");
  });

  it("no personal data or private path rides: only the public page, ids and Meta's own cookies", () => {
    consent(true);
    trackMarketing("StartTrial", "/meetings/01SECRET", "k1", { eventId: "01J0000000000000000000000D" });
    assert.equal(images.length, 0, "a private path is never reported");
    trackMarketing("StartTrial", "/onboarding", "k2", { eventId: "not-an-id@example.com" });
    const url = new URL(images[0].src);
    assert.equal(url.searchParams.get("eid"), null, "a malformed id is dropped, never forwarded");
    const allowed = new Set(["id", "ev", "dl", "noscript", "ts", "fbp", "fbc", "eid"]);
    for (const k of url.searchParams.keys()) assert.ok(allowed.has(k), `unexpected parameter ${k}`);
    assert.equal(url.searchParams.get("dl"), "https://app.wiss.co.il/onboarding");
  });
});
