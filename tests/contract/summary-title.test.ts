/**
 * Contract: a meeting without a title is named by its summary.
 *
 * Runs the understand.summarise handler against recorded OpenAI completions
 * and a scripted database. The summary call asks for suggested_title beside
 * the summary (in `required`, as strict mode demands); the name lands only on
 * an empty or blank title, through a statement that carries the guard itself,
 * so a name the user or the calendar gave is never replaced; and the ready
 * notice carries the new name. A title that is missing, off-schema or junk
 * never costs the summary: no repair, no llm_invalid_output — the summary is
 * stored and the meeting stays untitled.
 */
// Configuration before the modules read it — must stay the first import.
import "./env/summary-title";
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Pool } from "pg";
import { understandHandlers } from "../../src/lib/server/workers/understand";
import { cleanTitle, SUGGESTED_TITLE_MAX, type ExtractedAction } from "../../src/lib/server/understand";
import { QUEUES, type JobRow } from "../../src/lib/server/jobs";
import { fixture, jsonBody, withFetch, type RecordedCall } from "./harness";

const ENDPOINT = "https://api.openai.com/v1/chat/completions";
const SESSION = "01H00000000000000000000001";
const WORKSPACE = "01H00000000000000000000002";
const OWNER = "01H00000000000000000000003";
const RUN = "01H00000000000000000000005";
const SUMMARY = "01H00000000000000000000006";
/** The suggested_title in chat-completion-summary.json. */
const NAME = "הצעת מחיר ללקוח מחיפה";

const UTTERANCES = [
  { id: "01J9ZK3M4N5P6Q7R8S9T0V1W2A", seq: 1, speaker_label: "S1", speaker: "דנה", start_ms: 0, text: "בואו נסגור היום את הצעת המחיר ללקוח מחיפה." },
  { id: "01J9ZK3M4N5P6Q7R8S9T0V1W2B", seq: 2, speaker_label: "S2", speaker: "יוסי", start_ms: 4200, text: "אני מציע לתת עשרה אחוז הנחה אם הם חותמים על שנתיים." },
  { id: "01J9ZK3M4N5P6Q7R8S9T0V1W2C", seq: 3, speaker_label: "S1", speaker: "דנה", start_ms: 9800, text: "מסכימה. אני אשלח את ההצעה המעודכנת עד יום חמישי." },
  { id: "01J9ZK3M4N5P6Q7R8S9T0V1W2D", seq: 4, speaker_label: "S2", speaker: "יוסי", start_ms: 15100, text: "עוד לא ברור אם הם צריכים גם הדרכה לצוות שלהם." },
];
const PARTICIPANTS = [
  { id: "01H00000000000000000000007", display_name: "דנה", speaker_label: "S1" },
  { id: "01H00000000000000000000008", display_name: "יוסי", speaker_label: "S2" },
];

interface Completion {
  choices: { message: { content: string } }[];
}

/** The recorded summary completion, with its JSON content changed by `edit`. */
function summaryCompletion(edit: (content: Record<string, unknown>) => void = () => {}): Completion {
  const recorded = fixture<Completion>("openai", "chat-completion-summary");
  const [choice] = recorded.choices;
  const content = JSON.parse(choice.message.content) as Record<string, unknown>;
  edit(content);
  return { ...recorded, choices: [{ ...choice, message: { ...choice.message, content: JSON.stringify(content) } }] };
}

interface Outcome {
  result: Record<string, unknown>;
  /** The session's title once the handler returned. */
  title: string;
  /** The parameters of every title statement that ran. */
  titleWrites: unknown[][];
  summariesStored: number;
  runStatus: string[];
  /** The bodies of the in-app notifications written. */
  notices: string[];
  /** The summary requests sent to the provider (not the action-item ones). */
  summaryCalls: RecordedCall[];
  actionWrites: unknown[][];
}

