import { test } from "node:test";
import assert from "node:assert/strict";
import { stripMarkers } from "../../src/lib/server/retrieval";

test("stripMarkers removes multiple inline utterance ids inside one citation bracket", () => {
  const answer = "- Adir asked Aiden Lee to update him after making changes [01M4YDAHHZDJWEFH688QMEB0HM, 01M4YDAHHZS5NAM7BV1RNVJ91J].";
  assert.equal(stripMarkers(answer), "- Adir asked Aiden Lee to update him after making changes.");
});

test("stripMarkers keeps sentence text while removing individual transcript and document markers", () => {
  assert.equal(stripMarkers("A point [01M4YDAHHZDJWEFH688QMEB0HM] and a source [K1]."), "A point and a source.");
});
