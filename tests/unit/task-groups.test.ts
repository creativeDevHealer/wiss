import { test } from "node:test";
import assert from "node:assert/strict";
import { groupTasksByOwner } from "../../src/lib/task-groups";

test("participant identity separates namesakes, keeps task order and never loses unassigned tasks", () => {
  const items = [
    { id: "1", ownerParticipantId: null, text: "unassigned" },
    { id: "2", ownerParticipantId: "p1", ownerName: "Dan" },
    { id: "3", ownerParticipantId: "p2", ownerName: "Dan" },
    { id: "4", ownerParticipantId: "p1", status: "done" },
    { id: "5", ownerParticipantId: null, status: "dismissed" },
  ];
  const before = JSON.stringify(items);
  const groups = groupTasksByOwner(items);
  assert.deepEqual(groups.map(g => g.items.map(i => i.id)), [["2", "4"], ["3"], ["1", "5"]]);
  assert.equal(JSON.stringify(items), before);
  assert.equal(groups[0].items[0], items[1]);
});

test("an empty list stays empty, and reassignment moves only that task", () => {
  assert.deepEqual(groupTasksByOwner([]), []);
  const items = [{ id: "1", ownerParticipantId: "p1" }, { id: "2", ownerParticipantId: "p1" }];
  const moved = items.map(i => i.id === "1" ? { ...i, ownerParticipantId: "p2" } : i);
  assert.deepEqual(groupTasksByOwner(moved).map(g => [g.ownerParticipantId, g.items.map(i => i.id)]), [["p2", ["1"]], ["p1", ["2"]]]);
});
