#!/usr/bin/env node
/**
 * ASR evaluation. §23.6
 *
 * Scores recogniser output against hand-corrected references. This is the
 * standing harness the design calls for — rerun whenever a vendor ships a new
 * model — not a one-off bake-off. It scores text; producing the hypotheses
 * (running the recogniser over the corpus audio) is a separate step, so the
 * same references can score any vendor.
 *
 * Corpus layout — one directory per segment, which is how results are
 * reported (never as a single aggregate, §23.6):
 *
 *   <corpus>/
 *     two-speakers-quiet/
 *       meeting-01.ref.txt      hand-corrected reference
 *       meeting-01.hyp.txt      recogniser output
 *       meeting-01.meta.json    optional: {"ref_speakers":3,"hyp_speakers":2}
 *     noisy-room/
 *       ...
 *
 * Entities — names, products, numbers — are marked in the reference with
 * double brackets: "[[דנה כהן]] אישרה [[1,200]] ש״ח". They are scored
 * separately because entity WER is the number that matters: a transcript can
 * score well overall while mangling every name and price, and users judge it
 * broken.
 *
 *   node scripts/eval-asr.mjs <corpus-dir> [--json]
 */
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

// ---------------------------------------------------------------------------
// Normalisation — applied identically to reference and hypothesis, in the
// order §23.6 gives. Unequal normalisation is the classic way to produce a WER
// that flatters one vendor and means nothing.
// ---------------------------------------------------------------------------

// Cantillation and vowel points (niqqud), U+0591–U+05C7, except maqaf (U+05BE),
// sof pasuq (U+05C3) and nun hafukha (U+05C6), which are punctuation.
const NIQQUD = /[֑-ׇֽֿׁׂׅׄ]/g;
const FINAL_FORMS = { "ך": "כ", "ם": "מ", "ן": "נ", "ף": "פ", "ץ": "צ" };
const GERESH = /[׳'‘’`´]/g; // ׳ and its ASCII / typographic stand-ins
const GERSHAYIM = /[״"“”]/g; // ״ likewise

export function normalise(text) {
  return (
    text
      .normalize("NFC")
      // 1. strip niqqud
      .replace(NIQQUD, "")
      // 2. unify final forms
      .replace(/[ךםןףץ]/g, (c) => FINAL_FORMS[c])
      // 3. unify geresh / gershayim to the Hebrew marks
      .replace(GERESH, "׳")
      .replace(GERSHAYIM, "״")
      // 4. lowercase Latin runs (Hebrew has no case, so the whole string is safe)
      .toLowerCase()
      // 5. strip punctuation — except geresh / gershayim inside a word, where
      //    they are spelling (ג׳ירפה, צה״ל), not punctuation
      .replace(/[׳״](?![\p{L}\p{N}])|(?<![\p{L}\p{N}])[׳״]/gu, " ")
      .replace(/[^\p{L}\p{N}׳״\s]/gu, " ")
      // 6. collapse whitespace
      .replace(/\s+/g, " ")
      .trim()
  );
}

const words = (text) => (text ? text.split(" ") : []);

/** Levenshtein distance over any two sequences. */
export function editDistance(a, b) {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length];
}

/** Entities marked [[…]] in the reference, and the reference with the marks removed. */
function splitEntities(raw) {
  const entities = [...raw.matchAll(/\[\[(.+?)\]\]/g)].map((m) => words(normalise(m[1]))).filter((e) => e.length);
  return { plain: raw.replace(/\[\[(.+?)\]\]/g, "$1"), entities };
}

/**
 * Entity errors: for each reference entity, the fewest edits that turn it into
 * some same-length window of the hypothesis. An entity the recogniser got
 * right somewhere scores zero; one it mangled everywhere scores its edits.
 */
function entityErrors(entities, hyp) {
  let errors = 0;
  let tokens = 0;
  for (const entity of entities) {
    tokens += entity.length;
    let best = entity.length;
    for (let i = 0; i + entity.length <= Math.max(hyp.length, entity.length); i++) {
      best = Math.min(best, editDistance(entity, hyp.slice(i, i + entity.length)));
      if (best === 0) break;
    }
    errors += best;
  }
  return { errors, tokens };
}

// ---------------------------------------------------------------------------

const args = process.argv.slice(2);
const corpus = args.find((a) => !a.startsWith("--"));
const asJson = args.includes("--json");
if (!corpus) {
  console.error("usage: node scripts/eval-asr.mjs <corpus-dir> [--json]");
  process.exit(2);
}

const report = [];
for (const segment of (await readdir(corpus, { withFileTypes: true })).filter((d) => d.isDirectory())) {
  const dir = path.join(corpus, segment.name);
  const files = await readdir(dir);
  const totals = { items: 0, refWords: 0, wordErrors: 0, refChars: 0, charErrors: 0, entErrors: 0, entTokens: 0, speakersRight: 0, speakersKnown: 0 };

  for (const ref of files.filter((f) => f.endsWith(".ref.txt"))) {
    const stem = ref.slice(0, -".ref.txt".length);
    const hypFile = `${stem}.hyp.txt`;
    if (!files.includes(hypFile)) {
      console.error(`  missing hypothesis: ${segment.name}/${hypFile}`);
      continue;
    }
    const { plain, entities } = splitEntities(await readFile(path.join(dir, ref), "utf8"));
    const refNorm = normalise(plain);
    const hypNorm = normalise(await readFile(path.join(dir, hypFile), "utf8"));
    const refW = words(refNorm);
    const hypW = words(hypNorm);

    totals.items++;
    totals.refWords += refW.length;
    totals.wordErrors += editDistance(refW, hypW);
    const refC = [...refNorm.replace(/ /g, "")];
    totals.refChars += refC.length;
    totals.charErrors += editDistance(refC, [...hypNorm.replace(/ /g, "")]);
    const ent = entityErrors(entities, hypW);
    totals.entErrors += ent.errors;
    totals.entTokens += ent.tokens;

    const metaFile = `${stem}.meta.json`;
    if (files.includes(metaFile)) {
      const meta = JSON.parse(await readFile(path.join(dir, metaFile), "utf8"));
      if (Number.isInteger(meta.ref_speakers) && Number.isInteger(meta.hyp_speakers)) {
        totals.speakersKnown++;
        if (meta.ref_speakers === meta.hyp_speakers) totals.speakersRight++;
      }
    }
  }

  const ratio = (n, d) => (d ? n / d : null);
  report.push({
    segment: segment.name,
    items: totals.items,
    words: totals.refWords,
    wer: ratio(totals.wordErrors, totals.refWords),
    cer: ratio(totals.charErrors, totals.refChars),
    entity_wer: ratio(totals.entErrors, totals.entTokens),
    entity_tokens: totals.entTokens,
    speaker_count_accuracy: ratio(totals.speakersRight, totals.speakersKnown),
  });
}

if (asJson) {
  console.log(JSON.stringify(report, null, 2));
} else {
  const pct = (v) => (v === null ? "   —  " : `${(v * 100).toFixed(1).padStart(5)}%`);
  console.log("\nsegment                         items   words     WER     CER  entityWER  speakers");
  for (const r of report) {
    console.log(
      `${r.segment.padEnd(30).slice(0, 30)}  ${String(r.items).padStart(5)}  ${String(r.words).padStart(6)}  ${pct(r.wer)}  ${pct(r.cer)}   ${pct(r.entity_wer)}   ${pct(r.speaker_count_accuracy)}`,
    );
  }
  console.log("\nEntity WER outranks WER when choosing between recognisers (§23.6).\n");
}
