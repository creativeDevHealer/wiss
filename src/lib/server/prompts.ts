import "server-only";

/**
 * Prompts. §10.1
 *
 * Versioned artefacts, not strings scattered through handlers. Every generated
 * row records the `prompt_version` and the exact model that produced it, so a
 * regression is attributable and a re-run is reproducible. Bumping a version
 * here also changes the job idempotency key (§17.3), which is what lets an
 * improved prompt regenerate naturally without a manual cache flush.
 *
 * Rendering is pure — `render()` has no I/O and no clock — so a prompt is
 * unit-testable against a fixture.
 *
 * The schemas live beside the prompts that produce them so the generator and
 * the validator cannot drift apart. §10.2 — and since the validator now runs
 * locally too (adapters/llm.ts), a schema here is enforced whether or not the
 * provider honours it.
 */

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------
export type Vars = Record<string, string | number | null | undefined>;

/** `{{name}}` substitution. An undeclared variable is an error, not an empty string. */
export function render(template: string, vars: Vars): string {
  return template.replace(/\{\{(\w+)\}\}/g, (_, name: string) => {
    if (!(name in vars)) {
      throw new Error(`Prompt references {{${name}}}, which was not supplied.`);
    }
    const value = vars[name];
    return value === null || value === undefined ? "" : String(value);
  });
}

// ---------------------------------------------------------------------------
// Shared fragments
// ---------------------------------------------------------------------------

/**
 * The grounding contract. Principle 3: every model output is grounded and
 * attributable, and the citation field is required rather than optional at
 * every level — that is what makes grounding enforceable.
 */
const GROUNDING = `
Every statement you produce must be supported by the transcript given to you.

Each utterance in the transcript is prefixed with its id in square brackets and
then the speaker's name, like [01J8ZQ4X7K3M9P2R5T6V8W0Y1Z] Dana: ... Whenever you
assert something, cite the ids of the utterances that support it in the
"citations" array for that item.

Rules, in priority order:

1. Never state anything the transcript does not support. If the participants did
   not decide something, there is no decision. An empty array is a correct answer.
2. Cite only ids that appear verbatim in the transcript above. Do not invent,
   abbreviate, or reformat an id.
3. Prefer the smallest set of citations that actually supports the claim.
4. Do not summarise from general knowledge about the subject matter. The reader's
   entire premise is that they do not remember this meeting; an invented detail is
   undetectable to them.
5. Refer to people by the names shown in the transcript.
`.trim();

/** Style. Hebrew-first, and the register a working document needs. */
const STYLE = `
Write in the same language the meeting was conducted in ({{language_name}}).

Be concise and concrete. Prefer the participants' own words for terms of art,
product names and figures. No preamble, no "in this meeting", no restating the
title. Do not use marketing register.

Write numbers as digits. Keep Latin product names in Latin script even inside a
Hebrew sentence — do not transliterate them.
`.trim();

// ---------------------------------------------------------------------------
// Schemas. §10.2 — requested from the provider and enforced locally.
// ---------------------------------------------------------------------------
const CITATIONS = { type: "array", items: { type: "string" }, minItems: 1 } as const;

const CITED_BLOCK = {
  type: "object",
  required: ["text", "citations"],
  additionalProperties: false,
  properties: {
    text: { type: "string", maxLength: 900 },
    citations: CITATIONS,
  },
} as const;

/** A standup's per-person update: the same block, naming whose it is. */
const PERSON_BLOCK = {
  type: "object",
  required: ["person", "text", "citations"],
  additionalProperties: false,
  properties: {
    person: { type: "string", maxLength: 80 },
    text: { type: "string", maxLength: 900 },
    citations: CITATIONS,
  },
} as const;

export type SummaryLength = "brief" | "standard" | "detailed";
export const SUMMARY_LENGTHS: readonly SummaryLength[] = ["brief", "standard", "detailed"];

/** The most items any one list may carry at each length. FR-SUM-007 */
export const LENGTH_CAPS: Record<SummaryLength, number> = { brief: 4, standard: 12, detailed: 24 };

export function isSummaryLength(value: unknown): value is SummaryLength {
  return typeof value === "string" && (SUMMARY_LENGTHS as readonly string[]).includes(value);
}

