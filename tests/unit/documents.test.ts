import { test } from "node:test";
import assert from "node:assert/strict";
import { detectFormat, extractText } from "../../src/lib/server/documents";

test("detectFormat reads the extension when the type is generic", () => {
  assert.equal(detectFormat("text/csv", "people.csv"), "csv");
  assert.equal(detectFormat("text/plain", "notes.txt"), "text");
  assert.equal(detectFormat("application/octet-stream", "brief.docx"), "docx");
  assert.equal(detectFormat("application/json", "faq.json"), "json");
  assert.equal(detectFormat("application/octet-stream", "setup.exe"), null);
});

test("CSV becomes readable text, every cell kept, quoting honoured", async () => {
  const csv = '﻿שם,תפקיד,הערה\nדנה,מנהלת,"אחראית על מחיר, והנחות"\nיוסי,מכירות,\n';
  const out = await extractText(Buffer.from(csv, "utf8"), "text/csv", "people.csv");
  assert.equal(out.format, "csv");
  assert.equal(out.approximate, false);
  for (const cell of ["דנה", "מנהלת", "אחראית על מחיר, והנחות", "יוסי", "מכירות"]) {
    assert.ok(out.text.includes(cell), cell);
  }
  assert.ok(!out.text.includes("﻿"), "the BOM is stripped");
});

test("plain text and JSON pass through, minus a BOM", async () => {
  const text = await extractText(Buffer.from("﻿מחירון 2026", "utf8"), "text/plain", "prices.txt");
  assert.equal(text.text, "מחירון 2026");
  assert.equal(text.format, "text");
  const json = await extractText(Buffer.from('{"q":"שאלה"}', "utf8"), "application/json", "faq.json");
  assert.equal(json.format, "json");
  assert.equal(json.text, '{"q":"שאלה"}');
});
