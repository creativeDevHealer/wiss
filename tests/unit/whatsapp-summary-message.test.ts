import { test } from "node:test";
import assert from "node:assert/strict";
import { richWhatsappSummary } from "../../src/lib/server/whatsapp-summary-message";

const base = {to: "+972501234567", recipientName: "אדיר", title: "תכנון", participants: ["דנה", "דניאל"], keyPoints: ["החלטה אחת"], overview: "סיכום הפגישה", actionCount: 3, sessionId: "01M5DWAAYEX14Y2HSEKEN22A9K", idempotencyKey: "delivery-test"};
test("rich summary preserves names, content, action count and private meeting destination", () => {
  const m = richWhatsappSummary(base);
  assert.deepEqual(m.variables, ["אדיר", "תכנון", "דנה, דניאל", "החלטה אחת", "לא תועדה נקודה נוספת.", "לא תועדה נקודה נוספת.", "סיכום הפגישה", "3"]);
  assert.equal(m.urlButtonSuffix, base.sessionId);
  assert.equal(m.idempotencyKey, base.idempotencyKey);
});
test("long and multiline summary fits the approved body without inventing missing participants", () => {
  const long = "מילה ארוכה\n".repeat(300);
  const m = richWhatsappSummary({...base, recipientName:long,title:long,participants:[],keyPoints:[long,long,long],overview:long});
  assert.equal(m.variables.length, 8);
  assert.equal(m.variables[2], "שמות המשתתפים לא זוהו");
  assert.ok(m.variables.every(v=>!/[\r\n\t]/.test(v)));
  // The template's fixed text is under 300 chars; the body remains under 1024.
  assert.ok(m.variables.join("").length + 300 < 1024);
  assert.ok(m.variables[6].endsWith("…"));
});
