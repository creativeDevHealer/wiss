/**
 * FR-ASR-012: recognised segments take the provider's speaker names — by the
 * words they share (the hosted provider's times lag), by overlap where the
 * clock is exact, and, for a short gap between one person's turns, by
 * neighbourhood. A gap between two different people stays unattributed.
 */
// Configuration before the modules read it — must stay the first import.
import "./env/schedule-ask";
import { test } from "node:test";
import assert from "node:assert/strict";
import { assignSpeakersByOverlap, assignSpeakersByText } from "../../src/lib/server/adapters/asr";

const seg = (start_ms: number, end_ms: number, text: string) => ({ start_ms, end_ms, text, speaker_label: null, confidence: null });
const named = (start_ms: number, end_ms: number, speaker: string) => ({ start_ms, end_ms, speaker });

test("a segment overlapping named speech takes the name it overlaps most", () => {
  const { segments, mapped } = assignSpeakersByOverlap(
    [seg(0, 4000, "hello there")],
    [named(0, 1000, "Aiden Lee"), named(1000, 4000, "Adir Cohen")],
  );
  assert.equal(mapped, 1);
  assert.equal(segments[0].speaker_label, "Adir Cohen");
});

test("a pause between two of the same person's turns is theirs", () => {
  const { segments } = assignSpeakersByOverlap(
    [seg(10_000, 11_000, "I didn't understand.")],
    [named(2_000, 9_000, "Adir Cohen"), named(12_000, 20_000, "Adir Cohen")],
  );
  assert.equal(segments[0].speaker_label, "Adir Cohen");
});

test("a gap between two different people is nobody's", () => {
  const { segments, mapped } = assignSpeakersByOverlap(
    [seg(10_000, 11_000, "check, see my screen.")],
    [named(2_000, 9_000, "Adir Cohen"), named(12_000, 20_000, "Aiden Lee")],
  );
  assert.equal(mapped, 0);
  assert.equal(segments[0].speaker_label, null);
});

test("only a near neighbour counts: a long silence before the next turn attributes nothing", () => {
  const { segments } = assignSpeakersByOverlap(
    [seg(10_000, 11_000, "hmm")],
    [named(0, 4_000, "Adir Cohen"), named(30_000, 40_000, "Adir Cohen")],
  );
  assert.equal(segments[0].speaker_label, null);
});

test("with a neighbour on one side only, that side's speaker is taken", () => {
  const { segments } = assignSpeakersByOverlap([seg(9_500, 10_500, "okay")], [named(2_000, 9_000, "Aiden Lee")]);
  assert.equal(segments[0].speaker_label, "Aiden Lee");
});

// ---------------------------------------------------------------------------
// By words: the provider's lines carry names and words but lagging times.
// ---------------------------------------------------------------------------
const line = (start_ms: number, speaker: string, text: string) => ({ start_ms, end_ms: start_ms + 2000, speaker, text });

test("a segment takes the speaker of the provider line that says the same words, whatever the clock says", () => {
  const { segments, mapped } = assignSpeakersByText(
    [
      seg(573_000, 583_000, "I'll check."),
      seg(589_000, 595_000, "OK, anyway, I'll send the link and credential for my account."),
      seg(595_000, 598_000, "OK, because the logo is not the right one, I think."),
    ],
    [
      // Stamped 40 s late, as the hosted provider does.
      line(620_000, "Adir Cohen", "by the way the logo is not the right one"),
      line(628_000, "Aiden Lee", "I'll check"),
      line(633_000, "Aiden Lee", "okay anyway I'll send the link and credential"),
    ],
  );
  assert.equal(mapped, 3);
  assert.deepEqual(
    segments.map((s) => s.speaker_label),
    ["Aiden Lee", "Aiden Lee", "Adir Cohen"],
  );
});

test("a segment two people's lines both match, without a clear majority, stays unattributed", () => {
  const { segments } = assignSpeakersByText(
    [seg(0, 6000, "you will check okay anyway I will send the link")],
    [line(0, "Adir Cohen", "you will check"), line(3000, "Aiden Lee", "okay anyway I will send the link")],
  );
  // 3 words against 6: Aiden holds 6 of 9 — a majority, and the longer part.
  assert.equal(segments[0].speaker_label, "Aiden Lee");
  const { segments: even } = assignSpeakersByText(
    [seg(0, 6000, "you will check now okay anyway I will send")],
    [line(0, "Adir Cohen", "you will check now"), line(3000, "Aiden Lee", "okay anyway I will send")],
  );
  assert.equal(even[0].speaker_label, null);
});

test("unmatched segments between one person's matched lines take that person", () => {
  const { segments } = assignSpeakersByText(
    [seg(0, 3000, "so the plan is the following"), seg(3500, 4500, "hmm"), seg(5000, 8000, "we ship the update on monday")],
    [line(30_000, "Adir Cohen", "so the plan is the following"), line(36_000, "Adir Cohen", "we ship the update on monday")],
  );
  assert.deepEqual(segments.map((s) => s.speaker_label), ["Adir Cohen", "Adir Cohen", "Adir Cohen"]);
});

test("with no provider names at all, nothing is attributed", () => {
  const { mapped } = assignSpeakersByText([seg(0, 3000, "hello there everyone")], [{ start_ms: 0, end_ms: 3000, speaker: null, text: "hello there everyone" }]);
  assert.equal(mapped, 0);
});
