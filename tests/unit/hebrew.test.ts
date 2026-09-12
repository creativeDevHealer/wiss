import { test } from "node:test";
import assert from "node:assert/strict";
import { canonicalGeresh, foldFinalForms, normaliseForStorage, searchKey, stripNiqqud } from "../../src/lib/server/hebrew";

test("stripNiqqud removes vowel points", () => {
  assert.equal(stripNiqqud("שָׁלוֹם"), "שלום");
  assert.equal(stripNiqqud("בְּרֵאשִׁית"), "בראשית");
});

test("foldFinalForms maps every final letter to its medial form", () => {
  assert.equal(foldFinalForms("ךםןףץ"), "כמנפצ");
  assert.equal(foldFinalForms("שלום"), "שלומ");
});

test("canonicalGeresh turns ASCII lookalikes into Hebrew geresh and gershayim", () => {
  assert.equal(canonicalGeresh("צה\"ל"), "צה״ל");
  assert.equal(canonicalGeresh("ג'ירפה"), "ג׳ירפה");
});

test("normaliseForStorage keeps final letters, drops bidi controls and space before punctuation", () => {
  const out = normaliseForStorage("שָׁלוֹם‏  עולם !");
  assert.equal(out, "שלום עולם!");
});

test("normaliseForStorage turns Arabic-Indic digits into ASCII", () => {
  assert.equal(normaliseForStorage("٣ פגישות"), "3 פגישות");
});

test("searchKey is idempotent, folds case and final forms, strips punctuation", () => {
  const key = searchKey("Zoom — פגישת צוות, API!");
  assert.equal(searchKey(key), key);
  assert.equal(key, key.toLowerCase());
  assert.doesNotMatch(key, /[,!—]/);
  assert.equal(searchKey("שלום"), searchKey("שלומ"));
});
