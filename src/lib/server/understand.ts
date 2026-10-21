import "server-only";
import { withServiceTx, withWorkspace, type Db } from "./db";
import { structuredWithRepair } from "./adapters/llm";
import { searchKey } from "./hebrew";
import { log } from "./log";
import { recordValidation } from "./metrics";
import {
  ACTION_ITEMS_SCHEMA,
  LENGTH_CAPS,
  SUMMARY_EXTRAS,
  actionItemsPrompt,
  isSummaryLength,
  isSummaryTemplate,
  languageName,
  summaryPrompt,
  summarySchema,
  templateForMeetingType,
  templateSections,
  type SummaryLength,
} from "./prompts";

/**
 * Summarisation and extraction. §10
 *
 * The validation pipeline of §10.2 is the substance of this module. Producing
 * text is the easy part; refusing to store text that is not grounded is what
 * the product is actually selling.
 */

export interface CitedBlock {
  text: string;
  citations: string[];
}

/** A standup's per-person update. */
export interface PersonBlock extends CitedBlock {
  person: string;
}

export interface SummaryValue {
  overview: CitedBlock;
  key_points: CitedBlock[];
  decisions: CitedBlock[];
  open_questions: CitedBlock[];
  /** FR-SUM-005: the template's own sections, e.g. objections and next steps. */
  sections?: Record<string, (CitedBlock | PersonBlock)[]>;
}

export interface SummaryUtterance {
  id: string;
  seq: number;
  speaker_label: string | null;
  /** The participant's display name — what the transcript shows and prompts say. FR-ASR-013 */
  speaker: string;
  start_ms: number;
  text: string;
}

/** Roughly 3.5 characters per token for mixed Hebrew and Latin text. */
function estimateTokens(text: string): number {
  return Math.ceil(text.length / 3.5);
}

/**
 * The transcript as the model sees it. Renamed speakers, not diarization
 * labels: a summary that says "S2 agreed to send the quote" is useless, and
 * owner attribution (FR-SUM-011) needs the names to match the participant list.
 */
function renderTranscript(utterances: SummaryUtterance[]): string {
  return utterances.map((u) => `[${u.id}] ${u.speaker}: ${u.text}`).join("\n");
}

// ---------------------------------------------------------------------------
// The validation pipeline. §10.2
// ---------------------------------------------------------------------------

class ValidationError extends Error {}

// §19.3: every outcome of a validation step is counted, so the "schema-
// validation failures > 2%" and "citation-validation failures > 1%" alerts
// have their denominator. One sample per generation for each step it reached:
// schema (step 1, reported by structuredWithRepair), then citation (steps 2–3,
// checked here). Language and template-section checks are neither.

/** Whose generation a validation sample belongs to. Optional: the alerts need only the outcome. */
export interface ValidationContext {
  workspaceId?: string | null;
  sessionId?: string | null;
}

function schemaSampler(ctx: ValidationContext): (ok: boolean) => void {
  return (ok) => recordValidation("schema", ok, ctx);
}

/** Runs citation checks, recording the outcome before a failure goes back to the repair loop. */
function citationChecked(ctx: ValidationContext, check: () => void): void {
  try {
    check();
  } catch (err) {
    recordValidation("citation", false, ctx);
    throw err;
  }
  recordValidation("citation", true, ctx);
}

/** Step 2 — every cited id must exist in this session's utterances. */
function checkCitationsExist(blocks: CitedBlock[], known: Set<string>): void {
  for (const block of blocks) {
    for (const id of block.citations) {
      if (!known.has(id)) {
        throw new ValidationError(
          `Citation ${id} does not exist in this transcript. Cite only ids shown in square brackets.`,
        );
      }
    }
  }
}

/**
 * Step 3 — citation plausibility. Sample three claims and assert lexical
 * overlap with the spans they cite.
 *
 * Cheap, and it catches the specific failure grounding exists to prevent: a
 * well-formed citation pointing at an unrelated utterance. A fabricated
 * citation is worse than no citation, because it manufactures confidence the
 * user cannot easily check. Both sides go through the §9.4 search key, so a
 * word that ends a clause in one and sits mid-clause in the other still counts.
 */
