import { test } from "node:test";
import assert from "node:assert/strict";
import { isolateRuns, renderSummaryEmail } from "../../src/lib/server/adapters/delivery";
import { resolveChannels } from "../../src/components/delivery/events";

test("an apostrophe stays a whole entity, not one split by a <bdi>", () => {
  const html = isolateRuns("Your workspace's plan has changed.");
  assert.ok(html.includes("&#39;"), html);
  assert.ok(!html.includes("&#<bdi>"), html);
  assert.equal(html, "<bdi>Your workspace</bdi>&#39;<bdi>s plan has changed</bdi>.");
});

test("summary-ready notification does not enqueue a second email", () => {
  assert.deepEqual(resolveChannels(null, "session.ready"), { email: false, inApp: true });
  assert.deepEqual(resolveChannels({ email: { summary_ready: true } }, "session.ready"), { email: false, inApp: true });
});

test("summary email includes Wiss branding and meeting details", () => {
  const rendered = renderSummaryEmail({
    title: "UI and AI Model Updates with Deployment Discussion",
    dateLabel: "16/10/2026",
    timeLabel: "10:30",
    durationLabel: "16m",
    participants: ["Aiden Lee", "Adir Cohen"],
    overview: "Aiden demonstrated UI updates and the live transcription feature.",
    keyPoints: ["Live transcription is functioning better."],
    decisions: [],
    openQuestions: [],
    actionItems: [],
    deepLink: "https://app.wiss.ai/meetings/01K7",
    rtl: false,
    unsubscribeUrl: "https://app.wiss.ai/deliveries/unsubscribe?t=abc",
  });

  assert.equal(rendered.subject, "UI and AI Model Updates with Deployment Discussion");
  assert.match(rendered.html, /brand\/email-logo-white\.png/);
  assert.match(rendered.html, /alt="Wiss\.ai"/);
  assert.match(rendered.html, /Meeting with/);
  assert.match(rendered.html, /Aiden Lee/);
  assert.match(rendered.html, /Adir Cohen/);
  assert.match(rendered.text, /When: 16\/10\/2026 10:30/);
});

test("every escaped character survives intact", () => {
  const html = isolateRuns(`A & B < C > "D"`);
  assert.equal(html, "<bdi>A</bdi> &amp; <bdi>B</bdi> &lt; <bdi>C</bdi> &gt; &quot;<bdi>D</bdi>&quot;");
});

test("Latin and numeric runs inside Hebrew are isolated; markup in the text is escaped", () => {
  assert.equal(isolateRuns("החבילה Pro עודכנה ב־14/10"), "החבילה <bdi>Pro</bdi> עודכנה ב־<bdi>14/10</bdi>");
  assert.equal(isolateRuns("<b>x</b>"), "&lt;<bdi>b</bdi>&gt;<bdi>x</bdi>&lt;/<bdi>b</bdi>&gt;");
});
