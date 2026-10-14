import { test } from "node:test";
import assert from "node:assert/strict";
import { buildCustomRoute } from "next/dist/lib/build-custom-route";
import nextConfig from "../../next.config";
import { chromeFor } from "../../src/components/shell/chromeRoutes";
import { ProblemError } from "../../src/lib/server/problem";
import { asViewLevel, requireView, viewAllows } from "../../src/lib/server/sharing";
import { renderShareInvite } from "../../src/lib/server/workers/shareInvite";

/**
 * Meeting sharing (FR-MTG-005): the embed's framing headers, the view-level
 * rule the server applies where RLS cannot, and the invitation email.
 */

/** The headers Next would send for a path, applying every matching rule in order, as Next does. */
async function headersFor(path: string): Promise<Map<string, string>> {
  const rules = (await nextConfig.headers!()) as { source: string; headers: { key: string; value: string }[] }[];
  const out = new Map<string, string>();
  for (const rule of rules) {
    const { regex } = buildCustomRoute("header", rule) as unknown as { regex: string };
    if (!new RegExp(regex).test(path)) continue;
    for (const h of rule.headers) out.set(h.key.toLowerCase(), h.value);
  }
  return out;
}

test("the embed route may be framed by any site; nothing else may be framed at all", async () => {
  const embed = await headersFor("/embed/0123456789abcdef0123");
  assert.match(embed.get("content-security-policy") ?? "", /frame-ancestors \*/);
  assert.doesNotMatch(embed.get("content-security-policy") ?? "", /frame-ancestors 'none'/);
  assert.equal(embed.has("x-frame-options"), false);
  // The rest of the policy still applies to it.
  assert.match(embed.get("content-security-policy") ?? "", /object-src 'none'/);
  assert.equal(embed.get("x-content-type-options"), "nosniff");

  for (const path of ["/", "/meetings/01M4X1D5RZDAYEF6FCGC30ZP03", "/s/0123456789abcdef0123", "/embed", "/embedded", "/settings", "/api/v1/public/shares/x"]) {
    const h = await headersFor(path);
    assert.equal(h.get("x-frame-options"), "DENY", path);
    assert.match(h.get("content-security-policy") ?? "", /frame-ancestors 'none'/, path);
  }
});

test("an embedded meeting is drawn without the application's chrome", () => {
  assert.equal(chromeFor("/embed/abc", false), "print");
  assert.equal(chromeFor("/embed/abc", true), "print");
  assert.equal(chromeFor("/s/abc", false), "bare");
});

test("view levels nest: summary ⊂ transcript ⊂ full", () => {
  assert.equal(viewAllows("summary", "transcript"), false);
  assert.equal(viewAllows("transcript", "transcript"), true);
  assert.equal(viewAllows("transcript", "full"), false);
  assert.equal(viewAllows("full", "summary"), true);
  // Anything the database might hold that is not a level reads as the narrowest.
  assert.equal(asViewLevel("everything"), "summary");
  assert.equal(asViewLevel(null), "summary");
});

test("requireView refuses with view_restricted, and 404s a meeting the reader cannot open", () => {
  assert.equal(requireView("full", "full"), "full");
  assert.throws(
    () => requireView("summary", "transcript"),
    (err: unknown) => err instanceof ProblemError && err.status === 403 && err.meta.code === "view_restricted",
  );
  assert.throws(() => requireView(null, "summary"), (err: unknown) => err instanceof ProblemError && err.status === 404);
});

test("the invitation names who shared what, what can be seen, and where the button goes", () => {
  const he = renderShareInvite({
    locale: "he", sharer: "נועה לוי", title: "סקירת תמחור", view: "transcript",
    url: "https://app.wiss.test/register?next=%2Fmeetings%2FX", hasAccount: false,
  });
  assert.match(he.subject, /נועה לוי/);
  assert.match(he.html, /dir="rtl"/);
  assert.match(he.text, /סקירת תמחור/);
  assert.match(he.text, /התמלול/);
  assert.match(he.text, /register\?next=%2Fmeetings%2FX/);

  const en = renderShareInvite({
    locale: "en", sharer: "Noa <script>", title: "Pricing & terms", view: "full",
    url: "https://app.wiss.test/meetings/X", hasAccount: true, settingsUrl: "https://app.wiss.test/settings?tab=notifications",
  });
  assert.equal(en.subject, "Noa <script> shared a meeting with you");
  assert.doesNotMatch(en.html, /<script>/, "names are escaped in the HTML");
  assert.match(en.text, /recording/);
  assert.match(en.html, /settings\?tab=notifications/);
});