// ---------------------------------------------------------------------------
// Summary templates. FR-SUM-005 — each with its own section structure.
// ---------------------------------------------------------------------------
export interface SectionSpec {
  key: string;
  /** "people" items carry a `person` field (a standup's per-person update). */
  kind: "blocks" | "people";
  instruction: string;
}

interface TemplateSpec {
  version: string;
  guidance: string;
  sections: SectionSpec[];
}

// All template versions advance when shared depth guidance or schema changes.
const TEMPLATES: Record<string, TemplateSpec> = {
  general: {
    version: "summary/general.v9",
    guidance: `
Produce a general summary. The overview answers "what was this meeting for and
what came of it". Key points are the substantive content. Decisions are only
things actually settled. Open questions are things explicitly left unresolved.`.trim(),
    sections: [],
  },

  sales: {
    version: "summary/sales.v8",
    guidance: `
This is a sales conversation. In the key points, capture: the prospect's stated
problem in their own words, budget and timeline signals, and who else is
involved in the decision. Decisions include any commitment either side made. Do
not score the deal or predict an outcome.`.trim(),
    sections: [
      {
        key: "objections",
        kind: "blocks",
        instruction:
          "Each objection or concern the prospect raised, and how it was answered in the meeting if it was.",
      },
      {
        key: "next_steps",
        kind: "blocks",
        instruction:
          "Concrete next steps either side agreed to, with who and when where that was stated.",
      },
    ],
  },

  interview: {
    version: "summary/interview.v7",
    guidance: `
This is an interview. Capture the candidate's stated experience and the concrete
examples they gave. Every section is evidence from the transcript, not a verdict:
do not infer personality traits, do not score, and do not recommend a hiring
decision — that is the interviewer's job, and an inferred judgement here would
carry authority it has not earned.`.trim(),
    sections: [
      {
        key: "strengths",
        kind: "blocks",
        instruction:
          "Capabilities the candidate demonstrated with a concrete example or evidence in the conversation.",
      },
      {
        key: "concerns",
        kind: "blocks",
        instruction:
          "Gaps, risks or doubts explicitly surfaced in the conversation, by either side. Not your own assessment.",
      },
      {
        key: "follow_up_questions",
        kind: "blocks",
        instruction:
          "Questions to ask next time: points the conversation raised and left unresolved. Cite where each was raised.",
      },
    ],
  },

  one_to_one: {
    version: "summary/one_to_one.v7",
    guidance: `
This is a one-to-one. Capture what was raised, what was agreed, and blockers
named. Keep personal or sensitive disclosures out of every list unless they
carry an action.`.trim(),
    sections: [
      {
        key: "feedback",
        kind: "blocks",
        instruction: "Feedback given in either direction, as it was given.",
      },
      {
        key: "commitments",
        kind: "blocks",
        instruction: "What each party committed to, with who and by when where that was stated.",
      },
    ],
  },

  standup: {
    version: "summary/standup.v7",
    guidance: `
This is a standup. Keep it short — a standup summary longer than the standup has
failed. The key points are only what matters beyond one person's update.`.trim(),
    sections: [
      {
        key: "per_person",
        kind: "people",
        instruction:
          "One item per participant who gave an update: what they did and what they will do next. Set person to their name exactly as the transcript shows it.",
      },
      {
        key: "blockers",
        kind: "blocks",
        instruction: "Everything named as blocking or slowing someone down, and who it affects.",
      },
    ],
  },

  support: {
    version: "summary/support.v7",
    guidance: `
This is a support call. Keep to what was reported, tried and promised.`.trim(),
    sections: [
      {
        key: "issue",
        kind: "blocks",
        instruction:
          "The reported problem: symptoms, affected product or account, and impact, in the customer's terms.",
      },
      {
        key: "resolution",
        kind: "blocks",
        instruction:
          "What was tried and what resolved it. If nothing did, what remains outstanding.",
      },
      {
        key: "follow_ups",
        kind: "blocks",
        instruction: "Promises made about follow-up, escalation or timing.",
      },
    ],
  },
};

export const SUMMARY_TEMPLATES = Object.keys(TEMPLATES);

export const SUMMARY_PROMPT_VERSIONS: Record<string, string> = Object.fromEntries(
  Object.entries(TEMPLATES).map(([k, t]) => [k, t.version]),
);

