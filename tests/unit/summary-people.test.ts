import { test } from "node:test";
import assert from "node:assert/strict";
import { summaryMentions } from "../../src/components/meetings/summaryPeople";
import type { WsParticipant } from "../../src/components/meetings/detail";

const participant = (displayName: string, userId: string | null, speakerLabel = displayName): WsParticipant => ({
  id: displayName, displayName, userId, speakerLabel, email: null, color: "blue",
});
const aiden = participant("Aiden Lee", "owner");

test("summary identifies the reader by participant user id, preserving the shared text", () => {
  const text = "Aiden Lee mentioned a meeting. Aiden Lee did not confirm a date.";
  const parts = summaryMentions(text, [aiden], "owner");
  assert.equal(parts.filter(p => p.self).length, 2);
  assert.deepEqual(parts.filter(p => p.self).map(p => p.text), ["Aiden Lee", "Aiden Lee"]);
  assert.equal(parts.map(p => p.text).join(""), text);
  assert.equal(summaryMentions(text, [aiden], "another-viewer").some(p => p.self), false);
  assert.equal(summaryMentions(text, [aiden], null).some(p => p.self), false);
});

test("shared viewers identify their own name, not the meeting owner", () => {
  const parts = summaryMentions("Aiden Lee spoke to Dana.", [aiden, participant("Dana", "other")], "other");
  assert.deepEqual(parts.filter(p => p.self).map(p => p.text), ["Dana"]);
});

test("a name without an account link or shared by two participants never identifies the reader", () => {
  for (const roster of [[participant("Aiden Lee", null)], [aiden, participant("Aiden Lee", "other")], [aiden, participant("aiden lee", null)]]) {
    assert.equal(summaryMentions("Aiden Lee spoke.", roster, "owner").some(p => p.self), false);
  }
});

test("whole names, punctuation, aliases and longest names are handled without partial-name substitutions", () => {
  const roster = [aiden, participant("Aiden Lee Smith", "other"), participant("A. Lee (Ops)", "owner", "A. Lee")];
  const text = "Aiden Lee Smith; Aiden Lee-Smith; XAiden Lee; AIDEN LEE; A. Lee (Ops); A. Lee.";
  const parts = summaryMentions(text, roster, "owner");
  assert.deepEqual(parts.filter(p => p.self).map(p => p.text), ["AIDEN LEE", "A. Lee (Ops)", "A. Lee"]);
  assert.equal(parts.map(p => p.text).join(""), text);
});

test("Hebrew names use Unicode boundaries and keep the original text", () => {
  const name = "\u05d3\u05e0\u05d4 \u05dc\u05d5\u05d9";
  const text = `${name}: hello. \u05d0${name}.`;
  const parts = summaryMentions(text, [participant(name, "reader")], "reader");
  assert.equal(parts.filter(p => p.self).length, 1);
  assert.equal(parts.map(p => p.text).join(""), text);
});
