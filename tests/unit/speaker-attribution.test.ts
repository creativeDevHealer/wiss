/**
 * FR-ASR-012: recognised segments take the provider's speaker names — by the
 * words they share (the hosted provider's times lag), by overlap where the
 * clock is exact, by neighbourhood for a short gap between one person's turns,
 * leaving ambiguous and distant speech unidentified.
 */
// Configuration before the modules read it — must stay the first import.
import "./env/schedule-ask";
import { test } from "node:test";
import assert from "node:assert/strict";
import { assignSpeakersByOverlap, assignSpeakersByText, assignSingleParticipant, excludeSilentSegments, mergeProviderTranscript, mergeTimedProviderTranscript } from "../../src/lib/server/adapters/asr";

const seg = (start_ms: number, end_ms: number, text: string) => ({ start_ms, end_ms, text, speaker_label: null, confidence: null });
const named = (start_ms: number, end_ms: number, speaker: string) => ({ start_ms, end_ms, speaker });

test("a sole observed attendee names undiarized speech, excluding the notetaker", () => {
  const original = [seg(60_000, 63_000, "I have a meeting"), seg(91_000, 97_000, "I will do it")];
  const result = assignSingleParticipant(original, [{ name: "Aiden Lee" }, { name: "Wiss Notetaker (recording)" }], "Wiss Notetaker (recording)");
  assert.equal(result.mapped, 2);
  assert.deepEqual(result.segments.map(s => s.speaker_label), ["Aiden Lee", "Aiden Lee"]);
  assert.equal(original[0].speaker_label, null);
});

test("a sole attendee replaces one anonymous voice but never several voices or a conflicting name", () => {
  const roster = [{ name: "Aiden Lee" }];
  const speech = { ...seg(0, 1000, "hello"), speaker_label: "S1" };
  assert.equal(assignSingleParticipant([speech], roster, "Bot").segments[0].speaker_label, "Aiden Lee");
  assert.equal(assignSingleParticipant([speech, { ...speech, speaker_label: "S2" }], roster, "Bot").mapped, 0);
  assert.equal(assignSingleParticipant([speech, { ...speech, speaker_label: "Adir Cohen" }], roster, "Bot").mapped, 0);
});

test("missing, ambiguous and anonymous rosters cannot identify a speaker", () => {
  for (const roster of [[], [{ name: null }], [{ name: " " }], [{ name: "S1" }], [{ name: "Unknown" }],
    [{ name: "Aiden Lee" }, { name: null }], [{ name: "Aiden Lee" }, { name: "Adir Cohen" }]]) {
    assert.equal(assignSingleParticipant([seg(0, 1000, "hello")], roster, "Bot").mapped, 0);
  }
});

test("measured silence excludes hallucinations even with high confidence, not words spoken over audio", () => {
  const text = "Microsoft Word 97-2003 Document MSWordDoc Word.Document.8";
  const segments = [seg(0, 3620, text), seg(30_000, 35_180, text), seg(60_000, 63_000, text),
    { ...seg(150_000, 153_000, text), confidence: 0.82 }];
  const result = excludeSilentSegments(segments, [{ start_ms: 0, end_ms: 36_761 }, { start_ms: 140_359, end_ms: 195_669 }]);
  assert.deepEqual(result, [segments[2]]);
});

test("silence filtering preserves speech overlaps, boundary timestamps and zero-duration segments", () => {
  const segments = [seg(900, 2000, "overlap"), seg(1100, 1900, "boundary"), seg(1500, 4900, "end boundary"),
    seg(2000, 2000, "unknown duration"), seg(1500, 3000, "silence")];
  assert.deepEqual(excludeSilentSegments(segments, [{ start_ms: 1000, end_ms: 5000 }]), segments.slice(0, 4));
  assert.deepEqual(excludeSilentSegments(segments, []), segments);
  assert.deepEqual(excludeSilentSegments([seg(0, 500, "short pause")], [{ start_ms: 0, end_ms: 900 }]), [seg(0, 500, "short pause")]);
});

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

