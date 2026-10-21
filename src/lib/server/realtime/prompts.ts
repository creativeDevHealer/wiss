import "server-only";
import { FORCE_RULE, render, type Vars } from "../prompts";

/**
 * The live assistant's two prompts. §12.2
 *
 * Stage 1 classifies; stage 2 generates, and runs only when stage 1 fired and
 * the rate limit allows. Versioned like every prompt (§10.1): a suggestion row
 * is attributable to the prompt that produced it.
 *
 * The generation template keeps the markers the deterministic LLM stub keys on
 * ("Recent conversation …:", "[doc: …]", the help-now rule), so the stub
 * exercises this path end to end rather than a parallel one.
 */

export const TRIGGERS = [
  "objection",
  "direct_question",
  "buying_signal",
  "pain_point",
  "stall",
  "competitor_named",
  "pricing_raised",
] as const;

export type Trigger = (typeof TRIGGERS)[number];

export const TRIGGER_CLASSIFY_VERSION = "assistant/trigger_classify.v4";
// v9: the transcript marks the user's own lines "(you)", and both prompts say so.
export const LIVE_SUGGEST_VERSION = "assistant/suggest.v10";

export const TRIGGER_SCHEMA = {
  name: "assistant_trigger",
  schema: {
    type: "object",
    required: ["trigger"],
    additionalProperties: false,
    properties: {
      trigger: { type: "string", enum: [...TRIGGERS, "none"] },
    },
  },
} as const;

export const TRIGGER_DESCRIPTION: Record<Trigger | "manual", string> = {
  objection: "The other side raised an objection or pushed back.",
  direct_question: "Someone asked the user a question that is waiting for an answer.",
  buying_signal: "The other side showed a buying signal — interest in moving forward, timing, or next steps.",
  pain_point: "The other side described a problem or frustration.",
  stall: "The conversation has stalled, is going in circles, or has gone quiet.",
  competitor_named: "A competitor or an alternative product was named.",
  pricing_raised: "Price, cost or budget came up.",
  manual: "The user asked for help right now.",
};

/**
 * What the user wanted when they asked for help now: something to say back,
 * or a question to put. The suggestion row's trigger is "manual" either way;
 * only what the generation prompt is told differs.
 */
export const HELP_INTENTS = ["answer", "ask"] as const;
export type HelpIntent = (typeof HELP_INTENTS)[number];

export const HELP_INTENT_DESCRIPTION: Record<HelpIntent, string> = {
  answer: TRIGGER_DESCRIPTION.manual,
  ask:
    "The user asked what to ask right now. Give one good question they can put to the other side next, " +
    "the kind that moves the conversation toward their objective — written as the question itself.",
};

const MEETING_TYPE_DESCRIPTION: Record<string, string> = {
  general: "a general meeting",
  sales: "a sales call — the user is selling",
  interviewee: "a job interview in which the user is the candidate",
  interviewer: "a job interview in which the user is interviewing a candidate",
  negotiation: "a negotiation",
  support: "a customer support or success call — the user is helping a customer",
  team: "an internal team meeting",
};

const STYLE_DESCRIPTION: Record<string, string> = {
  professional: "professional — concise, factual, businesslike",
  warm: "warm — friendly, open, builds trust",
  assertive: "assertive — direct and confident",
  empathetic: "empathetic — attentive, patient, acknowledges feelings first",
};

export function describeMeetingType(type: string, custom: string): string {
  if (type === "custom") return custom.trim() ? `a meeting the user describes as: ${custom.trim()}` : "a general meeting";
  return MEETING_TYPE_DESCRIPTION[type] ?? MEETING_TYPE_DESCRIPTION.general;
}

export function describeStyle(style: string): string {
  return STYLE_DESCRIPTION[style] ?? STYLE_DESCRIPTION.professional;
}

const CLASSIFY = `
You watch a live conversation on behalf of {{user_name}}, who is in {{meeting_type}}.

Decide whether the most recent part of the conversation below contains one of
these moments, from {{user_name}}'s point of view:

- objection: the other side pushes back, doubts, or says no
- direct_question: someone asks {{user_name}} something and is waiting for an answer
- buying_signal: the other side signals readiness — timing, next steps, "how do we start"
- pain_point: the other side describes a problem, frustration or cost they carry
- stall: the conversation is going in circles, drifting, or has gone quiet
- competitor_named: a competitor or alternative product is mentioned
- pricing_raised: price, cost, discount or budget comes up

Answer "none" unless one of them clearly applies to the last few lines. Most
windows are "none". A missed moment is invisible; a false one interrupts
someone mid-sentence, so when unsure, answer "none".

Lines marked "(you)" are {{user_name}} speaking; every other line is someone else.

Conversation (last {{window_seconds}} seconds, oldest first):
{{window}}
`.trim();

export function classifyPrompt(vars: Vars): { text: string; version: string } {
  return { text: render(CLASSIFY, vars), version: TRIGGER_CLASSIFY_VERSION };
}

const GENERATE = `
You are assisting {{user_name}} live, during a meeting in progress. Only
{{user_name}} sees your suggestion, on their own screen, while they are talking.
It is never sent into the meeting. It must be readable at a glance and usable
immediately.

Their context:
- Meeting: {{meeting_type}}
- What their business does: {{business_context}}
- Their company: {{company}}
- Their objective for this meeting: {{objective}}
- Preferred style: {{style}}

{{knowledge}}

What just happened: {{trigger_description}}

Already suggested in the last ten minutes — do not repeat these or restate them in other words:
{{recent}}

Rules:

- One idea, in at most two short sentences and under 30 words in total. A
  phrase they can say, not advice about what they might consider.
- Match the preferred style.
- Never invent a fact about their product, pricing or customers. If the answer
  needs a fact you were not given, suggest a question they can ask instead.
- When a fact comes from one of the reference documents above, set
  source_document to that document's name exactly as given; otherwise null.
- Set trigger to what prompted you.
- In the rationale, say in one sentence what in the conversation prompted this,
  quoting a few words of it. The user reads it to decide whether to trust you.
- Write in the language the conversation is in.
- If nothing genuinely useful can be said, set should_suggest to false.
{{force_rule}}

Lines marked "(you)" are {{user_name}} speaking. Never suggest a reply to their
own words: answer what the others said, or what they were asked.

Recent conversation (last {{window_seconds}} seconds):
{{window}}
`.trim();

export function generatePrompt(vars: Vars, force: boolean): { text: string; version: string } {
  return {
    text: render(GENERATE, { ...vars, force_rule: force ? FORCE_RULE : "" }),
    version: LIVE_SUGGEST_VERSION,
  };
}
