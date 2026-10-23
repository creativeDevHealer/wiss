import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { chunkDocument } from "../../src/lib/server/retrieval";

// The regression this guards: a CSV (rows joined by single \n) or a PDF
// (pages merged the same way) has no blank lines, so the whole file became
// ONE chunk — over the embedding model's per-input limit, or truncated to
// the first slice the prompts take. ~500 tokens ≈ ~2000 characters here.
const ROUGH_CHUNK_CHARS = 4 * 600; // generous ceiling: cap plus one sentence

describe("kb chunking: oversized blocks are split, never passed whole", () => {
  it("a CSV-shaped file (single newlines, no blank lines) becomes many bounded chunks", () => {
    const rows = Array.from({ length: 2000 }, (_, i) => `שם: לקוח ${i}; אימייל: c${i}@example.com; סכום: ${i * 7}`);
    const chunks = chunkDocument(rows.join("\n"));
    assert.ok(chunks.length > 10, `expected many chunks, got ${chunks.length}`);
    for (const c of chunks) assert.ok(c.length <= ROUGH_CHUNK_CHARS, `chunk of ${c.length} chars exceeds the cap`);
    // Nothing lost: every row's text appears in some chunk.
    const joined = chunks.join("\n");
    assert.ok(joined.includes("לקוח 0;") || joined.includes("לקוח 0 ")) ;
    assert.ok(joined.includes(`לקוח 1999`));
  });

  it("a PDF-shaped paragraph (no newlines at all) splits on sentences", () => {
    const text = Array.from({ length: 400 }, (_, i) => `משפט מספר ${i} על החברה והמוצר שלה.`).join(" ");
    const chunks = chunkDocument(text);
    assert.ok(chunks.length > 3, `expected several chunks, got ${chunks.length}`);
    for (const c of chunks) assert.ok(c.length <= ROUGH_CHUNK_CHARS);
  });

  it("one monster token with no separators still gets hard-windowed", () => {
    const chunks = chunkDocument("x".repeat(50_000));
    assert.ok(chunks.length > 5);
    for (const c of chunks) assert.ok(c.length <= ROUGH_CHUNK_CHARS);
  });

  it("a small structured document keeps its blank-line blocks as before", () => {
    const text = "כותרת\n\nפסקה ראשונה קצרה.\n\nפסקה שנייה קצרה.";
    assert.deepEqual(chunkDocument(text), [text]);
  });
});