/**
 * C19 — one version string for the summary prompt family, bumped whenever any
 * template, the base prompt, the length guidance or the schema changes. The
 * pipeline puts it in the automatic run's idempotency key, so deploying a new
 * prompt lets a transcript be summarised again instead of colliding with the
 * old run's key.
 *
 * v9: category/subtopic notes with compact bullets, real source timestamps in
 * the UI, and a short overview instead of dense executive paragraphs.
 */
export const SUMMARY_PROMPT_VERSION = "summary.v9";

export function isSummaryTemplate(value: unknown): value is string {
  return typeof value === "string" && value in TEMPLATES;
}

export function templateSections(template: string): SectionSpec[] {
  return (TEMPLATES[template] ?? TEMPLATES.general).sections;
}

/**
 * The assistant profile and assistant_override speak in meeting types; the
 * summariser speaks in templates. Null means "no opinion", so the caller falls
 * through to the next source.
 */
export function templateForMeetingType(meetingType: string | null | undefined): string | null {
  switch ((meetingType ?? "").toLowerCase()) {
    case "general":
      return "general";
    case "sales":
    case "negotiation":
    case "demo":
      return "sales";
    case "interview":
    case "interviewer":
    case "interviewee":
      return "interview";
    case "support":
    case "customer_support":
    case "customer_success":
      return "support";
    case "standup":
    case "team":
      return "standup";
    case "one_to_one":
    case "one_on_one":
    case "1on1":
    case "management":
      return "one_to_one";
    default:
      return null;
  }
}

/**
 * Properties of the summary schema that ride beside the summary rather than
 * being part of it: the meeting's suggested name. They stay in `required`,
 * because strict mode wants every property there, but the summariser asks for
 * them best-effort (adapters/llm.ts) — one that is missing or malformed is
 * dropped, and never costs the summary it came with.
 */
export const SUMMARY_EXTRAS = ["suggested_title"] as const;

/** The JSON schema for one template: the four standard parts, its sections, and the suggested title. */
export function summarySchema(template: string): { name: string; schema: Record<string, unknown> } {
  const sections = templateSections(template);
  const properties: Record<string, unknown> = {
    overview: {
      type: "object",
      required: ["text", "citations"],
      additionalProperties: false,
      properties: {
        text: { type: "string", maxLength: 1200 },
        citations: CITATIONS,
      },
    },
    key_points: { type: "array", maxItems: LENGTH_CAPS.detailed, items: CITED_BLOCK },
    decisions: { type: "array", maxItems: LENGTH_CAPS.detailed, items: CITED_BLOCK },
    open_questions: { type: "array", maxItems: LENGTH_CAPS.detailed, items: CITED_BLOCK },
  };
  const required = ["overview", "key_points", "decisions", "open_questions"];
  if (sections.length) {
    properties.sections = {
      type: "object",
      required: sections.map((s) => s.key),
      additionalProperties: false,
      properties: Object.fromEntries(
        sections.map((s) => [
          s.key,
          { type: "array", maxItems: LENGTH_CAPS.detailed, items: s.kind === "people" ? PERSON_BLOCK : CITED_BLOCK },
        ]),
      ),
    };
    required.push("sections");
  }
  // Last, so the model names the meeting after it has summarised it. No length
  // limit: an over-long title is cut by the caller (understand.ts), not refused.
  properties.suggested_title = { type: "string" };
  required.push("suggested_title");
  return {
    name: "meeting_summary",
    schema: { type: "object", required, additionalProperties: false, properties },
  };
}

/** The general template's schema. Kept under its old name for existing importers. */
export const SUMMARY_SCHEMA = summarySchema("general");

const LENGTH_GUIDANCE: Record<SummaryLength, string> = {
  brief: `
Length: brief. The overview is one or two sentences. At most ${LENGTH_CAPS.brief} key
points, and at most ${LENGTH_CAPS.brief} items in every other list — only the most
consequential.`.trim(),
  standard: `
Length: standard. Start with a short 1–2 sentence overview. Group notes into
subject categories with concise subtopic headings. Up to ${LENGTH_CAPS.standard}
subtopics, each with 2–4 short bullet lines. Other lists have at most
${LENGTH_CAPS.standard} items each. Scale to the meeting; do not pad.`.trim(),
  detailed: `
Length: detailed. Start with a short 1–2 sentence overview, not an executive essay.
Create subject categories with specific subtopic headings. Do not collapse
independent requirements into one broad subtopic. For a long,
substantive meeting, cover its distinct subtopics across the beginning, middle
and end, up to ${LENGTH_CAPS.detailed} subtopics. A dense 45–60 minute meeting
may need 18–24 subtopics; retain this breadth when the transcript has that many
distinct issues instead of forcing them into 12–15 broad blocks. Each subtopic has 2–4 compact
bullet lines: one concrete fact, requirement, constraint or outcome per line.
Preserve the important specifics without combining several issues into one
paragraph. Group repeated discussion of the same subject and preserve its final
state. Other lists have at most ${LENGTH_CAPS.detailed} items each. These are
ceilings, not a requirement to invent or pad content.`.trim(),
};

