import { test } from "node:test";
import assert from "node:assert/strict";
import { readPublicPlanPreview } from "../../src/lib/server/public-plan-preview";

test("local public catalogue uses anonymous GET and preserves actual prices", async (t) => {
  const data = [{ code: "pro", price_unavailable: false, monthly_price_cents: 5900, annual_price_cents: 2900 }];
  t.mock.method(globalThis, "fetch", async (url: string, options: RequestInit) => {
    assert.equal(url, "https://app.wiss.co.il/api/v1/plans");
    assert.equal(options.method, "GET");
    assert.equal(options.credentials, "omit");
    assert.equal(options.redirect, "error");
    assert.equal(options.headers, undefined);
    assert.equal(options.body, undefined);
    return Response.json({ data });
  });
  const result = await readPublicPlanPreview();
  assert.equal(result.status, 200);
  assert.equal(result.headers.get("cache-control"), "no-store");
  assert.deepEqual(await result.json(), { data });
});

for (const response of [new Response("Unavailable", { status: 503 }), Response.json({ data: [] }), Response.json({ unexpected: true })]) {
  test(`catalogue failure does not invent prices: ${response.status} ${response.headers.get("content-type")}`, async (t) => {
    t.mock.method(globalThis, "fetch", async () => response.clone());
    const result = await readPublicPlanPreview();
    assert.equal(result.status, 503);
    assert.deepEqual(await result.json(), { code: "plans_unavailable" });
  });
}
