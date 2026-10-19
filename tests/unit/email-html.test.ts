import { test } from "node:test";
import assert from "node:assert/strict";
import { isolateRuns, renderNoticeEmail, renderSummaryEmail } from "../../src/lib/server/adapters/delivery";
import { env } from "../../src/lib/server/env";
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
  assert.equal((rendered.html.match(/<img /g) ?? []).length, 1);
  assert.ok(rendered.html.includes('src="https://app.wiss.ai/brand/email-logo-white.png"'));
  assert.match(rendered.html, /Meeting with/);
  assert.match(rendered.html, /Aiden Lee/);
  assert.match(rendered.html, /Adir Cohen/);
  assert.match(rendered.text, /When: 16\/10\/2026 10:30/);
});

test("notice emails share one branded header in both directions, including without a CTA", () => {
  for (const rtl of [false, true]) {
    for (const withCta of [false, true]) {
      const rendered = renderNoticeEmail({
        title: "Reminder: Meeting starts soon",
        lines: ["Dev Weekly Meeting | 17:00", "Aiden & Adir"],
        cta: withCta ? { label: "View details", url: "https://app.wiss.ai/meetings/example" } : null,
        rtl,
        footer: { text: "Email notifications are enabled.", linkLabel: "Manage notifications", linkUrl: "https://app.wiss.ai/settings?tab=notifications" },
      });
      const logo = new URL("/brand/email-logo-white.png", env.appUrl).href;
      assert.ok(rendered.html.includes(`src="${logo}"`));
      assert.equal((rendered.html.match(/<img /g) ?? []).length, 1);
      assert.ok(rendered.html.includes(`dir="${rtl ? "rtl" : "ltr"}"`));
      assert.ok(rendered.html.includes(`margin:${rtl ? "0 0 0 auto" : "0 auto 0 0"};`));
      assert.match(rendered.html, /font-family:'Talent FS'/);
      assert.match(rendered.html, /background:#2563eb/);
      assert.match(rendered.html, /Aiden<\/bdi> &amp; <bdi>Adir/);
      assert.match(rendered.html, /Manage notifications/);
      assert.equal(rendered.html.includes('href="https://app.wiss.ai/meetings/example"'), withCta);
      assert.match(rendered.text, /Dev Weekly Meeting \| 17:00/);
      assert.equal(rendered.subject, "Reminder: Meeting starts soon");
    }
  }
});

test("every escaped character survives intact", () => {
  const html = isolateRuns(`A & B < C > "D"`);
  assert.equal(html, "<bdi>A</bdi> &amp; <bdi>B</bdi> &lt; <bdi>C</bdi> &gt; &quot;<bdi>D</bdi>&quot;");
});

test("Latin and numeric runs inside Hebrew are isolated; markup in the text is escaped", () => {
  assert.equal(isolateRuns("החבילה Pro עודכנה ב־14/10"), "החבילה <bdi>Pro</bdi> עודכנה ב־<bdi>14/10</bdi>");
  assert.equal(isolateRuns("<b>x</b>"), "&lt;<bdi>b</bdi>&gt;<bdi>x</bdi>&lt;/<bdi>b</bdi>&gt;");
});