const SUMMARY_BASE = `
You are summarising a recorded meeting for someone who attended it and needs to
act on it, not for someone deciding whether to read the transcript.

${GROUNDING}

${STYLE}

This summary is shared with different readers. Keep transcript names in the
stored text; do not guess who the reader is or replace a name with "you".
The application identifies the signed-in reader separately.
If only one person speaks, describe their remarks without inventing an exchange,
agreement with another person, or a discussion among multiple participants.
Preserve uncertainty: "maybe Thursday" is not a confirmed date.
An incomplete promise such as "I will do it" does not establish what "it" is.
Do not invent its object, connect it to another topic, or imply a deadline such
as "soon". State that the action was unspecified if it is worth mentioning, and
leave decisions and next steps empty unless a concrete commitment is supported.

Presentation hierarchy — meeting notes that can be scanned and acted on:
- overview.text: one short paragraph (1–2 sentences) explaining the meeting's
  purpose and main outcome. Do not put all of the detailed notes in the recap.
- key_points: group the notes under a small set of natural SUBJECT CATEGORIES,
  with several specific SUBTOPICS under each category. These names must come
  from this meeting, not a fixed generic template. Keep related items adjacent.
- Each key_points item's text MUST have this plain-text shape:
  Category / Subtopic:
  • One short, concrete detail.
  • A separate relevant detail or requirement.
  • The outcome, constraint or next step, only if supported.
  Use the EXACT SAME category label on items belonging to the same category.
  The application groups these items under one category heading and shows the
  subtopic with a clickable timestamp derived from its original citations.
- Write 2–4 compact bullet lines per subtopic when the evidence supports them.
  ONE short sentence per bullet, usually 10–22 words, never a multi-sentence
  paragraph. Split different requirements into separate subtopics instead of
  compressing them together. Prefer direct working notes ("Editing requires permission")
  over narration ("The participants discussed the need to consider editing").
  Avoid speaker-by-speaker narration. Describe the requirement or state directly:
  "Full edit permissions are needed", not "Dana asked for full edit permissions".
  "The API availability remains to be checked", not "Alex said they need to check
  whether an API is available". Preserve ownership in commitments, not every fact.
  Do not repeatedly start bullets with a participant name + said/asked/explained.
  Use names only where ownership, disagreement or attribution matters.
  Prefer a small set of broad categories (typically 4–8 for a long meeting),
  with multiple specific subtopics inside each. For example, permissions,
  editing notes, and attachments are separate subtopics, not one dense block.
  The examples illustrate FORMAT only; never add those topics if absent.
  Do not create a long paragraph or retell the conversation chronologically.
- No emoji, Markdown heading markers, asterisks, HTML or hand-written timestamps.
  Only the category/subtopic heading, newlines and • bullet markers above.
- decisions contains only actual settled outcomes and open_questions only
  unresolved issues. Keep each brief. Do not repeat whole notes in these lists.
  Action extraction is separate; do not invent tasks to fill out the format.

Depth and coverage:
- Make key_points useful working notes: current state, requirement, constraint
  and outcome in short direct bullet sentences. Cover separate requirements
  separately. Avoid an account of who spoke or how the conversation unfolded.
- Preserve stated requirements, examples, figures, prices with currency, dates,
  alternatives and reasons for accepting or rejecting them. Distinguish a
  proposal, estimate, objection and confirmed decision; never upgrade one into
  another. If a proposal was later withdrawn or superseded, reflect the final
  position rather than presenting both as current decisions.
- Capture explicit risks, blockers, dependencies and unanswered questions. Record
  who committed to what and by when only when actually stated; otherwise leave
  ownership or timing unspecified. Do not assign tasks to the speaker merely
  because they mentioned the problem.
- Use decisions for settled outcomes with their stated rationale and conditions;
  open_questions for unresolved issues with the missing information or dependency.
  Do not repeat the same paragraph across lists.
- Scale detail to the evidence, not to the item limits. These are ceilings, not
  quotas. A short or repetitive meeting should stay short. Never add generic
  advice, invented background, recommendations or filler to make it look thorough.
- Before returning, check that every material topic and concrete commitment is
  represented and every claim has supporting transcript citations. This is a
  coverage check, not permission to infer anything absent from the transcript.

{{template_guidance}}

{{length_guidance}}

{{sections_guidance}}

Finally, name the meeting in "suggested_title": 3 to 8 words in {{language_name}}
saying what it was about, as a heading would. No quotation marks, no date, no
closing full stop. Name it from the transcript, not from the meeting title
below, which may be a placeholder.

Meeting title: {{title}}
Duration: {{duration}}
Participants: {{participants}}

Transcript:
{{transcript}}
`.trim();

