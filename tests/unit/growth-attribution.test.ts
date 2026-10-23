import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  attributionFromLanding,
  encodeAttribution,
  parseEncodedAttribution,
  hasSource,
  sourceKey,
  EMPTY_ATTRIBUTION,
} from "../../src/lib/growth/attribution";

const NOW = new Date("2026-10-23T10:00:00Z");

describe("growth attribution: building a first touch", () => {
  it("captures UTM labels, the landing path and an external referrer host", () => {
    const attr = attributionFromLanding({
      visitorId: "v-12345678",
      url: new URL("https://wiss.co.il/welcome?utm_source=Facebook&utm_medium=CPC&utm_campaign=Launch+Oct"),
      referrer: "https://l.facebook.com/l.php?u=something",
      now: NOW,
    });
    assert.equal(attr.source, "facebook"); // lowercased
    assert.equal(attr.medium, "cpc");
    assert.equal(attr.campaign, "launch oct");
    assert.equal(attr.referrerHost, "l.facebook.com");
    assert.equal(attr.landingPath, "/welcome");
    assert.equal(attr.firstTouchAt, "2026-10-23T10:00:00.000Z");
  });

  it("our own hosts never count as a referrer", () => {
    for (const ref of ["https://wiss.co.il/pricing", "https://app.wiss.co.il/login"]) {
      const attr = attributionFromLanding({
        visitorId: "v-12345678",
        url: new URL("https://app.wiss.co.il/register"),
        referrer: ref,
        now: NOW,
      });
      assert.equal(attr.referrerHost, null);
    }
  });

  it("a direct visit has no source but is still a touch", () => {
    const attr = attributionFromLanding({
      visitorId: "v-12345678",
      url: new URL("https://wiss.co.il/"),
      referrer: "",
      now: NOW,
    });
    assert.equal(hasSource(attr), false);
    assert.equal(sourceKey(attr), null); // the dashboard's "unknown" bucket
    assert.equal(attr.landingPath, "/");
  });

  it("hostile input is clamped and filtered, never thrown", () => {
    const attr = attributionFromLanding({
      visitorId: "not a valid id!!",
      url: new URL(
        `https://wiss.co.il/?utm_source=${encodeURIComponent('<script>alert("x")</script>')}&utm_campaign=${"a".repeat(500)}`,
      ),
      referrer: "not-a-url",
      now: NOW,
    });
    assert.equal(attr.visitorId, null);
    assert.ok(!attr.source || !attr.source.includes("<"));
    assert.ok((attr.campaign ?? "").length <= 100);
    assert.equal(attr.referrerHost, null);
  });
});

describe("growth attribution: the wire round-trip", () => {
  it("encode then parse preserves every field", () => {
    const attr = attributionFromLanding({
      visitorId: "v-abc12345",
      url: new URL("https://wiss.co.il/welcome?utm_source=google&utm_medium=cpc&utm_term=סיכום+פגישות"),
      referrer: "https://www.google.com/",
      now: NOW,
    });
    const back = parseEncodedAttribution(encodeAttribution(attr));
    assert.deepEqual(back, attr);
  });

  it("a missing, empty or corrupt value degrades to the empty attribution", () => {
    assert.deepEqual(parseEncodedAttribution(null), EMPTY_ATTRIBUTION);
    assert.deepEqual(parseEncodedAttribution(""), EMPTY_ATTRIBUTION);
    assert.deepEqual(parseEncodedAttribution("not-json"), EMPTY_ATTRIBUTION);
    assert.deepEqual(parseEncodedAttribution(encodeURIComponent('"just a string"')), EMPTY_ATTRIBUTION);
    assert.deepEqual(parseEncodedAttribution("%E0%A4%A"), EMPTY_ATTRIBUTION); // bad URI encoding
  });

  it("a forged value cannot smuggle long or malformed labels", () => {
    const forged = encodeURIComponent(
      JSON.stringify({ v: "x".repeat(200), s: "a".repeat(500), r: "not a host", p: "no-slash", a: "yesterday" }),
    );
    const attr = parseEncodedAttribution(forged);
    assert.equal(attr.visitorId, null);
    assert.ok((attr.source ?? "").length <= 100);
    assert.equal(attr.referrerHost, null);
    assert.equal(attr.landingPath, null);
    assert.equal(attr.firstTouchAt, null);
  });
});

describe("growth attribution: the dashboard's grouping key", () => {
  it("prefers utm_source, falls back to the referrer host, else unknown", () => {
    assert.equal(sourceKey({ source: "facebook", referrerHost: "l.facebook.com" }), "facebook");
    assert.equal(sourceKey({ source: null, referrerHost: "www.google.com" }), "www.google.com");
    assert.equal(sourceKey({ source: null, referrerHost: null }), null);
  });
});