/** Runs understand.summarise over the four-line Hebrew meeting, starting from `title`. */
async function summariseMeeting(
  title: string,
  completion: Completion,
  options: { actions?: ExtractedAction[]; handledSources?: string[]; assertParallel?: boolean } = {},
): Promise<Outcome> {
  const pools = (globalThis as typeof globalThis & { __wissPools: { api: Pool | null; service: Pool | null } }).__wissPools;
  const original = { ...pools };
  const unexpected: string[] = [];
  const state = { title };
  const seen = { titleWrites: [] as unknown[][], actionWrites: [] as unknown[][], summariesStored: 0, runStatus: [] as string[], notices: [] as string[] };
  const summaryCalls: RecordedCall[] = [];
  let validationWrites = 0;

  function answer(sql: string, params: readonly unknown[]): unknown[] {
    if (sql.includes("insert into app.sli_samples")) validationWrites++;
    if (/^(begin|commit|rollback)/i.test(sql) || sql.includes("set_config")) return [];
    if (sql.includes("to_jsonb(s) -> 'assistant_override'")) {
      assert.deepEqual(params, [SESSION]);
      return [{
        id: SESSION, workspace_id: WORKSPACE, owner_user_id: OWNER, title: state.title, language: "he",
        status: "summarising", duration_seconds: 540, started_at: new Date("2026-09-24T09:00:00Z"),
        override: null, prefs: null, meeting_type: null,
      }];
    }
    if (sql.includes("from app.utterances u")) return UTTERANCES;
    if (sql.includes("select id, display_name, speaker_label from app.participants")) return PARTICIPANTS;
    if (sql.includes("insert into app.summary_runs")) return [{ id: RUN }];
    if (sql.includes("update app.summary_runs")) {
      seen.runStatus.push(params[2] as string);
      return [];
    }
    if (sql.includes("insert into app.sli_samples")) return [];
    if (sql.includes("coalesce(max(version), 0) + 1")) return [{ version: 1 }];
    if (sql.includes("insert into app.summaries")) {
      seen.summariesStored++;
      return [{ id: SUMMARY }];
    }
    if (sql.includes("insert into app.action_items")) {
      assert.deepEqual(params.slice(0, 2), [SESSION, WORKSPACE]);
      seen.actionWrites.push([...params]);
      return [];
    }
    if (sql.includes("select source_utterance_id from app.action_items")) {
      return (options.handledSources ?? []).map((id) => ({ source_utterance_id: id }));
    }
    // Replacing the generated action items, and the assignee notices.
    if (sql.includes("app.action_items")) return [];
    if (sql.includes("set summary_stale = false")) return [];
    if (sql.includes("set title")) {
      // The guard is the statement's own, so a rename that lands mid-run still wins.
      assert.match(sql, /where id = \$1 and workspace_id = \$2 and coalesce\(title, ''\) !~ '\[\^\[:space:\]\]'/);
      assert.deepEqual(params.slice(0, 2), [SESSION, WORKSPACE]);
      seen.titleWrites.push([...params]);
      if (state.title.trim() !== "") return [];
      state.title = params[2] as string;
      return [{ title: state.title }];
    }
    if (sql.includes("app.primary_summary_id($1) as id")) return [{ id: SUMMARY }];
    if (sql.includes("set status = $3")) return [{ id: SESSION, workspace_id: WORKSPACE, title: state.title, status: "ready" }];
    if (sql.includes("insert into jobs.queue")) return [{ id: 1 }];
    if (sql.includes("as deleted")) return [{ deleted: false, prefs: null }];
    if (sql.includes("insert into app.notifications")) {
      seen.notices.push(params[4] as string);
      return [{ id: "01H00000000000000000000009" }];
    }
    // Delivery is not this file's subject: to it, the meeting reads as gone.
    if (sql.includes("deliveries_paused_at")) return [];
    throw new Error(`Unexpected query: ${sql}`);
  }

  const pool = {
    async connect() {
      return {
        async query(sql: string, params: readonly unknown[] = []) {
          try {
            const rows = answer(sql, params);
            return { rows, rowCount: rows.length };
          } catch (err) {
            unexpected.push(sql);
            throw err;
          }
        },
        release() {},
      };
    },
  } as unknown as Pool;
  pools.api = pools.service = pool;

  try {
    return await withFetch(
      [
        {
          method: "POST",
          url: ENDPOINT,
          response: (call) => {
            const name = jsonBody<{ response_format: { json_schema: { name: string } } }>(call).response_format.json_schema.name;
            if (name === "meeting_summary") {
              summaryCalls.push(call);
              return { json: completion, delayMs: options.assertParallel ? 30 : undefined };
            }
            if (options.assertParallel) assert.equal(validationWrites, 0, "actions start before the summary response is validated");
            if (options.actions) {
              const recorded = fixture<Completion>("openai", "chat-completion-action-items");
              return { json: {
                ...recorded,
                choices: [{ message: { content: JSON.stringify({ action_items: options.actions }) } }],
              } };
            }
            return { json: fixture("openai", "chat-completion-action-items") };
          },
        },
      ],
      async () => {
        const job: JobRow = { id: 1, queue: QUEUES.summarise, payload: { session_id: SESSION }, idempotency_key: "test", attempts: 1, max_attempts: 3 };
        const result = (await understandHandlers[QUEUES.summarise].run(job.payload, job)) as Record<string, unknown>;
        return { result, title: state.title, ...seen, summaryCalls };
      },
    );
  } finally {
    Object.assign(pools, original);
    assert.deepEqual(unexpected, []);
  }
}