test("a gap between two different people stays unidentified", () => {
  const { segments, mapped } = assignSpeakersByOverlap(
    [seg(10_000, 11_000, "check, see my screen.")],
    [named(2_000, 9_000, "Adir Cohen"), named(11_500, 20_000, "Aiden Lee")],
  );
  assert.equal(mapped, 0);
  assert.equal(segments[0].speaker_label, null);
});

test("long silences and equidistant speakers do not invent attribution", () => {
  const { segments } = assignSpeakersByOverlap(
    [seg(10_000, 11_000, "hmm")],
    [named(0, 4_000, "Adir Cohen"), named(30_000, 40_000, "Aiden Lee")],
  );
  assert.equal(segments[0].speaker_label, null);
  const { segments: tie } = assignSpeakersByOverlap(
    [seg(10_000, 11_000, "hmm")],
    [named(0, 8_000, "Adir Cohen"), named(13_000, 20_000, "Aiden Lee")],
  );
  assert.equal(tie[0].speaker_label, null);
});

test("with no named speech at all there is nothing to name from", () => {
  const { segments, mapped } = assignSpeakersByOverlap([seg(0, 1000, "hello")], []);
  assert.equal(mapped, 0);
  assert.equal(segments[0].speaker_label, null);
});

test("a neighbour on one side alone cannot identify the speaker", () => {
  const { segments } = assignSpeakersByOverlap([seg(9_500, 10_500, "okay")], [named(2_000, 9_000, "Aiden Lee")]);
  assert.equal(segments[0].speaker_label, null);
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

test("a segment with matches from two people needs a clear majority", () => {
  const { segments } = assignSpeakersByText(
    [seg(0, 6000, "you will check okay anyway I will send the link")],
    [line(0, "Adir Cohen", "you will check"), line(3000, "Aiden Lee", "okay anyway I will send the link")],
  );
  // 3 words against 6: Aiden holds 6 of 9 — a majority, and the longer part.
  assert.equal(segments[0].speaker_label, "Aiden Lee");
  const { segments: even } = assignSpeakersByText(
    [seg(0, 6000, "you will check now okay anyway I will send"), seg(6500, 9000, "and the credentials for my account")],
    [line(0, "Adir Cohen", "you will check now"), line(3000, "Aiden Lee", "okay anyway I will send"), line(6000, "Aiden Lee", "and the credentials for my account")],
  );
  assert.deepEqual(even.map((s) => s.speaker_label), [null, "Aiden Lee"]);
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

// ---------------------------------------------------------------------------
// The live transcript as the record, on the recording's clock.
// ---------------------------------------------------------------------------
const pl = (speaker: string | null, text: string) => ({ speaker, text });

test("live lines take the time of the recogniser segment they were spoken in, and keep their own words and names", () => {
  const merged = mergeProviderTranscript(
    [
      seg(10_000, 14_000, "so the plan is the following one"),
      seg(20_000, 25_000, "we ship the update on monday morning"),
      seg(30_000, 33_000, "okay that works for me"),
    ],
    [
      pl("Adir Cohen", "so the plan is the following one"),
      pl("Adir Cohen", "we ship the update on Monday morning"),
      pl("Aiden Lee", "okay, that works for me"),
    ],
  );
  assert.ok(merged);
  assert.equal(merged.matched, 3);
  assert.deepEqual(
    merged.segments.map((s) => [s.start_ms, s.speaker_label, s.text]),
    [
      [10_000, "Adir Cohen", "so the plan is the following one"],
      [20_000, "Adir Cohen", "we ship the update on Monday morning"],
      [30_000, "Aiden Lee", "okay, that works for me"],
    ],
  );
});

test("two live lines spoken in one recogniser segment share its span by length, in order", () => {
  const merged = mergeProviderTranscript(
    [seg(0, 10_000, "we ship on monday and then we review on friday afternoon"), seg(12_000, 14_000, "fine by me then"), seg(15_000, 17_000, "good so that is settled")],
    [pl("Adir Cohen", "we ship on Monday"), pl("Adir Cohen", "and then we review on Friday afternoon"), pl("Aiden Lee", "fine by me then"), pl("Adir Cohen", "good so that is settled")],
  );
  assert.ok(merged);
  const [a, b] = merged.segments;
  assert.equal(a.start_ms, 0);
  assert.ok(a.end_ms > 0 && a.end_ms < 10_000, "the first line ends inside the segment");
  assert.equal(b.start_ms, a.end_ms);
  assert.equal(b.end_ms, 10_000);
});

test("a stretch the live transcript dropped keeps recogniser text without guessing a speaker", () => {
  const merged = mergeProviderTranscript(
    [
      seg(0, 3000, "let me share my screen now"),
      seg(20_000, 30_000, "by the way it is working in hebrew also"),
      seg(31_000, 40_000, "and it joins automatically yes"),
      seg(60_000, 63_000, "okay I will check tomorrow"),
      seg(64_000, 66_000, "and the credentials as well"),
    ],
    [
      pl("Adir Cohen", "let me share my screen now"),
      pl("Aiden Lee", "okay I will check tomorrow"),
      pl("Aiden Lee", "and the credentials as well"),
      pl("Aiden Lee", "and send you the link"),
    ],
  );
  assert.ok(merged);
  assert.equal(merged.filled, 2);
  const texts = merged.segments.map((s) => s.text);
  assert.ok(texts.includes("by the way it is working in hebrew also"));
  assert.ok(texts.includes("and it joins automatically yes"));
  assert.equal(merged.segments.find((s) => s.text.startsWith("by the way"))!.speaker_label, null);
  // The unmatched live line after the last match still has a place and a name.
  const tail = merged.segments.at(-1)!;
  assert.equal(tail.text, "and send you the link");
  assert.equal(tail.speaker_label, "Aiden Lee");
});

test("a live line that matches keeps its own wording, even where the recogniser heard it differently", () => {
  const merged = mergeProviderTranscript(
    [seg(0, 3000, "let me share my screen now"), seg(20_000, 30_000, "by the way it is working in hebrew also"), seg(60_000, 63_000, "okay I will check tomorrow")],
    [pl("Adir Cohen", "let me share my screen now"), pl("Adir Cohen", "by the way it is working in ebook also"), pl("Aiden Lee", "okay I will check tomorrow")],
  );
  assert.ok(merged);
  const texts = merged.segments.map((s) => s.text);
  assert.ok(texts.includes("by the way it is working in ebook also"));
  assert.ok(!texts.includes("by the way it is working in hebrew also"));
});

test("in a stretch the recogniser fills, a live line that could not be matched is not also kept", () => {
  const merged = mergeProviderTranscript(
    [seg(0, 3000, "let me share my screen now"), seg(20_000, 30_000, "by the way it is working in hebrew also"), seg(60_000, 63_000, "okay I will check tomorrow"), seg(64_000, 66_000, "and the credentials as well")],
    [
      pl("Adir Cohen", "let me share my screen now"),
      pl("Adir Cohen", "yes the hebrew support is there too I believe"),
      pl("Aiden Lee", "okay I will check tomorrow"),
      pl("Aiden Lee", "and the credentials as well"),
    ],
  );
  assert.ok(merged);
  assert.equal(merged.filled, 1);
  const texts = merged.segments.map((s) => s.text);
  assert.ok(texts.includes("by the way it is working in hebrew also"));
  assert.ok(!texts.includes("yes the hebrew support is there too I believe"));
});

test("with too little aligned there is no merge, and the caller keeps the recogniser's transcript", () => {
  assert.equal(mergeProviderTranscript([seg(0, 3000, "hello there everyone")], [pl("A", "something else entirely"), pl("B", "and again"), pl("A", "nothing alike")]), null);
  assert.equal(mergeProviderTranscript([seg(0, 3000, "hello there everyone")], [pl("A", "hello there everyone")]), null);
});

/**
 * A call as Attendee transcribes it (30 September 2026): one line per turn,
 * timed from the speaker's own audio. Ron talks for minutes at a time; Aiden
 * answers "Okay" and "Yes". Matched by words, Ron's long lines matched no single
 * sentence of ours, and his speech went to Aiden, the nearest name.
 */
const ronSentences = [
  "So I will start with something easy and walk you through the sign in",
  "When I sign in with Google it should recognise me right away",
  "The integration badges should turn green once each one is connected",
  "WhatsApp still shows connect even though the number was saved",
  "On the dashboard I want icons instead of arrows beside each meeting",
  "And the headlines should be shown in full without being cut",
];
const recogniser = [
  seg(0, 1_200, "Okay."),
  ...ronSentences.slice(0, 3).map((text, i) => seg(2_000 + i * 9_000, 10_000 + i * 9_000, text)),
  seg(30_000, 31_500, "Yes, got it."),
  ...ronSentences.slice(3).map((text, i) => seg(33_000 + i * 9_000, 41_000 + i * 9_000, text)),
];
const attendee = [
  { start_ms: 0, end_ms: 1_200, speaker: "Aiden Lee", text: "Okay." },
  { start_ms: 2_000, end_ms: 28_000, speaker: "Ron Ashri", text: ronSentences.slice(0, 3).join(". ") },
  { start_ms: 30_000, end_ms: 31_500, speaker: "Aiden Lee", text: "Yes, got it." },
  { start_ms: 33_000, end_ms: 59_000, speaker: "Ron Ashri", text: ronSentences.slice(3).join(". ") },
];
const ronShare = (segments: { start_ms: number; end_ms: number; speaker_label: string | null }[]) => {
  const ms = (who: string) => segments.filter((s) => s.speaker_label === who).reduce((n, s) => n + s.end_ms - s.start_ms, 0);
  return ms("Ron Ashri") / (ms("Ron Ashri") + ms("Aiden Lee"));
};

test("exactly timed provider lines name our segments by time: a long turn keeps its speaker", () => {
  const byTime = assignSpeakersByOverlap(recogniser, attendee);
  assert.deepEqual(byTime.segments.map((s) => s.speaker_label), [
    "Aiden Lee", "Ron Ashri", "Ron Ashri", "Ron Ashri", "Aiden Lee", "Ron Ashri", "Ron Ashri", "Ron Ashri",
  ]);
  assert.ok(ronShare(byTime.segments) > 0.9);
  // The words path is what went wrong on such lines: Ron is not the one it names.
  assert.ok(ronShare(assignSpeakersByText(recogniser, attendee).segments) < 0.5);
});

test("the live transcript as the record, exactly timed: its lines stand, and only uncovered speech is filled", () => {
  const extra = seg(70_000, 74_000, "One more thing about the pricing page");
  const merged = mergeTimedProviderTranscript(assignSpeakersByOverlap([...recogniser, extra], attendee).segments, attendee)!;
  assert.deepEqual(merged.segments.map((s) => [s.start_ms, s.speaker_label]), [
    [0, "Aiden Lee"], [2_000, "Ron Ashri"], [30_000, "Aiden Lee"], [33_000, "Ron Ashri"], [70_000, null],
  ]);
  assert.equal(merged.segments[1].text, attendee[1].text);
  assert.deepEqual([merged.matched, merged.filled], [4, 1]);
  assert.equal(mergeTimedProviderTranscript(recogniser, attendee.slice(0, 2)), null, "too little to be the record");
});

test("overlapping speakers require a majority and meaningful coverage", () => {
  for (const voices of [
    [named(0, 2000, "Alice"), named(2000, 4000, "Bob")],
    [named(0, 500, "Alice")],
  ]) {
    const result = assignSpeakersByOverlap([seg(0, 4000, "Speech with uncertain attribution")], voices);
    assert.equal(result.segments[0].speaker_label, null);
  }
});

test("nearby named speech cannot overwrite a distinct diarized voice", () => {
  const result = assignSpeakersByOverlap([{ ...seg(3000, 4000, "A different voice"), speaker_label: "S2" }], [named(0, 2500, "Alice"), named(4500, 6000, "Alice")]);
  assert.equal(result.segments[0].speaker_label, "S2");
});
