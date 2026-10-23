import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  findExistingSession,
  forcedCollectAction,
  incrementalMoveRemoves,
  mayCancelSharedSession,
  sessionConcludedFreesEvent,
} from "../../src/lib/server/calendar-rules";

// The decision layer of the workspace-wide dispatch dedupe and the bot
// lifecycle. The SQL around these rules only fetches their inputs; the
// two-member scenarios from the review are each pinned here.

describe("calendar rules: one meeting, one bot per workspace", () => {
  const parseKey = (url: string | null) => (url?.includes("zoom.us/j/123") ? "zoom:123" : null);

  it("member B's due event matches member A's already-live session for the same meeting", () => {
    const aSession = { id: "S_A", join_url: "https://zoom.us/j/123", listed_key: "zoom:123" };
    // Same meeting listed on B's calendar with a slightly different URL string:
    const match = findExistingSession([aSession], "https://zoom.us/j/123?pwd=x", "zoom:123", parseKey);
    assert.equal(match?.id, "S_A"); // linked — no second bot, hold or charge
  });

  it("a different meeting in the same window is NOT taken over", () => {
    const aSession = { id: "S_A", join_url: "https://zoom.us/j/123", listed_key: "zoom:123" };
    assert.equal(findExistingSession([aSession], "https://meet.google.com/abc-defg-hij", "meet:abc-defg-hij", parseKey), undefined);
  });

  it("a null meeting key never matches by accident", () => {
    const s = { id: "S", join_url: null, listed_key: null };
    assert.equal(findExistingSession([s], null, null, parseKey), undefined);
  });
});

describe("calendar rules: one member's cancel never recalls a shared bot", () => {
  it("B declines/deletes/moves while A still rides — the session stays", () => {
    assert.equal(mayCancelSharedSession(1), false);
    assert.equal(mayCancelSharedSession(3), false);
  });
  it("the last rider leaving allows the cancel", () => {
    assert.equal(mayCancelSharedSession(0), true);
  });
});

describe("calendar rules: a moved event frees only a CONCLUDED session", () => {
  it("ready and every post-capture stage free the event (next occurrence gets its bot)", () => {
    for (const s of ["ready", "failed", "cancelled", "deleted", "captured", "transcribing", "summarising", null]) {
      assert.equal(sessionConcludedFreesEvent(s), true, String(s));
    }
  });
  it("an active capture (and everything before it) stays bound", () => {
    for (const s of ["scheduled", "dispatching", "joining", "waiting_room", "capturing"]) {
      assert.equal(sessionConcludedFreesEvent(s), false, s);
    }
  });
});

describe("calendar rules: an incremental move beyond the horizon removes the stale row", () => {
  const horizon = Date.parse("2026-11-23T00:00:00Z");
  it("moved past the horizon → removed (the bot no longer goes to the old slot)", () => {
    assert.equal(incrementalMoveRemoves(Date.parse("2026-12-05T10:00:00Z"), horizon, false), true);
  });
  it("still inside the window, a full listing, an edit to a past event, or garbage — untouched", () => {
    assert.equal(incrementalMoveRemoves(Date.parse("2026-11-01T10:00:00Z"), horizon, false), false);
    assert.equal(incrementalMoveRemoves(Date.parse("2026-12-05T10:00:00Z"), horizon, true), false);
    assert.equal(incrementalMoveRemoves(Date.parse("2026-01-05T10:00:00Z"), horizon, false), false);
    assert.equal(incrementalMoveRemoves(Number.NaN, horizon, false), false);
  });
});

describe("calendar rules: forced collection after the bot left", () => {
  const grace = 1200; // env default
  const windowMs = (grace + 600) * 1000;
  it("inside the recording grace — wait for the provider", () => {
    assert.equal(forcedCollectAction(windowMs - 1, grace), "wait");
  });
  it("past the grace — force-collect (early leave no longer waits for the plan cap)", () => {
    assert.equal(forcedCollectAction(windowMs + 1, grace), "force");
  });
  it("provider 404 after leave: past twice the window the session exits to failed, never capturing forever", () => {
    assert.equal(forcedCollectAction(2 * windowMs + 1, grace), "fail_if_force_throws");
  });
});