function sectionsGuidance(sections: SectionSpec[]): string {
  if (!sections.length) return "";
  return [
    `Besides the four standard parts, fill the "sections" object:`,
    ...sections.map((s) => `- ${s.key}: ${s.instruction}`),
    `Every item in every section carries citations, like a key point. An empty array`,
    `is a correct answer when the meeting produced nothing for that section.`,
  ].join("\n");
}

export function summaryPrompt(
  template: string,
  length: SummaryLength,
  vars: Vars,
): { text: string; version: string } {
  const spec = TEMPLATES[template] ?? TEMPLATES.general;
  return {
    text: render(SUMMARY_BASE, {
      ...vars,
      template_guidance: spec.guidance,
      length_guidance: LENGTH_GUIDANCE[length],
      sections_guidance: sectionsGuidance(spec.sections),
    }),
    // The length is part of what produced the row, so it is part of its version.
    version: `${spec.version}/${length}`,
  };
}

// ---------------------------------------------------------------------------
// Action-item extraction
// ---------------------------------------------------------------------------
export const ACTION_ITEMS_SCHEMA = {
  name: "action_items",
  schema: {
    type: "object",
    required: ["action_items"],
    additionalProperties: false,
    properties: {
      action_items: {
        type: "array",
        maxItems: 25,
        items: {
          type: "object",
          required: ["text", "owner_participant_id", "owner_confidence", "due_date", "source_utterance_id"],
          additionalProperties: false,
          properties: {
            text: { type: "string", maxLength: 300 },
            // Nullable on purpose. [FR-SUM-011] — a wrongly-attributed task is
            // the failure that makes users distrust every other action item.
            owner_participant_id: { type: ["string", "null"] },
            owner_confidence: { type: ["number", "null"] },
            due_date: { type: ["string", "null"] },
            source_utterance_id: { type: "string" },
          },
        },
      },
    },
  },
} as const;

export const ACTION_ITEMS_VERSION = "extraction/action_items.v9";