function action(text: string, source = UTTERANCES[2].id): ExtractedAction {
  return { text, source_utterance_id: source, owner_participant_id: null, owner_confidence: null, due_date: null };
}

test("several commitments in one transcript utterance are all persisted", async () => {
  const out = await summariseMeeting("בדיקה", summaryCompletion(), {
    actions: [action("להכין את הצעת המחיר"), action("לבדוק את הטופס בנייד")],
  });
  assert.deepEqual(out.actionWrites.map((p) => p[2]), ["להכין את הצעת המחיר", "לבדוק את הטופס בנייד"]);
});

test("a repeated model task is inserted once without dropping another task from that utterance", async () => {
  const out = await summariseMeeting("בדיקה", summaryCompletion(), {
    actions: [action("להכין הצעה"), action("  להכין   הצעה  "), action("לבדוק טופס")],
  });
  assert.deepEqual(out.actionWrites.map((p) => p[2]), ["להכין הצעה", "לבדוק טופס"]);
});

test("regeneration still protects user-handled utterances while retaining new commitments elsewhere", async () => {
  const out = await summariseMeeting("בדיקה", summaryCompletion(), {
    handledSources: [UTTERANCES[2].id],
    actions: [action("להכין הצעה"), action("לבדוק טופס"), action("לשלוח סיכום", UTTERANCES[0].id)],
  });
  assert.deepEqual(out.actionWrites.map((p) => p[2]), ["לשלוח סיכום"]);
});

/** The summary request's schema and prompt, as the provider received them. */
function summaryRequest(call: RecordedCall) {
  const body = jsonBody<{
    messages: { content: string }[];
    response_format: { json_schema: { strict: boolean; schema: { required: string[]; properties: Record<string, unknown> } } };
  }>(call);
  return { prompt: body.messages.map((m) => m.content).join("\n"), format: body.response_format.json_schema };
}

for (const [label, empty] of [["an empty", ""], ["a blank", "  \t "]] as const) {
  test(`a meeting with ${label} title is named from its summary, and the ready notice carries the name`, async () => {
    const out = await summariseMeeting(empty, summaryCompletion());

    // Asked for with every summary: strict mode wants it in `required`.
    assert.equal(out.summaryCalls.length, 1);
    const { prompt, format } = summaryRequest(out.summaryCalls[0]);
    assert.equal(format.strict, true);
    assert.ok(format.schema.required.includes("suggested_title"));
    assert.deepEqual(format.schema.properties.suggested_title, { type: "string" });
    assert.match(prompt, /"suggested_title": 3 to 8 words in Hebrew/);
    assert.match(prompt, /\nMeeting title: Meeting\n/, "an untitled meeting's prompt shows the placeholder");

    assert.equal(out.summariesStored, 1);
    assert.deepEqual(out.runStatus, ["done"]);
    assert.deepEqual(out.titleWrites, [[SESSION, WORKSPACE, NAME]]);
    assert.equal(out.title, NAME);
    assert.deepEqual(out.notices, [NAME], "session.ready names the meeting by its new title");
    assert.equal(out.result.named, true);
    assert.equal(out.result.version, 1);
  });
}

test("a title the user or the calendar gave is never replaced by the suggestion", async () => {
  for (const given of ["Weekly sync with the Haifa team", "סנכרון שבועי"]) {
    const out = await summariseMeeting(given, summaryCompletion());

    assert.match(summaryRequest(out.summaryCalls[0]).prompt, new RegExp(`\\nMeeting title: ${given}\\n`));
    assert.equal(out.summariesStored, 1);
    assert.deepEqual(out.runStatus, ["done"]);
    assert.equal(out.title, given, given);
    assert.equal(out.titleWrites.length, 1, "the guarded statement ran and matched nothing");
    assert.deepEqual(out.notices, [given]);
    assert.equal(out.result.named, false);
  }
});