export function checkCitationsPlausible(blocks: CitedBlock[], byId: Map<string, SummaryUtterance>): void {
  // A citation anchors a conversation, including short answers such as "yes"
  // or "work here". Check only its immediate conversational context, not the
  // entire meeting. This lexical sanity check is not a semantic fact checker.
  const ordered = [...byId.values()].sort((a, b) => a.seq - b.seq);
  const positions = new Map(ordered.map((u, i) => [u.id, i]));
  const context = (id: string): string => {
    const position = positions.get(id);
    if (position === undefined) return "";
    const anchor = ordered[position];
    return ordered.slice(Math.max(0, position - 2), position + 3)
      .filter((u) => Math.abs(u.start_ms - anchor.start_ms) <= 30_000)
      .map((u) => `${u.speaker}: ${u.text}`).join(" ");
  };
  const withCitations = blocks.filter((b) => b.citations.length > 0 && b.text.length > 25);
  if (withCitations.length === 0) return;

  // Deterministic sample: first, middle, last. A random sample would make a
  // failing summary pass on a retry, which hides the regression.
  const sample = [
    withCitations[0],
    withCitations[Math.floor(withCitations.length / 2)],
    withCitations[withCitations.length - 1],
  ];

  for (const block of sample) {
    const cited = searchKey(block.citations.map(context).join(" "));
    if (!cited) continue;

    const claimWords = new Set(
      searchKey(block.text)
        .split(" ")
        .filter((w) => w.length > 3),
    );
    if (claimWords.size === 0) continue;

    let overlap = 0;
    for (const word of claimWords) if (cited.includes(word)) overlap++;

    // A summary legitimately paraphrases, so the floor is deliberately low: it
    // is a check against citations pointing somewhere unrelated, not a demand
    // that the summary quote the transcript.
    if (overlap / claimWords.size < 0.15) {
      throw new ValidationError(
        `The claim "${block.text.slice(0, 80)}…" shares almost no wording with the ` +
          `utterances it cites. Cite the utterances that actually support each claim.`,
      );
    }
  }
}

/** Words across a transcript — how much there is to summarise. */
export function countWords(utterances: readonly { text: string }[]): number {
  return utterances.reduce((n, u) => n + u.text.split(/\s+/).filter(Boolean).length, 0);
}

/** Step 4 — the output language must equal the session's. */
function checkLanguage(text: string, expected: "he" | "en"): void {
  const hebrew = (text.match(/[֐-׿]/g) ?? []).length;
  const latin = (text.match(/[A-Za-z]/g) ?? []).length;
  if (hebrew + latin < 40) return; // too short to judge

  const isHebrew = hebrew > latin;
  if (expected === "he" && !isHebrew) {
    throw new ValidationError("The meeting was in Hebrew; write the summary in Hebrew.");
  }
  if (expected === "en" && isHebrew) {
    throw new ValidationError("The meeting was in English; write the summary in English.");
  }
}

function sectionBlocks(value: SummaryValue): CitedBlock[] {
  return Object.values(value.sections ?? {}).flat();
}

function allBlocks(value: SummaryValue): CitedBlock[] {
  return [value.overview, ...value.key_points, ...value.decisions, ...value.open_questions, ...sectionBlocks(value)];
}

/** FR-SUM-007: the length setting's cap on every list, applied after validation. */
export function capToLength(value: SummaryValue, length: SummaryLength): SummaryValue {
  const cap = LENGTH_CAPS[length];
  return {
    overview: value.overview,
    key_points: value.key_points.slice(0, cap),
    decisions: value.decisions.slice(0, cap),
    open_questions: value.open_questions.slice(0, cap),
    ...(value.sections
      ? {
          sections: Object.fromEntries(
            Object.entries(value.sections).map(([k, items]) => [k, items.slice(0, cap)]),
          ),
        }
      : {}),
  };
}