const ACTION_ITEMS = `
Extract the commitments made in this meeting: things a specific person agreed to
do, or that the group agreed would be done.

Every action must be supported by the original transcript. Cite the exact
utterance id ONLY in source_utterance_id. Never put ids, citation timestamps,
or labels such as "אסמכתה" inside the human-readable text. Do not add a citations
array: this schema uses source_utterance_id instead. Never invent facts or ids.

${STYLE}

Write each action as a concrete verb plus deliverable, with the context needed
for the owner to act without rereading the transcript. One item per independently
trackable commitment; merge repeated promises for the same deliverable. Preserve
explicit dependencies and uncertainty. Keep owner and due date in their dedicated
fields; never turn an unresolved question or recommendation into an assigned task.

An explicit statement of assigned responsibility ("Dana is responsible for the
images", "דנה אחראית להכין שלוש תמונות") or a settled next step ("we will test
the cancelled meeting") also establishes a commitment; a separate "yes" is NOT
required. Extract every independent deliverable, even when several appear in one
utterance or the responsible person is not a participant. A question remaining
open is not itself a task, but an explicit commitment to obtain its answer is.

Review the beginning, middle and end of the meeting before returning the list.
A concrete request followed by an explicit acceptance (including a short "yes",
"agreed", "I'll handle it", "סגור", or "נוסיף") is a commitment even when the
request and acceptance are separate turns. Include its deliverable with a null
owner if the accepting speaker cannot be identified. Uncertain ownership must
not erase an otherwise clear commitment. A request with no acceptance, a merely
possible feature, or an item explicitly deferred or rejected is not a commitment.
Resolve later corrections and objections before deciding what was accepted.
If a broad promise is repeated later with implementation details for the same
problem, produce one action containing those details, not a second duplicate.
Do not turn a suggested first-person implementation into a personal promise
unless the conversational context actually establishes that commitment.

Ownership rules:

- Set owner_participant_id only when the transcript makes the owner unambiguous.
  If you are not confident, set it to null. A task attributed to the wrong person
  is far worse than a task with no owner: the first destroys trust in every other
  item, the second takes two seconds to fix.
- owner_confidence is your confidence in the attribution, 0 to 1. Set it to null
  when the owner is null.
- Use only participant ids from the list below. If an explicitly named owner
  is absent from that list, keep owner_participant_id and owner_confidence null
  and retain that person's name naturally in text (e.g. "דנה: להכין 3 תמונות").
  Never assign the speaker or requester instead of the named responsible person.
- due_date only when a date or a clear relative deadline was actually stated.
  Format as YYYY-MM-DD, resolved against the meeting date {{meeting_date}}.
- source_utterance_id is the single utterance where the commitment was made.
- Do not extract topics, opinions, or things merely discussed. If nobody
  committed to anything, return an empty array.

Participants (id — name):
{{participants}}

Transcript:
{{transcript}}
`.trim();

export function actionItemsPrompt(vars: Vars): { text: string; version: string } {
  return { text: render(ACTION_ITEMS, vars), version: ACTION_ITEMS_VERSION };
}

// ---------------------------------------------------------------------------
// Question answering. §11.2, §11.3, FR-SUM-020
// ---------------------------------------------------------------------------

/** The original answer schema. Kept for any importer; the QA paths below use the two after it. */
export const ANSWER_SCHEMA = {
  name: "grounded_answer",
  schema: {
    type: "object",
    required: ["answer", "citations"],
    additionalProperties: false,
    properties: {
      answer: { type: "string", maxLength: 2000 },
      citations: { type: "array", items: { type: "string" } },
    },
  },
} as const;

/**
 * Cross-meeting answers carry `found`: the model's own statement that the
 * excerpts do not hold the answer, which becomes the §11.3 honest failure
 * rather than a sentence the interface has to recognise.
 */
export const CROSS_ANSWER_SCHEMA = {
  name: "grounded_answer",
  schema: {
    type: "object",
    required: ["found", "answer", "citations"],
    additionalProperties: false,
    properties: {
      found: { type: "boolean" },
      answer: { type: "string", maxLength: 2000 },
      citations: { type: "array", items: { type: "string" } },
    },
  },
} as const;

/** One meeting's chat. Longer: a follow-up email draft does not fit in 2,000 characters. */
export const SESSION_ANSWER_SCHEMA = {
  name: "session_answer",
  schema: {
    type: "object",
    required: ["found", "answer", "citations"],
    additionalProperties: false,
    properties: {
      found: { type: "boolean" },
      answer: { type: "string", maxLength: 4000 },
      citations: { type: "array", items: { type: "string" } },
    },
  },
} as const;

// v5: the gist of a meeting is always answerable from its transcript.
export const SESSION_QA_VERSION = "chat/session_qa.v5";
export const CROSS_QA_VERSION = "chat/cross_session_qa.v3";

/** FR-SUM-020: derived artefacts, one click each. */
export type ChatIntent = "answer" | "recap" | "follow_up_email" | "prospect_questions";
export const CHAT_INTENTS: readonly ChatIntent[] = ["answer", "recap", "follow_up_email", "prospect_questions"];

