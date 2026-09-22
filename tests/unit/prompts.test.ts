import { test } from "node:test";
import assert from "node:assert/strict";
import * as prompts from "../../src/lib/server/prompts";

test("all summaries preserve speaker identity and uncertainty without inventing concrete commitments", () => {
  for (const template of prompts.SUMMARY_TEMPLATES) {
    const { text } = prompts.summaryPrompt(template, "standard", {
      language_name: "English", title: "TTT", duration: "3 minutes", participants: "Aiden Lee",
      transcript: '[utterance-1] Aiden Lee: Tomorrow, maybe Thursday.\n[utterance-2] Aiden Lee: I will do it. I promise.',
    });
    assert.match(text, /do not guess who the reader is/);
    assert.match(text, /If only one person speaks/);
    assert.match(text, /"maybe Thursday" is not a confirmed date/);
    assert.match(text, /does not establish what "it" is/);
    assert.match(text, /leave decisions and next steps empty/);
  }
});

test("render substitutes declared variables", () => {
  assert.equal(prompts.render("שלום {{name}}, {{n}} פגישות", { name: "דנה", n: 3 }), "שלום דנה, 3 פגישות");
});

test("render treats null and undefined as empty, not as the word", () => {
  assert.equal(prompts.render("[{{a}}][{{b}}]", { a: null, b: undefined }), "[][]");
});

test("render refuses an undeclared variable rather than leaving a hole", () => {
  assert.throws(() => prompts.render("{{missing}}", {}), /missing/);
});

test("every summary template is versioned, and renders only with its variables", () => {
  assert.ok(prompts.SUMMARY_TEMPLATES.length > 0);
  const length = "standard" as Parameters<typeof prompts.summaryPrompt>[1];
  for (const template of prompts.SUMMARY_TEMPLATES) {
    assert.ok(prompts.SUMMARY_PROMPT_VERSIONS[template], `${template} has a version`);
    // A template with variables cannot silently render without them.
    assert.throws(() => prompts.summaryPrompt(template, length, {}), /not supplied/);
  }
});

test("the prompt versions are the idempotency inputs of §17.3: non-empty strings", () => {
  for (const v of [prompts.ACTION_ITEMS_VERSION, prompts.SESSION_QA_VERSION, prompts.CROSS_QA_VERSION]) {
    assert.equal(typeof v, "string");
    assert.ok(v.length > 0);
  }
});
