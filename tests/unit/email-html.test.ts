import { test } from "node:test";
import assert from "node:assert/strict";
import { isolateRuns } from "../../src/lib/server/adapters/delivery";

test("an apostrophe stays a whole entity, not one split by a <bdi>", () => {
  const html = isolateRuns("Your workspace's plan has changed.");
  assert.ok(html.includes("&#39;"), html);
  assert.ok(!html.includes("&#<bdi>"), html);
  assert.equal(html, "<bdi>Your workspace</bdi>&#39;<bdi>s plan has changed</bdi>.");
});

test("every escaped character survives intact", () => {
  const html = isolateRuns(`A & B < C > "D"`);
  assert.equal(html, "<bdi>A</bdi> &amp; <bdi>B</bdi> &lt; <bdi>C</bdi> &gt; &quot;<bdi>D</bdi>&quot;");
});

test("Latin and numeric runs inside Hebrew are isolated; markup in the text is escaped", () => {
  assert.equal(isolateRuns("החבילה Pro עודכנה ב־14/10"), "החבילה <bdi>Pro</bdi> עודכנה ב־<bdi>14/10</bdi>");
  assert.equal(isolateRuns("<b>x</b>"), "&lt;<bdi>b</bdi>&gt;<bdi>x</bdi>&lt;/<bdi>b</bdi>&gt;");
});