test("a missing, off-schema or junk suggested title never costs the summary, and the meeting stays untitled", async () => {
  const cases: [string, (content: Record<string, unknown>) => void][] = [
    ["missing", (c) => delete c.suggested_title],
    ["null", (c) => (c.suggested_title = null)],
    ["a number", (c) => (c.suggested_title = 42)],
    ["an object", (c) => (c.suggested_title = { he: NAME })],
    ["blank", (c) => (c.suggested_title = "  \n\t ")],
    ["only quotes", (c) => (c.suggested_title = '""')],
    ["only punctuation", (c) => (c.suggested_title = " . ")],
    ["only direction marks", (c) => (c.suggested_title = "‏‎‏")],
  ];
  for (const [label, edit] of cases) {
    const out = await summariseMeeting("", summaryCompletion(edit));

    assert.equal(out.summaryCalls.length, 1, `${label}: accepted as it came, with no repair`);
    assert.equal(out.summariesStored, 1, `${label}: the summary is stored`);
    assert.deepEqual(out.runStatus, ["done"], `${label}: not llm_invalid_output`);
    assert.deepEqual(out.titleWrites, [], `${label}: nothing to name the meeting with`);
    assert.equal(out.title, "", label);
    assert.deepEqual(out.notices, [""], label);
    assert.equal(out.result.named, false, label);
    assert.equal(out.result.version, 1, label);
  }
});

test("a decorated or over-long suggestion is cleaned before it becomes the title", async () => {
  const long = `${"סקירה מקיפה של הצעת המחיר ".repeat(8)}ללקוח מחיפה.`;
  const out = await summariseMeeting("", summaryCompletion((c) => (c.suggested_title = `"${long}"`)));

  assert.equal(out.summariesStored, 1);
  assert.ok(out.title.length > 0 && out.title.length <= SUGGESTED_TITLE_MAX, `length ${out.title.length}`);
  assert.ok(long.startsWith(out.title), "cut at a word boundary, from the start");
  assert.doesNotMatch(out.title, /^["“]|["”.\s]$/);
  assert.deepEqual(out.notices, [out.title]);
});

test("cleanTitle makes a suggestion fit to be a meeting's name, or refuses it", () => {
  assert.equal(cleanTitle("  סקירת תקציב רבעונית  "), "סקירת תקציב רבעונית");
  assert.equal(cleanTitle("Budget\n\treview"), "Budget review");
  // A wrapping pair the prompt asked the model not to add.
  assert.equal(cleanTitle('"Q3 pricing review"'), "Q3 pricing review");
  assert.equal(cleanTitle("“סקירת תקציב”"), "סקירת תקציב");
  assert.equal(cleanTitle("״סקירת תקציב״"), "סקירת תקציב");
  // Quotes of its own stay, and so does an acronym's gershayim.
  assert.equal(cleanTitle('"Project X" kickoff'), '"Project X" kickoff');
  assert.equal(cleanTitle("תיאום מול צה״ל"), "תיאום מול צה״ל");
  // A closing full stop, and the invisible direction marks Hebrew text carries.
  assert.equal(cleanTitle("Budget review."), "Budget review");
  assert.equal(cleanTitle("‏סקירת תקציב‏"), "סקירת תקציב");

  const words = cleanTitle("planning ".repeat(40));
  assert.ok(words && words.length <= SUGGESTED_TITLE_MAX && !words.endsWith(" "));
  assert.equal(cleanTitle("x".repeat(300)), "x".repeat(SUGGESTED_TITLE_MAX));
  // Cut by character, never through one.
  assert.equal(Array.from(cleanTitle("😀".repeat(200)) ?? "").length, SUGGESTED_TITLE_MAX);

  for (const junk of [undefined, null, 42, {}, ["a title"], "", "   ", '""', ".", "‏"]) {
    assert.equal(cleanTitle(junk), null, JSON.stringify(junk));
  }
});


test("summary and actions start together, and are stored only after both validate", async () => {
  const out = await summariseMeeting("בדיקה", summaryCompletion(), { assertParallel: true });
  assert.equal(out.summariesStored, 1);
  assert.ok(out.actionWrites.length > 0);
  assert.ok(out.runStatus.includes("done"));
});