// ---------------------------------------------------------------------------
// Long transcripts. §10.3
// ---------------------------------------------------------------------------
const SINGLE_PASS_TOKEN_LIMIT = 30_000;
const WINDOW_TOKENS = 8_000;
const OVERLAP_TOKENS = 500;

/**
 * Splits at speaker turns, never mid-exchange, with overlap so a decision
 * stated at a boundary is visible to both windows.
 */
function windowTranscript(utterances: SummaryUtterance[]): SummaryUtterance[][] {
  const windows: SummaryUtterance[][] = [];
  let current: SummaryUtterance[] = [];
  let tokens = 0;

  for (const utterance of utterances) {
    const cost = estimateTokens(utterance.text) + 12; // + the id prefix
    const speakerChanged =
      current.length > 0 && current[current.length - 1].speaker_label !== utterance.speaker_label;

    if (tokens + cost > WINDOW_TOKENS && speakerChanged && current.length > 0) {
      windows.push(current);
      // Carry the tail forward as overlap.
      const overlap: SummaryUtterance[] = [];
      let overlapTokens = 0;
      for (let i = current.length - 1; i >= 0 && overlapTokens < OVERLAP_TOKENS; i--) {
        overlap.unshift(current[i]);
        overlapTokens += estimateTokens(current[i].text);
      }
      current = overlap;
      tokens = overlapTokens;
    }
    current.push(utterance);
    tokens += cost;
  }
  if (current.length) windows.push(current);
  return windows;
}

// ---------------------------------------------------------------------------
// The meeting's name. A meeting sent from "Send notetaker" starts without one;
// the summary call suggests one beside the summary, and the model's words are
// cleaned here before they can become a title.
// ---------------------------------------------------------------------------

/** The longest name, in characters, a suggested title may give a meeting. */
export const SUGGESTED_TITLE_MAX = 120;

/** Quote marks the prompt asks the model not to wrap a title in, Hebrew gershayim included. */
const QUOTE = `["'“”„‟«»‘’‚‛״]`;

/**
 * The model's suggested title made fit to be a meeting's name, or null when
 * nothing usable is left — the meeting then stays untitled, which is better
 * than a junk name. One line, without invisible format characters; a wrapping
 * pair of quotes and closing punctuation removed; cut at a word boundary to
 * SUGGESTED_TITLE_MAX. Never throws: nothing else has vouched for this text.
 */
export function cleanTitle(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  let title = raw
    .replace(/\p{Cf}/gu, "")
    .replace(/[\p{Cc}\s]+/gu, " ")
    .trim();
  // Only a pair, and only around text with no quote of its own: `"Project X"
  // kickoff` keeps its quotes, and so does an acronym's gershayim (צה״ל).
  const wrapped = title.match(new RegExp(`^${QUOTE}(.*)${QUOTE}$`));
  if (wrapped && !new RegExp(QUOTE).test(wrapped[1])) title = wrapped[1].trim();
  title = title.replace(/[.,;:]+$/, "").trim();
  // By code point, so a cut never splits a character.
  const chars = Array.from(title);
  if (chars.length > SUGGESTED_TITLE_MAX) {
    const cut = chars.slice(0, SUGGESTED_TITLE_MAX).join("");
    const space = cut.lastIndexOf(" ");
    title = (space >= SUGGESTED_TITLE_MAX / 2 ? cut.slice(0, space) : cut).replace(/[\s.,;:\-–—]+$/, "");
  }
  return title || null;
}

// ---------------------------------------------------------------------------
// Summarisation
// ---------------------------------------------------------------------------

export interface SummariseResult {
  value: SummaryValue;
  /**
   * A name for the meeting, cleaned (cleanTitle), or null. Suggested with every
   * summary; storeSummary uses it only for a meeting that has no title.
   */
  suggestedTitle: string | null;
  model: string;
  promptVersion: string;
  inputTokens: number | null;
  outputTokens: number | null;
}

