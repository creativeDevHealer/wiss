import { test } from "node:test";
import assert from "node:assert/strict";
import { compactWhatsappSummary, richWhatsappSummary, compactWhatsappPoints, legacyWhatsappHighlights } from "../../src/lib/server/whatsapp-summary-message";

const base = {to: "+972501234567", recipientName: "אדיר", title: "תכנון", participants: ["דנה", "דניאל"], keyPoints: ["החלטה אחת"], overview: "סיכום הפגישה", actionCount: 3, sessionId: "01M5DWAAYEX14Y2HSEKEN22A9K", idempotencyKey: "delivery-test"};
test("rich summary preserves names, content, action count and private meeting destination", () => {
  const m = richWhatsappSummary(base);
  assert.deepEqual(m.variables, ["אדיר", "תכנון", "דנה, דניאל", "החלטה אחת", "יתר הפרטים בסיכום המלא.", "יתר הפרטים בסיכום המלא.", "סיכום הפגישה", "3"]);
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


test("a detailed topic block becomes one readable point, not a concatenated paragraph", () => {
  const source = [
    "נתוני מכירות / כפילויות:\n• יש לאחד רשומות לפי מספר טלפון.\n• יש לבדוק גם את המקור הנוסף.",
    "יומן / פרטיות:\n• סוכם להציג זמינות בלבד.\n• אין לחשוף את תוכן האירועים.",
    "החלטות:\n• ממשיכים לעבוד במערכת החדשה. גיבוי זמני יישאר במערכת הקודמת.",
  ];
  assert.deepEqual(compactWhatsappPoints(source), [
    "כפילויות: יש לאחד רשומות לפי מספר טלפון.",
    "פרטיות: סוכם להציג זמינות בלבד.",
    "החלטות: ממשיכים לעבוד במערכת החדשה.",
  ]);
  const legacy = legacyWhatsappHighlights(source.map(p => p + "\n• עוד מידע.".repeat(100)));
  assert.ok(legacy.length <= 320);
  assert.ok(!legacy.includes("עוד מידע"));
  assert.ok(!legacy.includes("\n"));
});

test("long blocks, duplicate points and missing overview cannot recreate a wall of text", () => {
  const point = "נושא:\n• " + "טקסט ".repeat(200);
  assert.equal(compactWhatsappPoints([point, point]).length, 1);
  const message = richWhatsappSummary({...base, keyPoints:[point,point,point], overview:""});
  assert.ok(message.variables.slice(3,6).every(p=>p.length<=100));
  assert.equal(message.variables[6], "הסיכום המלא זמין בעמוד הפגישה.");
  assert.ok(message.variables.join("").length + 300 < 1024);
});

test("compact preview has no repeated overview, participants or filler and stays under 420 chars", () => {
  for (let count = 0; count <= 3; count++) {
    const m = compactWhatsappSummary({...base, title: "כותרת ".repeat(30), keyPoints: Array.from({length: count}, (_, i) => `${i} נושא:\n• ` + "מידע ".repeat(70))});
    assert.equal(m.variables.length, count + 2);
    assert.equal(m.variables.at(-1), "3");
    assert.equal(m.urlButtonSuffix, base.sessionId);
    assert.ok(m.variables.every(v => !/[\r\n\t]/.test(v)));
    assert.ok(m.variables.join("").length + 110 < 420);
    assert.ok(!m.variables.join("").includes("יתר הפרטים"));
  }
});
