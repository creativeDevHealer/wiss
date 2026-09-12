#!/usr/bin/env node
/**
 * LLM output evaluation. §23.5
 *
 * Scores the summaries and action items the pipeline actually stored, for the
 * sessions of a golden corpus (§23.2). Read-only.
 *
 * Automatic metrics — computed for every session:
 *   schema conformance    every stored block has the §10 shape          gate 100%
 *   citation validity     every cited id is an utterance of the session gate 100%
 *   language fidelity     output language equals the meeting's          gate 100%
 *
 * Labelled metrics — need a labels file of hand-marked commitments:
 *   action-item recall     labelled commitments that were extracted     gate  85%
 *   action-item precision  extracted items that are real commitments    gate  90%
 *   owner accuracy         correct ÷ (correct + wrong), nulls excluded  gate  95%
 *   wrong-owner rate       confidently wrong attributions               gate ≤ 2%
 *
 * Citation faithfulness (does the cited span support the claim, gate 95%) is
 * human-rated by design and is not scored here; --sample prints claims beside
 * their cited utterances for a rater.
 *
 *   node scripts/eval-summaries.mjs --sessions <id,id,…> [--labels labels.json] [--sample 5] [--json]
 *   node scripts/eval-summaries.mjs --recent 20 …
 *
 * labels.json:
 *   { "<session-id>": [ { "text": "לשלוח הצעת מחיר", "owner": "<participant-id>" | null } ] }
 *
 * Exits non-zero when any computed metric misses its gate, so it can block a
 * merge, as §23.2 requires.
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
for (const name of [".env", ".env.local"]) {
  try {
    for (const line of (await readFile(path.join(root, name), "utf8")).split("\n")) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/i);
      if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
    }
  } catch {}
}

const args = process.argv.slice(2);
const opt = (name) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const asJson = args.includes("--json");
const sample = Number(opt("sample") ?? 0);

const url = process.env.DATABASE_URL_WORKER || process.env.DATABASE_URL;
const pool = new pg.Pool({
  connectionString: url,
  ssl: url?.includes("supabase.") ? { rejectUnauthorized: false } : undefined,
  max: 2,
});
const q = (sql, params = []) => pool.query(sql, params).then((r) => r.rows);

const GATES = {
  schema_conformance: { min: 1 },
  citation_validity: { min: 1 },
  language_fidelity: { min: 1 },
  action_recall: { min: 0.85 },
  action_precision: { min: 0.9 },
  owner_accuracy: { min: 0.95 },
  wrong_owner_rate: { max: 0.02 },
};

// ---------------------------------------------------------------------------

function isCitedBlock(b, { needCitation }) {
  return (
    b &&
    typeof b === "object" &&
    typeof b.text === "string" &&
    b.text.trim().length > 0 &&
    Array.isArray(b.citations) &&
    b.citations.every((c) => typeof c === "string") &&
    (!needCitation || b.citations.length > 0)
  );
}

function detectLanguage(text) {
  const hebrew = (text.match(/[֐-׿]/g) ?? []).length;
  const latin = (text.match(/[A-Za-z]/g) ?? []).length;
  if (hebrew + latin === 0) return null;
  return hebrew >= latin ? "he" : "en";
}

/** Word-overlap similarity for matching extracted items to labelled ones. */
function similarity(a, b) {
  const toks = (s) => new Set(s.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 1));
  const x = toks(a);
  const y = toks(b);
  if (!x.size || !y.size) return 0;
  let shared = 0;
  for (const w of x) if (y.has(w)) shared++;
  return shared / Math.max(x.size, y.size);
}

// ---------------------------------------------------------------------------