/**
 * What the summary call returns: the summary, and beside it a name for the
 * meeting — asked for best-effort (SUMMARY_EXTRAS), so possibly absent.
 */
type SummaryOutput = SummaryValue & { suggested_title?: string };

export async function summarise(input: {
  title: string;
  template: string;
  length: SummaryLength;
  language: "he" | "en";
  durationSeconds: number;
  participants: string[];
  utterances: SummaryUtterance[];
  /** For the §19.3 validation samples. */
  context?: ValidationContext;
}): Promise<SummariseResult> {
  const template = isSummaryTemplate(input.template) ? input.template : "general";
  const schema = summarySchema(template);
  const byId = new Map(input.utterances.map((u) => [u.id, u]));
  const known = new Set(byId.keys());
  const sectionKeys = templateSections(template).map((s) => s.key);

  const ctx = input.context ?? {};
  const onSchemaCheck = schemaSampler(ctx);
  // Three lines can only be summarised by paraphrase, and step 3's lexical
  // floor then rejects every wording a model can produce — a short meeting
  // could never have a summary at all. That step catches a citation pointing at
  // an *unrelated* span, which needs spans to confuse; below this much
  // transcript there are none, so it is not run. Steps 1 and 2 still are: a
  // citation must exist and belong to this transcript.
  const sparse = input.utterances.length < 6 || countWords(input.utterances) < 120;
  const validate = (value: SummaryValue) => {
    const blocks = allBlocks(value);
    citationChecked(ctx, () => {
      checkCitationsExist(blocks, known);
      if (!sparse) checkCitationsPlausible(blocks, byId);
    });
    checkLanguage(
      [value.overview.text, ...value.key_points.map((k) => k.text), ...sectionBlocks(value).map((b) => b.text)].join(" "),
      input.language,
    );
    for (const key of sectionKeys) {
      if (!Array.isArray(value.sections?.[key])) {
        throw new ValidationError(`sections.${key} is required for the ${template} template.`);
      }
    }
  };

  const baseVars = {
    title: input.title,
    duration: formatDuration(input.durationSeconds),
    participants: input.participants.join(", ") || "unknown",
    language_name: languageName(input.language),
  };

  const full = renderTranscript(input.utterances);

  if (estimateTokens(full) <= SINGLE_PASS_TOKEN_LIMIT) {
    const { text, version } = summaryPrompt(template, input.length, { ...baseVars, transcript: full });
    const result = await structuredWithRepair<SummaryOutput>([{ role: "user", content: text }], schema, validate, {
      onSchemaCheck,
      // The title is never a reason to refuse or repair a summary.
      bestEffort: SUMMARY_EXTRAS,
    });
    return {
      value: capToLength(result.value, input.length),
      suggestedTitle: cleanTitle(result.value.suggested_title),
      model: result.model,
      promptVersion: version,
      inputTokens: result.inputTokens,
      outputTokens: result.outputTokens,
    };
  }

  // Hierarchical reduction. Single-pass quality degrades before the context
  // limit does — the middle of a long transcript gets under-weighted. §10.3
  const windows = windowTranscript(input.utterances);
  const partials = await Promise.all(
    windows.map(async (window) => {
      const { text } = summaryPrompt(template, "detailed", {
        ...baseVars,
        transcript: renderTranscript(window),
      });
      const windowIds = new Set(window.map((u) => u.id));
      // A part's suggested title is not used: the meeting is named from the whole.
      const result = await structuredWithRepair<SummaryValue>(
        [{ role: "user", content: text }],
        schema,
        (value) => citationChecked(ctx, () => checkCitationsExist(allBlocks(value), windowIds)),
        { onSchemaCheck, bestEffort: SUMMARY_EXTRAS },
      );
      return result.value;
    }),
  );

  // Reduce. Citations survive reduction because the partials carry real
  // utterance ids and the reducer is told it may not invent them.
  const cite = (b: CitedBlock) => b.citations.map((c) => `[${c}]`).join("");
  const digest = partials
    .map((p, i) =>
      [
        `## Part ${i + 1}`,
        `${p.overview.text} ${cite(p.overview)}`,
        ...p.key_points.map((k) => `- ${k.text} ${cite(k)}`),
        ...p.decisions.map((d) => `- DECISION: ${d.text} ${cite(d)}`),
        ...p.open_questions.map((q) => `- OPEN: ${q.text} ${cite(q)}`),
        ...Object.entries(p.sections ?? {}).flatMap(([key, items]) =>
          items.map((b) => `- ${key.toUpperCase()}${"person" in b ? ` (${b.person})` : ""}: ${b.text} ${cite(b)}`),
        ),
      ].join("\n"),
    )
    .join("\n\n");

  const { text, version } = summaryPrompt(template, input.length, {
    ...baseVars,
    transcript:
      `The following are summaries of consecutive parts of one meeting, each carrying ` +
      `real utterance ids in square brackets. Merge them into one summary of the whole ` +
      `meeting. Reuse only the ids that appear below; do not invent new ones.\n\n${digest}`,
  });

  const result = await structuredWithRepair<SummaryOutput>([{ role: "user", content: text }], schema, validate, {
    bestEffort: SUMMARY_EXTRAS,
  });
  return {
    value: capToLength(result.value, input.length),
    suggestedTitle: cleanTitle(result.value.suggested_title),
    model: result.model,
    promptVersion: `${version}+reduce`,
    inputTokens: result.inputTokens,
    outputTokens: result.outputTokens,
  };
}