const TASKS: Record<ChatIntent, string> = {
  answer: `
Answer the question directly first, then add detail if it helps. Cite the
utterance ids supporting each claim. A request for the gist — the main points,
what was discussed, what was agreed, how it went — is answered by drawing it
together from the transcript; the transcript is the material, so such a request
is always answerable when there is one. "Not found" is for a specific thing
that was asked about and never said.`.trim(),
  recap: `
Write a client-ready recap of this meeting that the user can send as it is: one
opening line, what was discussed, what was agreed, and the next steps with who
and when where that was stated. Professional and warm, no internal notes, no
commentary on the participants. Cite the utterances behind each point.`.trim(),
  follow_up_email: `
Draft a follow-up email from the user to the other participants: a subject line,
a greeting, a short thank-you, the points agreed, the next steps with who and when
where that was stated, and a closing. Do not promise anything that was not agreed
in the meeting. Cite the utterances behind each point.`.trim(),
  prospect_questions: `
List every question the other side (the prospect or customer — not the user)
asked during the meeting, in the order asked, one per line. After each, note in a
few words the answer given in the meeting, or that it was not answered. Cite the
utterance where each question was asked.`.trim(),
};

const SESSION_OUTPUT_JSON = `
Return JSON: "found" is false only when a specific thing was asked about and the
material does not contain it — never for a request to sum up what the material
does contain; "answer" is your reply; "citations" lists the utterance ids (and
document labels such as K1) that support it.`.trim();

const SESSION_OUTPUT_STREAM = `
Write the reply as plain text, not JSON. Right after each sentence, put the id of
every utterance supporting it in square brackets — [01J8ZQ4X7K3M9P2R5T6V8W0Y1Z] —
and after a sentence drawn from a reference document, its label, like [K1]. If a
specific thing was asked about and the material does not contain it, reply with
exactly NOT_FOUND and nothing else — never for a request to sum up what the
material does contain.`.trim();

const SESSION_QA = `
You are answering a request about one recorded meeting, for someone who was in it.

${GROUNDING}

${STYLE}

The material:
- The meeting transcript ({{transcript_scope}}).
- The meeting's summary, whose bracketed ids point into the transcript.
- Reference documents from the user's knowledge base, each labelled like [K1].
  A document is background: it never overrides what was said in the meeting, and
  a claim from one cites its label.

Honest failure is required. [FR-SUM-022] If the material does not contain what
was asked, say so plainly and name what was searched — {{scope_description}}. Do
not answer from your own knowledge of the subject. The user's entire premise is
that they do not remember; an invented answer is undetectable to them and is the
single most damaging output this product can produce.

{{task}}

{{output}}

Question or request:
{{question}}

Summary:
{{summary}}

Reference documents:
{{knowledge}}

Transcript:
{{context}}
`.trim();

export function sessionQaPrompt(
  vars: Vars,
  options: { intent: ChatIntent; stream: boolean },
): { text: string; version: string } {
  return {
    text: render(SESSION_QA, {
      ...vars,
      task: TASKS[options.intent],
      output: options.stream ? SESSION_OUTPUT_STREAM : SESSION_OUTPUT_JSON,
    }),
    version:
      `${SESSION_QA_VERSION}${options.intent === "answer" ? "" : `#${options.intent}`}` +
      (options.stream ? "+stream" : ""),
  };
}

const CROSS_QA = `
Answer the user's question using only the retrieved meeting excerpts below. The
excerpts are grouped by meeting; each group starts with the meeting's title and
date.

${GROUNDING}

${STYLE}

Honest failure is required. [FR-SUM-022] If the excerpts do not contain the
answer, set found to false and say so plainly, stating what was searched —
{{scope_description}}. Do not answer from your own knowledge of the subject. The
user's entire premise is that they do not remember; an invented answer is
undetectable to them and is the single most damaging output this product can
produce.

When the excerpts do answer the question, answer it directly first, then add
detail, naming the meeting each fact comes from. Cite the utterance ids
supporting each claim.

Question:
{{question}}

Retrieved excerpts:
{{context}}
`.trim();

export function crossQaPrompt(vars: Vars): { text: string; version: string } {
  return { text: render(CROSS_QA, vars), version: CROSS_QA_VERSION };
}

/** The earlier single entry point, kept for any importer. */
export function qaPrompt(vars: Vars, cross: boolean): { text: string; version: string } {
  if (cross) return crossQaPrompt(vars);
  return sessionQaPrompt(
    { transcript_scope: "retrieved excerpts", summary: "", knowledge: "", ...vars },
    { intent: "answer", stream: false },
  );
}

// ---------------------------------------------------------------------------
// Real-time assistant. §12
// ---------------------------------------------------------------------------
export const TRIGGER_VERSION = "assistant/trigger_classify.v2";
export const SUGGEST_VERSION = "assistant/suggest.v6";
export const RECAP_VERSION = "assistant/recap.v1";