let sessionIds = (opt("sessions") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
if (!sessionIds.length) {
  const recent = Number(opt("recent") ?? 0);
  if (!recent) {
    console.error("usage: --sessions <id,id,…> or --recent <n>   (see the header of this file)");
    process.exit(2);
  }
  sessionIds = (
    await q("select id from app.sessions where status = 'ready' and deleted_at is null order by id desc limit $1", [recent])
  ).map((r) => r.id);
}
const labels = opt("labels") ? JSON.parse(await readFile(opt("labels"), "utf8")) : null;

const totals = { blocks: 0, conformant: 0, citations: 0, validCitations: 0, langChecked: 0, langRight: 0 };
const act = { labelled: 0, found: 0, extracted: 0, real: 0, ownerRight: 0, ownerWrong: 0 };
const perSession = [];
const raterSample = [];

for (const id of sessionIds) {
  const [session] = await q("select id, title, language from app.sessions where id = $1", [id]);
  if (!session) {
    console.error(`  no such session: ${id}`);
    continue;
  }
  // The newest *generated* version: what the pipeline produced, which is what
  // these gates measure — not a user's edit of it.
  const [summary] = await q(
    `select overview, overview_citations, key_points, decisions, open_questions, sections,
           model, prompt_version
       from app.summaries where session_id = $1 order by version desc limit 1`,
    [id],
  );
  const utterances = await q("select id, text from app.utterances where session_id = $1", [id]);
  const known = new Map(utterances.map((u) => [u.id, u.text]));
  const items = await q(
    `select text, owner_participant_id, source_utterance_id from app.action_items
      where session_id = $1 and deleted_at is null`,
    [id],
  );

  const row = { session: id, title: session.title, blocks: 0, bad_blocks: 0, bad_citations: 0, language_ok: null };
  if (summary) {
    // Template sections (FR-SUM-005) are held to the same standard as the
    // four standard parts: every item cited, every citation real.
    const sectionBlocks = Object.values(summary.sections ?? {}).flat();
    const blocks = [
      ...(summary.key_points ?? []),
      ...(summary.decisions ?? []),
      ...(summary.open_questions ?? []),
      ...sectionBlocks,
    ];
    for (const b of blocks) {
      totals.blocks++;
      row.blocks++;
      if (isCitedBlock(b, { needCitation: true })) totals.conformant++;
      else row.bad_blocks++;
      for (const c of b?.citations ?? []) {
        totals.citations++;
        if (known.has(c)) totals.validCitations++;
        else row.bad_citations++;
      }
      if (sample && raterSample.length < sample * sessionIds.length && b?.citations?.length) {
        raterSample.push({ session: id, claim: b.text, cited: b.citations.map((c) => known.get(c) ?? `(missing ${c})`) });
      }
    }
    // The overview must be present, and — for rows written since overview
    // citations were stored (0025; prompt versions carry "/<length>") — cited.
    totals.blocks++;
    const overviewCites = Array.isArray(summary.overview_citations) ? summary.overview_citations : [];
    const citesRequired = /\/(brief|standard|detailed)/.test(summary.prompt_version ?? "");
    if (typeof summary.overview === "string" && summary.overview.trim() && (!citesRequired || overviewCites.length)) {
      totals.conformant++;
    } else row.bad_blocks++;
    for (const c of overviewCites) {
      totals.citations++;
      if (known.has(c)) totals.validCitations++;
      else row.bad_citations++;
    }

    const text = [summary.overview ?? "", ...blocks.map((b) => b?.text ?? "")].join(" ");
    const lang = detectLanguage(text);
    if (lang) {
      totals.langChecked++;
      row.language_ok = lang === session.language;
      if (row.language_ok) totals.langRight++;
    }
  } else {
    row.bad_blocks = "no summary";
  }

  // Action items against labels, when given for this session.
  const wanted = labels?.[id];
  if (Array.isArray(wanted)) {
    act.labelled += wanted.length;
    act.extracted += items.length;
    const used = new Set();
    for (const label of wanted) {
      let best = -1;
      let bestScore = 0.34; // below this, "the same commitment" is a stretch
      items.forEach((it, i) => {
        if (used.has(i)) return;
        const s = similarity(label.text, it.text);
        if (s > bestScore) {
          best = i;
          bestScore = s;
        }
      });
      if (best >= 0) {
        used.add(best);
        act.found++;
        const owner = items[best].owner_participant_id;
        // Nulls are excluded from owner accuracy on purpose [FR-SUM-011]: no
        // owner is better than a wrong one.
        if (owner !== null && label.owner !== undefined) {
          if (owner === label.owner) act.ownerRight++;
          else act.ownerWrong++;
        }
      }
    }
    act.real += used.size;
  }
  perSession.push(row);
}

const ratio = (n, d) => (d ? n / d : null);
const metrics = {
  schema_conformance: ratio(totals.conformant, totals.blocks),
  citation_validity: ratio(totals.validCitations, totals.citations),
  language_fidelity: ratio(totals.langRight, totals.langChecked),
  action_recall: labels ? ratio(act.found, act.labelled) : null,
  action_precision: labels ? ratio(act.real, act.extracted) : null,
  owner_accuracy: labels ? ratio(act.ownerRight, act.ownerRight + act.ownerWrong) : null,
  wrong_owner_rate: labels ? ratio(act.ownerWrong, act.extracted) : null,
};

const misses = Object.entries(metrics).filter(([k, v]) => {
  if (v === null) return false;
  const g = GATES[k];
  return (g.min !== undefined && v < g.min) || (g.max !== undefined && v > g.max);
});

await pool.end();

if (asJson) {
  console.log(JSON.stringify({ sessions: perSession.length, metrics, misses: misses.map(([k]) => k), perSession, raterSample }, null, 2));
} else {
  const pct = (v) => (v === null ? "  —  " : `${(v * 100).toFixed(1)}%`);
  console.log(`\n${perSession.length} sessions\n`);
  for (const [k, v] of Object.entries(metrics)) {
    const g = GATES[k];
    const gate = g.min !== undefined ? `≥ ${g.min * 100}%` : `≤ ${g.max * 100}%`;
    const flag = misses.some(([m]) => m === k) ? "  MISS" : "";
    console.log(`  ${k.padEnd(20)} ${pct(v).padStart(7)}   gate ${gate}${flag}`);
  }
  const problems = perSession.filter((r) => r.bad_blocks || r.bad_citations || r.language_ok === false);
  if (problems.length) {
    console.log("\nsessions with problems:");
    console.table(problems);
  }
  if (raterSample.length) {
    console.log("\nfor a human rater — does each cited span support its claim?\n");
    for (const s of raterSample) console.log(`  [${s.session}] ${s.claim}\n      ← ${s.cited.join(" | ")}\n`);
  }
}
process.exit(misses.length ? 1 : 0);