// ---------------------------------------------------------------------------
// Action-item extraction. §10.4
//
// A separate call from the summary, with a narrower prompt and a lower
// temperature. Combining them measurably degrades both: the summary prompt
// rewards fluency, the extraction prompt rewards literalism.
// ---------------------------------------------------------------------------

export interface ExtractedAction {
  text: string;
  owner_participant_id: string | null;
  owner_confidence: number | null;
  due_date: string | null;
  source_utterance_id: string;
}

/** Below this, the owner is nulled server-side regardless of what the model returned. [FR-SUM-011] */
const OWNER_CONFIDENCE_FLOOR = 0.7;

export async function extractActionItems(input: {
  language: "he" | "en";
  startedAt: Date | null;
  participants: { id: string; display_name: string }[];
  utterances: SummaryUtterance[];
  /** For the §19.3 validation samples. */
  context?: ValidationContext;
}): Promise<{ items: ExtractedAction[]; model: string; promptVersion: string }> {
  const known = new Set(input.utterances.map((u) => u.id));
  const participantIds = new Set(input.participants.map((p) => p.id));
  const ctx = input.context ?? {};
  const validateActions = (value: { action_items: ExtractedAction[] }) => citationChecked(ctx, () => {
    for (const item of value.action_items) {
      if (!known.has(item.source_utterance_id)) {
        throw new ValidationError(`source_utterance_id ${item.source_utterance_id} is not in this transcript.`);
      }
      // Source links belong in the dedicated field, never in the task the user
      // reads. Repair the output rather than deleting potentially useful text.
      if ([...known].some((id) => item.text.includes(id))) {
        throw new ValidationError("Put utterance ids only in source_utterance_id, not in action text.");
      }
    }
  });

  // Relative dates resolve against the meeting, in Asia/Jerusalem — never
  // against processing time. A meeting transcribed after midnight would
  // otherwise shift every "tomorrow" by a day. §10.4
  const meetingDate = (input.startedAt ?? new Date()).toLocaleDateString("en-CA", {
    timeZone: "Asia/Jerusalem",
  });

  const { text, version } = actionItemsPrompt({
    language_name: languageName(input.language),
    meeting_date: meetingDate,
    participants: input.participants.map((p) => `${p.id} — ${p.display_name}`).join("\n") || "unknown",
    transcript: renderTranscript(input.utterances),
  });

  let result = await structuredWithRepair<{ action_items: ExtractedAction[] }>(
    [{ role: "user", content: text }],
    ACTION_ITEMS_SCHEMA as unknown as { name: string; schema: Record<string, unknown> },
    validateActions,
    { model: undefined, onSchemaCheck: schemaSampler(ctx) },
  );

  // Long conversations repeatedly revisit the same work and use short
  // acceptances. Audit the draft against the original turns before storing it:
  // recover omissions and merge repetitions without inventing owners or dates.
  if (estimateTokens(renderTranscript(input.utterances)) > 8_000) {
    try {
      result = await structuredWithRepair<{ action_items: ExtractedAction[] }>(
        [
          { role: "user", content: text },
          { role: "assistant", content: JSON.stringify(result.value) },
          { role: "user", content: `Audit the draft action list against the ORIGINAL transcript above.
  Check explicit assignments of responsibility, settled next steps, and concrete
  requests with a following acceptance, including short answers by unnamed speakers.
  An explicit assignment does not require a separate acceptance. Recover commitments omitted from the draft,
  using a null owner when attribution is uncertain. Check the final portion too.
  Merge broad and specific promises concerning the SAME problem into one actionable
  item with its concrete details. Keep genuinely independent deliverables separate.
  Remove proposals that were declined or deferred, and requests never accepted.
  Do not assign the requester as the owner merely because they requested the work.
  Do not invent deadlines from hopes or estimates. A missing owner is acceptable.
  Return the COMPLETE corrected action_items list, not just additions. Every source
  id must belong to the original transcript, preferably the acceptance turn.` },
        ],
        ACTION_ITEMS_SCHEMA as unknown as { name: string; schema: Record<string, unknown> },
        validateActions,
        { onSchemaCheck: schemaSampler(ctx) },
      );
    } catch {
      // A supplemental review must not discard already validated commitments
      // or prevent the meeting summary from becoming available.
      log.warn("Action completeness review unavailable; retaining validated extraction", { sessionId: ctx.sessionId });
    }
  }

  // The post-processor enforces the attribution rule the prompt states. A model
  // that returns a confident-looking owner it was not entitled to infer is
  // corrected here rather than trusted.
  const items = result.value.action_items.map((item) => {
    const confident =
      item.owner_participant_id !== null &&
      participantIds.has(item.owner_participant_id) &&
      (item.owner_confidence ?? 0) >= OWNER_CONFIDENCE_FLOOR;
    return {
      ...item,
      owner_participant_id: confident ? item.owner_participant_id : null,
      owner_confidence: confident ? item.owner_confidence : null,
      due_date: normaliseDate(item.due_date),
    };
  });

  return { items, model: result.model, promptVersion: version };
}