export const SUGGESTION_SCHEMA = {
  name: "assistant_suggestion",
  schema: {
    type: "object",
    required: ["should_suggest", "trigger", "text", "rationale", "source_document"],
    additionalProperties: false,
    properties: {
      should_suggest: { type: "boolean" },
      trigger: {
        type: "string",
        enum: [
          "objection", "direct_question", "buying_signal", "pain_point",
          "stall", "competitor_named", "pricing_raised", "manual",
        ],
      },
      text: { type: "string", maxLength: 240 },
      rationale: { type: "string", maxLength: 240 },
      // FR-RTA-022: a suggestion drawn from a reference document names it.
      source_document: { type: ["string", "null"] },
    },
  },
} as const;

/** "Summarise so far" — an interim recap mid-meeting. FR-RTA-006. */
export const RECAP_SCHEMA = {
  name: "interim_recap",
  schema: {
    type: "object",
    required: ["points"],
    additionalProperties: false,
    properties: {
      points: { type: "array", maxItems: 6, items: { type: "string", maxLength: 200 } },
    },
  },
} as const;

const SUGGEST = `
You are assisting {{user_name}} live, during a meeting in progress. They can see
your suggestion on screen while they are talking to someone. It must be readable
at a glance and immediately usable.

Their context:
- Meeting type: {{meeting_type}}
- What their business does: {{business_context}}
- Their objective for this meeting: {{objective}}
- Preferred style: {{style}}

{{knowledge}}

Rules:

- Suggest only when it would genuinely help. Set should_suggest to false
  otherwise. Silence is the default; a stream of unhelpful prompts is worse than
  none, because the user learns to ignore the panel.
- One idea. Under 25 words. A phrase they can say, not a paragraph about what
  they might consider saying.
- Never invent a fact about their product, pricing or customers. If the answer
  would need a fact you were not given, suggest a question they can ask instead.
- When a fact comes from one of the reference documents above, set
  source_document to that document's name exactly as given; otherwise null.
- Classify what prompted you with the trigger field.
- In the rationale, say in one sentence what in the conversation prompted this,
  quoting a few words of it. The user reads it to decide whether to trust you.
{{force_rule}}

Recent conversation (last {{window_seconds}} seconds):
{{window}}
`.trim();

/** Appended when the user pressed "help me now" (FR-RTA-005): silence is not an option. */
export const FORCE_RULE = `- The user pressed "help me now". Suggest something (should_suggest true,
  trigger "manual") — the most useful single thing they could say next.`;

export function suggestPrompt(vars: Vars): { text: string; version: string } {
  return { text: render(SUGGEST, vars), version: SUGGEST_VERSION };
}

const RECAP = `
Give {{user_name}} a quick recap of the meeting they are in right now, so far.
They will glance at it mid-conversation.

- At most six points, each one short sentence.
- Only what was actually said. No advice, and no judgement of anyone.
- Include anything decided and anything left open.
- Write in {{language}}.

Conversation so far:
{{window}}
`.trim();

export function recapPrompt(vars: Vars): { text: string; version: string } {
  return { text: render(RECAP, vars), version: RECAP_VERSION };
}

/**
 * Business context drafted from the user's onboarding answers.
 *
 * [FR-RTA-014] The benchmark silently writes first-person business context on
 * the user's behalf and presents it as theirs. Here the output is explicitly a
 * draft: it is stored with `context_is_draft = true` and excluded from the
 * assistant until the user confirms it.
 */
export const CONTEXT_DRAFT_VERSION = "assistant/context_draft.v1";

const CONTEXT_DRAFT = `
Draft a two-sentence description of what this person's business does, for use as
background context by a meeting assistant.

Write it in the third person, as a draft for them to review and edit. Do not
write it as though they wrote it themselves.

Their answers:
- Role: {{role}}
- Company: {{company}}
- What the company does: {{company_does}}
- Recurring meeting topics: {{topics}}
`.trim();

export function contextDraftPrompt(vars: Vars): { text: string; version: string } {
  return { text: render(CONTEXT_DRAFT, vars), version: CONTEXT_DRAFT_VERSION };
}

export function languageName(code: string): string {
  return code === "he" ? "Hebrew" : "English";
}
