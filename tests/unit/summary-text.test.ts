import { test } from "node:test";
import assert from "node:assert/strict";
import { summaryTextLines } from "../../src/lib/summaryText";
import { summaryHtml } from "../../src/lib/server/adapters/delivery";

test("Hebrew recap lines and deeper topic notes retain their hierarchy", () => {
  const text = "תקציב: אושרו 18,000 ש״ח.\r\n\r\nאינטגרציה:\nחסרה הרשאת CRM.";
  assert.deepEqual(summaryTextLines(text), [
    { label: "תקציב", body: "אושרו 18,000 ש״ח." },
    { label: "אינטגרציה", body: "" },
    { label: null, body: "חסרה הרשאת CRM." },
  ]);
  assert.match(summaryHtml(text), /<strong>תקציב:<\/strong>/);
  assert.match(summaryHtml(text), /<br><strong>אינטגרציה:<\/strong> <br>/);
});

test("legacy prose, timestamps and URLs are not mistaken for topic labels", () => {
  for (const text of ["הוחלט להמתין לאישור.", "12:30 מועד הבדיקה", "https://example.com"])
    assert.deepEqual(summaryTextLines(text), [{ label: null, body: text }]);
});

test("generated labels and bodies remain escaped text in summary email", () => {
  const html = summaryHtml('תקציב: <script>alert(1)</script>\n<img src=x>: ניסיון');
  assert.ok(!html.includes("<script>"));
  assert.ok(!html.includes("<img"));
  assert.ok(html.includes("&lt;"));
});

test("topic notes group repeated categories, preserve every bullet and retain legacy edits", async () => {
  const { summaryTopic, summaryTopicGroups, summaryTimestamp } = await import("../../src/lib/summaryText");
  const a = { text: "תמחור / פריסת תשלומים:\n• 12 תשלומים באשראי.\n• 36 תשלומים עדיין בבדיקה.", citations: ["real-1"] };
  const b = { text: "תמחור / תחזוקה:\n• להפריד תחזוקה בסיסית ומתקדמת.", citations: ["real-2"] };
  const legacy = { text: "הערה שנערכה ידנית ולא תואמת לתבנית.", citations: [] };
  assert.deepEqual(summaryTopic(a.text), { category: "תמחור", title: "פריסת תשלומים", bullets: ["12 תשלומים באשראי.", "36 תשלומים עדיין בבדיקה."] });
  const grouped = summaryTopicGroups([a, legacy, b]);
  assert.equal(grouped.groups.length, 1);
  assert.deepEqual(grouped.groups[0][1].map(x => x.block.citations), [["real-1"], ["real-2"]]);
  assert.deepEqual(grouped.legacy, [legacy]);
  assert.equal(summaryTopic("קטגוריה / נושא:\nטקסט ידני"), null);
  assert.equal(summaryTimestamp(904500), "15:04");
  assert.equal(summaryTimestamp(0), "00:00");
});