function normaliseDate(value: string | null): string | null {
  if (!value) return null;
  return /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : null;
}

function formatDuration(seconds: number): string {
  const h = Math.floor(seconds / 3600);
  const m = Math.round((seconds % 3600) / 60);
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

// ---------------------------------------------------------------------------
// Which template, at what length. FR-SUM-005, FR-SUM-007
// ---------------------------------------------------------------------------

export interface SummarySettings {
  template: string;
  length: SummaryLength;
  /** Which source decided the template, for the run record. */
  source: "request" | "session_override" | "user_default" | "assistant_profile" | "fallback";
}

/**
 * The automatic run's template and length, in the order the brief sets:
 * the session's assistant_override.meeting_type (C2), the owner's
 * default_summary_template (C9), the owner's assistant meeting type, general.
 * Length is the owner's summary_length (C9), standard when unset.
 *
 * Pure, so it is testable; the inputs are read as loose JSON because the
 * columns they come from are added by other areas' migrations.
 */
export function chooseSummarySettings(input: {
  override: unknown;
  prefs: unknown;
  meetingType: string | null;
}): SummarySettings {
  const override = (input.override && typeof input.override === "object" ? input.override : {}) as Record<string, unknown>;
  const prefs = (input.prefs && typeof input.prefs === "object" ? input.prefs : {}) as Record<string, unknown>;
  const length = isSummaryLength(prefs.summary_length) ? prefs.summary_length : "standard";

  const fromOverride = templateForMeetingType(typeof override.meeting_type === "string" ? override.meeting_type : null);
  if (fromOverride) return { template: fromOverride, length, source: "session_override" };
  if (isSummaryTemplate(prefs.default_summary_template)) {
    return { template: prefs.default_summary_template, length, source: "user_default" };
  }
  const fromProfile = templateForMeetingType(input.meetingType);
  if (fromProfile) return { template: fromProfile, length, source: "assistant_profile" };
  return { template: "general", length, source: "fallback" };
}

// ---------------------------------------------------------------------------
// Persistence
// ---------------------------------------------------------------------------

/**
 * Writes a summary at version + 1 and replaces the model-generated action items.
 *
 * §10.2 step 5: "do not partially store". Both writes are in one transaction, so
 * a summary never lands without its action items or vice versa.
 *
 * §10.5: a user-edited summary is never overwritten. Regeneration adds a
 * version alongside it; app.primary_summary_id() keeps the edited one primary
 * until the user adopts the new one.
 *
 * An untitled meeting takes the summary's suggested title in the same
 * transaction; `title` is that name when it was given, null otherwise.
 */
export async function storeSummary(
  workspaceId: string,
  sessionId: string,
  settings: { template: string; length: SummaryLength },
  summary: SummariseResult,
  actions: { items: ExtractedAction[]; model: string; promptVersion: string } | null,
): Promise<{ version: number; summaryId: string; isPrimary: boolean; title: string | null }> {
  // Tenant predicate: session_id and workspace_id on every statement.
  return withWorkspace(workspaceId, async (db) => {
    const next = await db.one<{ version: number }>(
      `select coalesce(max(version), 0) + 1 as version from app.summaries
        where session_id = $1 and workspace_id = $2`,
      [sessionId, workspaceId],
    );

    const row = await db.one<{ id: string }>(
      `insert into app.summaries
         (session_id, workspace_id, version, template, length, overview, overview_citations,
          key_points, decisions, open_questions, sections, model, prompt_version,
          input_tokens, output_tokens)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
       returning id`,
      [
        sessionId,
        workspaceId,
        next.version,
        settings.template,
        settings.length,
        summary.value.overview.text,
        // FR-SUM-002: the overview's citations are stored in their own right,
        // so the overview paragraph is as traceable as every other line.
        JSON.stringify(summary.value.overview.citations),
        JSON.stringify(summary.value.key_points),
        JSON.stringify(summary.value.decisions),
        JSON.stringify(summary.value.open_questions),
        JSON.stringify(summary.value.sections ?? {}),
        summary.model,
        summary.promptVersion,
        summary.inputTokens,
        summary.outputTokens,
      ],
    );

    if (actions) {
      // Only untouched model-generated rows are replaced. A user's own action
      // items, and any they edited, completed or deleted, carry created_by and
      // survive regeneration.
      await db.query(
        `delete from app.action_items
          where session_id = $1 and workspace_id = $2 and created_by is null and deleted_at is null`,
        [sessionId, workspaceId],
      );
      // And a commitment the user already handled — edited, or deleted — is
      // not re-added as a fresh row from the same utterance.
      const handled = await db.query<{ source_utterance_id: string | null }>(
        `select source_utterance_id from app.action_items
          where session_id = $1 and workspace_id = $2 and source_utterance_id is not null`,
        [sessionId, workspaceId],
      );
      const handledSources = new Set(handled.rows.map((r) => r.source_utterance_id));
      const seen = new Set<string>();
      for (const item of actions.items) {
        if (handledSources.has(item.source_utterance_id)) continue;
        // A long ASR utterance can contain several distinct commitments.
        // Suppress repeated model items, not other tasks sharing a citation.
        const key = JSON.stringify([
          item.source_utterance_id,
          item.text.trim().replace(/\s+/g, " "),
          item.owner_participant_id,
          item.due_date,
        ]);
        if (seen.has(key)) continue;
        seen.add(key);
        await db.query(
          `insert into app.action_items
             (session_id, workspace_id, text, owner_participant_id, owner_confidence,
              due_date, source_utterance_id, prompt_version, model)
           values ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
          [
            sessionId,
            workspaceId,
            item.text,
            item.owner_participant_id,
            item.owner_confidence,
            item.due_date,
            item.source_utterance_id,
            actions.promptVersion,
            actions.model,
          ],
        );
      }
    }

    await db.query("update app.sessions set summary_stale = false where id = $1 and workspace_id = $2", [
      sessionId,
      workspaceId,
    ]);

    // A meeting sent without a name — the "Send notetaker" dialog gives none —
    // takes the one its summary suggested. Only an empty title is filled, and
    // the guard is in the statement: a name the user or the calendar gave,
    // including a rename that landed while this summary ran, is never replaced.
    // Blank means no non-space character at all — tabs and newlines included,
    // as the worker's trim() judges it; btrim() alone strips only spaces.
    const named = summary.suggestedTitle
      ? await db.maybe<{ title: string }>(
          `update app.sessions set title = $3
            where id = $1 and workspace_id = $2 and coalesce(title, '') !~ '[^[:space:]]'
            returning title`,
          [sessionId, workspaceId, summary.suggestedTitle],
        )
      : null;

    const primary = await db.one<{ id: string | null }>("select app.primary_summary_id($1) as id", [sessionId]);
    return { version: next.version, summaryId: row.id, isPrimary: primary.id === row.id, title: named?.title ?? null };
  });
}

/** Loads what the summariser needs, through the service pool inside a worker. */
export async function loadSessionForSummary(sessionId: string) {
  return withServiceTx(async (db: Db) => {
    const session = await db.maybe<{
      id: string;
      workspace_id: string;
      owner_user_id: string;
      title: string;
      language: "he" | "en";
      status: string;
      duration_seconds: number | null;
      started_at: Date | null;
      override: unknown;
      prefs: unknown;
      meeting_type: string | null;
    }>(
      // Tenant predicate: the primary key. §5.3 rule 3. The owner's preference
      // and profile rows are read by the owner id from the same row. to_jsonb
      // keeps this working before and after the columns other areas add
      // (assistant_override, summary_length, default_summary_template).
      `select s.id, s.workspace_id, s.owner_user_id, s.title, s.language, s.status,
              s.duration_seconds, s.started_at,
              to_jsonb(s) -> 'assistant_override' as override,
              (select to_jsonb(p) from app.user_preferences p where p.user_id = s.owner_user_id) as prefs,
              (select a.meeting_type from app.assistant_profiles a where a.user_id = s.owner_user_id) as meeting_type
         from app.sessions s where s.id = $1`,
      [sessionId],
    );
    if (!session) return null;

    const utterances = await db.query<SummaryUtterance>(
      `select u.id, u.seq, u.speaker_label, u.start_ms, u.text,
              coalesce(p.display_name, pl.display_name, u.speaker_label, '?') as speaker
         from app.utterances u
         left join app.participants p
                on p.id = u.participant_id and p.workspace_id = $2
         left join app.participants pl
                on pl.session_id = u.session_id and pl.speaker_label = u.speaker_label
               and pl.workspace_id = $2
        where u.session_id = $1 and u.workspace_id = $2
        order by u.seq`,
      [sessionId, session.workspace_id],
    );
    const participants = await db.query<{ id: string; display_name: string; speaker_label: string | null }>(
      `select id, display_name, speaker_label from app.participants
        where session_id = $1 and workspace_id = $2 order by display_name`,
      [sessionId, session.workspace_id],
    );
    const settings = chooseSummarySettings({
      override: session.override,
      prefs: session.prefs,
      meetingType: session.meeting_type,
    });
    return { session, utterances: utterances.rows, participants: participants.rows, settings };
  });
}
