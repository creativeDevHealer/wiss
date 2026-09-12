// Configuration before the modules read it — must stay the first import.
import "./env/flags";
import { test } from "node:test";
import assert from "node:assert/strict";
import { histogramQuantile, routeLabel } from "../../src/lib/server/metrics";
import { clearFlagCache, flagDefault, isFlagName, parseFlagOverrides } from "../../src/lib/server/flags";
import { chromeFor } from "../../src/components/shell/chromeRoutes";

test("routeLabel collapses ids, tokens and paths into bounded series", () => {
  assert.equal(routeLabel("/api/v1/sessions/01J8Z3K4M5N6P7Q8R9S0T1V2W3/chat"), "/sessions/:id/chat");
  assert.equal(routeLabel("/api/v1/public/shares/abc-DEF_123"), "/public/shares/:token");
  assert.equal(routeLabel("/api/v1/media/media-raw/ws/s/raw.webm"), "/media/:path");
  assert.equal(routeLabel("/api/v1/integrations/google_calendar/connect"), "/integrations/:kind/connect");
  assert.equal(routeLabel("/api/v1/jobs/dead"), "/jobs/dead");
});

test("histogramQuantile interpolates within the bucket, like Prometheus", () => {
  const bounds = [100, 200, 400];
  // 10 observations: 5 ≤ 100, 9 ≤ 200, 10 ≤ 400
  assert.equal(histogramQuantile([5, 9, 10], bounds, 10, 0.5), 100);
  const p95 = histogramQuantile([5, 9, 10], bounds, 10, 0.95)!;
  assert.ok(p95 > 200 && p95 <= 400, String(p95));
  assert.equal(histogramQuantile([0, 0, 0], bounds, 0, 0.95), null);
});

test("FEATURE_FLAGS overrides the registry default; unknown names are not flags", () => {
  clearFlagCache();
  assert.equal(flagDefault("retention.media_sweep"), false);
  assert.equal(isFlagName("retention.media_sweep"), true);
  assert.equal(isFlagName("unknown.flag"), false);
  const parsed = parseFlagOverrides("a=on, b=OFF, c=true, d=0, e=maybe, =x");
  assert.deepEqual([...parsed], [["a", true], ["b", false], ["c", true], ["d", false]]);
});

test("the application chrome wraps signed-in pages and nothing else (NFR-013)", () => {
  for (const p of ["/dashboard", "/meetings", "/meetings/01J8Z3K4M5N6P7Q8R9S0T1V2W3", "/settings", "/record", "/upload", "/assistant", "/tasks"]) {
    assert.equal(chromeFor(p, true), "app", p);
  }
  for (const p of ["/", "/login", "/register", "/reset", "/mfa", "/onboarding", "/docs", "/privacy", "/terms", "/accessibility", "/support", "/data-deletion", "/s/tok"]) {
    assert.equal(chromeFor(p, true), "bare", p);
  }
  assert.equal(chromeFor("/meetings/01J8Z3K4M5N6P7Q8R9S0T1V2W3/print", true), "print");
  assert.equal(chromeFor("/live/01J8Z3K4M5N6P7Q8R9S0T1V2W3", true), "bare");
  assert.equal(chromeFor("/pricing", true), "app");
  assert.equal(chromeFor("/pricing", false), "bare");
});
