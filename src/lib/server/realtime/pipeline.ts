import "server-only";
import { assistantObjective } from "@/lib/assistant-defaults";
import { withUser } from "../db";
import { problem, ProblemError } from "../problem";
import { assertSessionOwner } from "../sessions";
import { nameKey } from "../participants";
import { readPlan } from "../quota";
import { llm } from "../adapters/llm";
import { embeddings, toVector } from "../adapters/embeddings";
import { denseFloor } from "../retrieval";
import { env } from "../env";
import { RECAP_SCHEMA, SUGGESTION_SCHEMA, languageName, recapPrompt } from "../prompts";
import type { Principal } from "../auth";
import { formatClock } from "@/lib/format";
import { currentSpeakingMs, publish, runtime, type SessionRuntime } from "./hub";
import {
  TRIGGERS,
  TRIGGER_DESCRIPTION,
  HELP_INTENT_DESCRIPTION,
  type HelpIntent,
  TRIGGER_SCHEMA,
  classifyPrompt,
  describeMeetingType,
  describeStyle,
  generatePrompt,
  type Trigger,
} from "./prompts";

/**
 * The live assistant's trigger pipeline. §12.2–§12.5
 *
 *   window → gates → classifier (stage 1) → generation (stage 2) → dedupe → emit
 *
 * Two stages because one is unaffordable: the previous endpoint ran the full
 * generation prompt on every client poll. The classifier is a small model at
 * temperature 0 returning one label for the last ~90 s; generation runs only
 * when it fires and the rate limit allows. Precision matters more than
 * recall — a missed objection is invisible, a spurious suggestion is an
 * interruption.
 *
 * Every limit that must hold across instances (the cadence cap, the cooldown,
 * the ten-minute dedupe) is read from app.suggestions, not from memory. The
 * hub's per-instance state carries only what is genuinely ephemeral: mute,
 * the owner's speaking time, and whether a generation is already running.
 */

export const LIVE_STATUSES = ["scheduled", "dispatching", "joining", "waiting_room", "capturing"] as const;
export const MEETING_TYPES = [
  "general",
  "sales",
  "interviewee",
  "interviewer",
  "negotiation",
  "support",
  "team",
  "custom",
] as const;
export const STYLES = ["professional", "warm", "assertive", "empathetic"] as const;

/** §12.2: the rolling window a suggestion sees. */
const WINDOW_MS = 90_000;
/** §12.4 cooldown between unprompted suggestions, regardless of trigger density. */
const COOLDOWN_SECONDS = 45;
/** §12.4 dedupe threshold and horizon. */
const DEDUPE_SIMILARITY = 0.9;
/** §12.4: nobody reads while talking. */
const SPEAKING_SUPPRESS_MS = 8_000;
/** Bounds classifier spend when a client posts more often than it should. */
const CLASSIFY_MIN_INTERVAL_MS = 5_000;
/** The classifier's own share of the §12.3 budget. */
const CLASSIFY_BUDGET_MS = 1_500;
/** An explicit "help me now" waits a little longer than an unprompted one. */
const HELP_NOW_BUDGET_MS = 8_000;

export interface Segment {
  start_ms: number;
  end_ms: number;
  text: string;
  speaker?: string | null;
}

export interface Entitlements {
  assistant: boolean;
  live_interim: boolean;
  kb: boolean;
}

export function entitlementsFrom(features: Record<string, boolean> | null | undefined): Entitlements {
  const f = features ?? {};
  return {
    assistant: !!f.assistant,
    live_interim: !!f.live_interim,
    // C6 calls it "kb"; "knowledge_base" is the older spelling (0037 keeps both).
    kb: !!(f.kb || f.knowledge_base),
  };
}

/** The profile as the prompts see it: drafts already removed. [FR-RTA-014] */
export interface EffectiveProfile {
  meetingType: string;
  customMeetingType: string;
  businessContext: string;
  objective: string;
  style: string;
  /** Some drafted context exists and is being left out until confirmed. */
  draftsExcluded: boolean;
}

export interface GenerationContext {
  workspaceId: string;
  userName: string;
  company: string;
  profile: EffectiveProfile;
  entitled: Entitlements;
}

export interface AssistantContext extends GenerationContext {
  session: {
    id: string;
    workspace_id: string;
    status: string;
    source: string;
    language: string;
    title: string;
    assistant_enabled: boolean;
    /** Still 'capturing', but the bot has left: the recording is being saved. */
    saving_recording: boolean;
  };
  canWrite: boolean;
  /** C2: sessions.assistant_override, validated. */
  override: { meeting_type?: string; objective?: string; style?: string };
  cadence: number;
  profileVersion: string;
}

interface ProfileRow {
  meeting_type: string;
  custom_meeting_type: string | null;
  business_context: string;
  context_is_draft: boolean;
  objective: string;
  objective_is_draft: boolean;
  style: string;
  max_suggestions_per_5min: number;
  updated_at: Date | string | null;
}

function sanitizeOverride(raw: unknown): AssistantContext["override"] {
  if (!raw || typeof raw !== "object") return {};
  const o = raw as Record<string, unknown>;
  const out: AssistantContext["override"] = {};
  if (typeof o.meeting_type === "string" && (MEETING_TYPES as readonly string[]).includes(o.meeting_type)) {
    out.meeting_type = o.meeting_type;
  }
  if (typeof o.objective === "string" && o.objective.trim()) out.objective = o.objective.trim().slice(0, 2000);
  if (typeof o.style === "string" && (STYLES as readonly string[]).includes(o.style)) out.style = o.style;
  return out;
}

function effectiveProfile(p: ProfileRow | null, override: AssistantContext["override"]): EffectiveProfile {
  const meetingType = override.meeting_type ?? p?.meeting_type ?? "general";
  return {
    meetingType,
    // A per-meeting override names a type, never a custom description.
    customMeetingType: override.meeting_type ? "" : (p?.custom_meeting_type ?? ""),
    businessContext: p && !p.context_is_draft ? p.business_context : "",
    // An objective typed at dispatch is the user's own words, never a draft.
    objective: override.objective ?? (p && !p.objective_is_draft ? p.objective : ""),
    style: override.style ?? p?.style ?? "professional",
    draftsExcluded: !!(p?.context_is_draft || p?.objective_is_draft),
  };
}

async function readProfileAndUser(db: import("../db").Db, userId: string) {
  const profile = await db.maybe<ProfileRow>(
    `select meeting_type, custom_meeting_type, business_context, context_is_draft, objective,
            objective_is_draft, style, max_suggestions_per_5min, updated_at
       from app.assistant_profiles where user_id = $1`,
    [userId],
  );
  // C4 columns read through to_jsonb, so this keeps working on a database
  // where the account migration has not landed.
  const user = await db.maybe<{ display_name: string; company_name: string | null; company_description: string | null }>(
    `select display_name,
            to_jsonb(u)->>'company_name' as company_name,
            to_jsonb(u)->>'company_description' as company_description
       from app.users u where id = $1`,
    [userId],
  );
  const company = [user?.company_name, user?.company_description].filter((v) => v && v.trim()).join(" — ");
  return { profile, userName: user?.display_name || "the user", company: company || "(not provided)" };
}

/**
 * Everything one assistant call needs, read as the caller so RLS decides
 * reachability. A session the caller cannot read is a 404 here, exactly as it
 * is everywhere else. Ownership is required in addition to RLS: sharing a
 * meeting or administering its workspace never grants its private assistant.
 */
export async function loadContext(principal: Principal, sessionId: string): Promise<AssistantContext> {
  return withUser(principal.userId, async (db) => {
    const s = await db.maybe<{
      id: string;
      workspace_id: string;
      owner_user_id: string;
      status: string;
      source: string;
      language: string;
      title: string;
      assistant_enabled: boolean;
      saving_recording: boolean;
      override: unknown;
      can_write: boolean;
      features: Record<string, boolean> | null;
    }>(
      `select s.id, s.workspace_id, s.owner_user_id, s.status::text as status, s.source::text as source,
              s.language::text as language, s.title, s.assistant_enabled,
              (s.status = 'capturing' and (s.provider_completed_at is not null or s.leave_requested_at is not null))
                as saving_recording,
              to_jsonb(s)->'assistant_override' as override,
              s.id in (select app.writable_session_ids()) as can_write,
              (select pl.features from app.workspaces w
                 join app.plans pl on pl.code = w.plan_code
                where w.id = s.workspace_id) as features
         from app.sessions s where s.id = $1`,
      [sessionId],
    );
    if (!s) throw problem.notFound("session");
    // Readable (the row came back under this user's RLS) but not theirs: the
    // assistant is the owner's, and it says so. A 404 here read as "couldn't
    // find this meeting" to a teammate signed in on another account.
    if (s.owner_user_id !== principal.userId) {
      throw new ProblemError("forbidden", "The live assistant opens only for the meeting's owner.", { code: "not_owner" });
    }
    const features = s.features ?? (await readPlan(db, principal.planCode)).features;
    const { profile, userName, company } = await readProfileAndUser(db, principal.userId);
    const override = sanitizeOverride(s.override);
    return {
      workspaceId: s.workspace_id,
      userName,
      company,
      profile: effectiveProfile(profile, override),
      entitled: entitlementsFrom(features),
      session: {
        id: s.id,
        workspace_id: s.workspace_id,
        status: s.status,
        source: s.source,
        language: s.language,
        title: s.title,
        assistant_enabled: s.assistant_enabled,
        saving_recording: s.saving_recording === true,
      },
      canWrite: s.can_write,
      override,
      cadence: profile?.max_suggestions_per_5min ?? 3,
      profileVersion: profile?.updated_at ? new Date(profile.updated_at).toISOString() : "",
    };
  });
}

export function isLive(status: string): boolean {
  return (LIVE_STATUSES as readonly string[]).includes(status);
}

/** The checks every assistant action shares. */
export function assertUsable(ctx: AssistantContext, options: { requireEnabled: boolean }): void {
  if (!ctx.canWrite) {
    throw problem.forbidden("Only the meeting's owner can use its private assistant.");
  }
  if (!ctx.entitled.assistant) throw problem.planRequired("assistant");
  if (!isLive(ctx.session.status)) {
    throw problem.conflict("The meeting is no longer live.", { code: "session_not_live", status: ctx.session.status });
  }
  if (options.requireEnabled && !ctx.session.assistant_enabled) {
    throw problem.conflict("The assistant is switched off for this meeting.", { code: "assistant_disabled" });
  }
}

/** What the SSE `ready` event and GET /sessions/:id/assistant both report. */
export function describeContext(ctx: AssistantContext, muted: boolean) {
  return {
    session_id: ctx.session.id,
    title: ctx.session.title,
    status: ctx.session.status,
    source: ctx.session.source,
    live: isLive(ctx.session.status),
    saving_recording: ctx.session.saving_recording,
    assistant_enabled: ctx.session.assistant_enabled,
    can_write: ctx.canWrite,
    entitled: ctx.entitled,
    cadence: ctx.cadence,
    muted,
    profile_version: ctx.profileVersion,
    profile: {
      meeting_type: ctx.profile.meetingType,
      custom_meeting_type: ctx.profile.customMeetingType,
      style: ctx.profile.style,
      has_objective: !!ctx.profile.objective,
      drafts_excluded: ctx.profile.draftsExcluded,
    },
    override: ctx.override,
    // FR-RTA-010: stated by the server too, so no client can omit it.
    private: true,
    budget_ms: env.assistantBudgetMs,
  };
}

// ---------------------------------------------------------------------------
// Windows and small pure helpers (exported for tests)
// ---------------------------------------------------------------------------

/** Accepts `segments` (the §12.1 shape) or a legacy "[m:ss] text" window string. */
export function parseSegments(value: unknown, legacyWindow?: unknown): Segment[] {
  if (Array.isArray(value)) {
    return value.slice(-400).flatMap((raw) => {
      if (!raw || typeof raw !== "object") return [];
      const o = raw as Record<string, unknown>;
      const text = typeof o.text === "string" ? o.text.slice(0, 1000) : "";
      const start = Number(o.start_ms);
      const end = Number(o.end_ms ?? o.start_ms);
      if (!text.trim() || !Number.isFinite(start)) return [];
      return [
        {
          start_ms: Math.max(0, Math.round(start)),
          end_ms: Math.max(0, Math.round(Number.isFinite(end) ? end : start)),
          text,
          speaker: typeof o.speaker === "string" ? o.speaker.slice(0, 60) : null,
        },
      ];
    });
  }
  if (typeof legacyWindow === "string") {
    return legacyWindow
      .split("\n")
      .slice(-400)
      .flatMap((line) => {
        const m = line.match(/^\[(\d+):(\d{2})\]\s*(.*)$/);
        if (m) {
          const ms = (Number(m[1]) * 60 + Number(m[2])) * 1000;
          return m[3].trim() ? [{ start_ms: ms, end_ms: ms, text: m[3].trim(), speaker: null }] : [];
        }
        return line.trim() ? [{ start_ms: 0, end_ms: 0, text: line.trim(), speaker: null }] : [];
      });
  }
  return [];
}

export interface Window {
  text: string;
  startMs: number;
  endMs: number;
}

/**
 * The last `windowMs` of conversation, as "[m:ss] Speaker: text" lines.
 *
 * The transcript names the user like everyone else, and nothing in it says
 * which of those names is the person being advised — so the assistant could
 * answer a question the user had just asked, or suggest a reply to their own
 * words. `you` is that person's name: their lines are marked "(you)", and the
 * prompts say what the mark means.
 */
export function windowText(segments: Segment[], windowMs = WINDOW_MS, maxChars = 6000, you?: string | null): Window {
  const clean = segments.filter((s) => s.text.trim()).sort((a, b) => a.start_ms - b.start_ms);
  if (!clean.length) return { text: "", startMs: 0, endMs: 0 };
  const endMs = Math.max(...clean.map((s) => Math.max(s.end_ms, s.start_ms)));
  const within = clean.filter((s) => Math.max(s.end_ms, s.start_ms) >= endMs - windowMs);
  const youKey = you ? nameKey(you) : "";
  const text = within
    .map((s) => {
      const speaker = s.speaker?.trim();
      const label = speaker && youKey && nameKey(speaker) === youKey ? `${speaker} (you)` : speaker;
      return `[${formatClock(s.start_ms)}] ${label ? `${label}: ` : ""}${s.text.trim()}`;
    })
    .join("\n")
    .slice(-maxChars);
  return { text, startMs: within[0].start_ms, endMs };
}

export function cosine(a: number[], b: number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

/** FR-RTA-006: at most two sentences, readable at a glance. */
export function clampSentences(text: string, max = 2, maxChars = 240): string {
  const clean = text.replace(/\s+/g, " ").trim();
  const sentences = clean.split(/(?<=[.!?؟…]["'״”)]?)\s+/);
  let out = sentences.slice(0, max).join(" ").trim();
  if (out.length > maxChars) out = `${out.slice(0, maxChars - 1).replace(/\s+\S*$/, "")}…`;
  return out;
}

/**
 * Stage 1 under USE_STUB_PROVIDERS: deterministic rules standing in for the
 * classifier, so the whole pipeline — gates, generation, dedupe, emit — runs
 * in tests without a model. The real path never reaches this.
 */
export function heuristicTrigger(window: string): Trigger | null {
  const lines = window
    .split("\n")
    .map((l) => l.replace(/^\[[^\]]*\]\s*/, "").trim())
    .filter(Boolean);
  const recent = lines.slice(-3).join(" ");
  const last = lines.at(-1) ?? "";
  if (/מחיר|תמחור|עלות|תקציב|הנחה|price|pricing|cost|budget|discount|₪/i.test(recent)) return "pricing_raised";
  if (/[?؟]\s*$/.test(last)) return "direct_question";
  if (/יקר מדי|לא בטוח|לא משוכנע|לא מתאים לנו|too expensive|not sure|not convinced|doesn'?t fit/i.test(recent)) {
    return "objection";
  }
  if (/מתחר|competitor|alternative/i.test(recent)) return "competitor_named";
  if (/איך מתקדמים|מתי אפשר להתחיל|חוזה|next step|how do we start|contract/i.test(recent)) return "buying_signal";
  if (/בעיה|מתסכל|קשה לנו|לא עובד|problem|frustrat|struggl/i.test(recent)) return "pain_point";
  return null;
}

const LATE = Symbol("late");

/** §12.3: resolves LATE when the budget runs out; the work is abandoned, never delivered late. */
async function withinBudget<T>(ms: number, work: Promise<T>): Promise<T | typeof LATE> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<typeof LATE>((resolve) => {
    timer = setTimeout(() => resolve(LATE), ms);
  });
  // The provider call keeps running until its own timeout; its result is
  // dropped. Swallow its eventual rejection so it is not reported unhandled.
  work.catch(() => {});
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// Stages
// ---------------------------------------------------------------------------

async function classify(ctx: GenerationContext, window: Window): Promise<Trigger | null> {
  if (env.useStubProviders) return heuristicTrigger(window.text);
  const { text } = classifyPrompt({
    user_name: ctx.userName,
    meeting_type: describeMeetingType(ctx.profile.meetingType, ctx.profile.customMeetingType),
    window_seconds: Math.round(WINDOW_MS / 1000),
    window: window.text,
  });
  const result = await withinBudget(
    CLASSIFY_BUDGET_MS,
    llm().structured<{ trigger: string }>([{ role: "user", content: text }], TRIGGER_SCHEMA, {
      model: env.llmTriggerModel,
      temperature: 0,
    }),
  );
  if (result === LATE) return null;
  const label = result.value?.trigger;
  return (TRIGGERS as readonly string[]).includes(label) ? (label as Trigger) : null;
}

const EMPTY_KB = { knowledge: "", documents: [] as { id: string; filename: string }[] };

/**
 * FR-RTA-021/022: the workspace's reference documents nearest the window.
 * Retrieval runs as the caller: RLS on app.embeddings and the workspace
 * predicate inside search_embeddings() both apply (§5.2), so a suggestion can
 * only ever draw on this workspace's documents. FR-RTA-024
 */
async function retrieveKnowledge(principal: Principal, workspaceId: string, text: string) {
  const [vector] = await embeddings().embed([text.slice(-2000)]);
  const all = await withUser(principal.userId, (db) =>
    db.query<{ source_id: string; content: string; filename: string; distance: number }>(
      `select e.source_id, e.content, d.filename, e.distance
         from app.search_embeddings($1, '{}'::char(26)[], $2::vector, 12) e
         join app.kb_documents d on d.id = e.source_id
        where e.source = 'kb_chunk'
        order by e.distance
        limit 4`,
      [workspaceId, toVector(vector)],
    ),
  );
  // The same relevance floor chat retrieval applies (knowledgeChunks): the
  // top-4 with no floor injected whatever the workspace had uploaded, however
  // unrelated, and invited wrong source_document attributions.
  const floor = denseFloor(embeddings().name);
  const hits = { rows: all.rows.filter((h) => 1 - h.distance >= floor) };
  if (!hits.rows.length) return EMPTY_KB;
  return {
    knowledge:
      "Reference documents — use a fact only as they state it:\n" +
      hits.rows.map((h) => `[doc: ${h.filename}] ${h.content.slice(0, 600)}`).join("\n"),
    documents: [...new Map(hits.rows.map((h) => [h.source_id, { id: h.source_id, filename: h.filename }])).values()],
  };
}

interface SuggestionValue {
  should_suggest: boolean;
  trigger: string;
  text: string;
  rationale: string;
  source_document: string | null;
}

type Produced =
  | {
      kind: "ok";
      text: string;
      rationale: string;
      trigger: Trigger | "manual";
      document: { id: string; filename: string } | null;
      latencyMs: number;
    }
  | { kind: "over_budget" | "nothing" };

/** Stage 2: retrieval + generation, inside one budget. §12.3 */
async function produce(
  principal: Principal,
  ctx: GenerationContext,
  opts: {
    trigger: Trigger | "manual";
    window: Window;
    force: boolean;
    recent: string[];
    budgetMs: number;
    /** What to tell the model happened, where the trigger alone does not say it (help-now's intent). */
    description?: string;
  },
): Promise<Produced> {
  const started = Date.now();
  const work = (async () => {
    const kb = ctx.entitled.kb
      ? await retrieveKnowledge(principal, ctx.workspaceId, opts.window.text).catch((err) => {
          // A suggestion without its KB is still produced; the drop is logged
          // so a broken embeddings setup is visible to the operator.
          console.warn("[live] kb retrieval failed", { workspace: ctx.workspaceId, err: err instanceof Error ? err.message : String(err) });
          return EMPTY_KB;
        })
      : EMPTY_KB;
    const { text } = generatePrompt(
      {
        user_name: ctx.userName,
        meeting_type: describeMeetingType(ctx.profile.meetingType, ctx.profile.customMeetingType),
        business_context: ctx.profile.businessContext || "(not provided)",
        company: ctx.company,
        objective: assistantObjective(ctx.profile.objective),
        style: describeStyle(ctx.profile.style),
        knowledge: kb.knowledge,
        trigger_description: opts.description ?? TRIGGER_DESCRIPTION[opts.trigger],
        recent: opts.recent.length ? opts.recent.map((r) => `- ${r}`).join("\n") : "(none)",
        window_seconds: Math.round(WINDOW_MS / 1000),
        window: opts.window.text,
      },
      opts.force,
    );
    const result = await llm().structured<SuggestionValue>([{ role: "user", content: text }], SUGGESTION_SCHEMA, {
      model: env.llmSuggestModel ?? env.llmTriggerModel,
      temperature: 0.2,
    });
    return { value: result.value, documents: kb.documents };
  })();

  const outcome = await withinBudget(opts.budgetMs, work);
  if (outcome === LATE) return { kind: "over_budget" };
  const v = outcome.value;
  if (!v?.should_suggest || !v.text?.trim()) return { kind: "nothing" };
  // Only a document that was actually retrieved can be named as a source.
  const document = outcome.documents.find((d) => d.filename === v.source_document) ?? null;
  return {
    kind: "ok",
    text: clampSentences(v.text, 2),
    rationale: (v.rationale ?? "").replace(/\s+/g, " ").trim().slice(0, 240),
    // The classifier decided this was the moment; its label is the one shown.
    trigger: opts.force ? "manual" : opts.trigger,
    document,
    latencyMs: Date.now() - started,
  };
}

/** §12.4 dedupe: a near-copy of anything said in the last ten minutes is dropped. */
async function isDuplicate(candidate: string, recent: string[]): Promise<boolean> {
  if (!recent.length) return false;
  const norm = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();
  if (recent.some((r) => norm(r) === norm(candidate))) return true;
  try {
    const [c, ...others] = await embeddings().embed([candidate, ...recent]);
    return others.some((o) => cosine(c, o) > DEDUPE_SIMILARITY);
  } catch {
    // No embeddings, no semantic dedupe; the exact check above still ran.
    return false;
  }
}

interface CadenceState {
  recentCount: number;
  sinceLastSeconds: number | null;
  recent: string[];
}

/** The cadence cap, cooldown and dedupe horizon, from the table every instance shares. */
async function cadenceState(principal: Principal, sessionId: string): Promise<CadenceState> {
  const row = await withUser(principal.userId, (db) =>
    db.one<{ recent_count: number; since_last: number | null; recent: string[] | null }>(
      `select count(*) filter (where trigger <> 'manual'
                                 and shown_at > now() - interval '5 minutes')::int as recent_count,
              extract(epoch from now() - max(shown_at) filter (where trigger <> 'manual'))::float8 as since_last,
              array_agg(text order by shown_at desc)
                filter (where shown_at > now() - interval '10 minutes') as recent
         from app.suggestions where session_id = $1`,
      [sessionId],
    ),
  );
  return {
    recentCount: row.recent_count,
    sinceLastSeconds: row.since_last === null ? null : Number(row.since_last),
    recent: (row.recent ?? []).slice(0, 8),
  };
}

export interface SuggestionPayload {
  id: string;
  trigger: string;
  text: string;
  rationale: string;
  source_document: string | null;
  latency_ms: number;
  window: [number, number];
  shown_at: string;
}

function toInt(n: number): number {
  return Math.max(0, Math.min(2_000_000_000, Math.round(n)));
}

async function persist(
  principal: Principal,
  ctx: AssistantContext,
  produced: Extract<Produced, { kind: "ok" }>,
  window: Window,
): Promise<SuggestionPayload> {
  const row = await withUser(principal.userId, (db) =>
    db.one<{ id: string; shown_at: Date }>(
      `insert into app.suggestions
         (session_id, workspace_id, trigger, text, rationale, kb_document_id,
          window_start_ms, window_end_ms, latency_ms)
       values ($1,$2,$3::app.trigger_kind,$4,$5,$6,$7,$8,$9)
       returning id, shown_at`,
      [
        ctx.session.id,
        ctx.session.workspace_id,
        produced.trigger,
        produced.text,
        produced.rationale,
        produced.document?.id ?? null,
        toInt(window.startMs),
        toInt(window.endMs),
        produced.latencyMs,
      ],
    ),
  );
  const payload: SuggestionPayload = {
    id: row.id,
    trigger: produced.trigger,
    text: produced.text,
    rationale: produced.rationale,
    source_document: produced.document?.filename ?? null,
    latency_ms: produced.latencyMs,
    window: [toInt(window.startMs), toInt(window.endMs)],
    shown_at: new Date(row.shown_at).toISOString(),
  };
  publish(ctx.session.id, { type: "suggestion", id: row.id, data: { ...payload } });
  return payload;
}

/** Relays newly seen segments as `final` events, so a second tab stays in step. */
function relayFinals(sessionId: string, segments: Segment[], rt: SessionRuntime): void {
  const fresh = segments.filter((s) => s.end_ms > rt.lastFinalEndMs).slice(-20);
  for (const s of fresh) {
    publish(sessionId, {
      type: "final",
      data: { speaker: s.speaker ?? null, text: s.text, start_ms: s.start_ms, end_ms: s.end_ms },
    });
  }
  if (fresh.length) rt.lastFinalEndMs = Math.max(rt.lastFinalEndMs, ...fresh.map((s) => s.end_ms));
}

// ---------------------------------------------------------------------------
// Client → server messages. §12.1
// ---------------------------------------------------------------------------

export type WindowOutcome = { fired: true; suggestion: SuggestionPayload } | { fired: false; reason: string };

/**
 * `window`: the latest transcript, and the owner's speaking time. Most calls
 * end at a gate or at the classifier's "none"; that is the design, not a
 * failure.
 */
export async function handleWindow(
  principal: Principal,
  sessionId: string,
  input: { segments: Segment[]; speakingMs?: number; muted?: boolean },
): Promise<WindowOutcome> {
  const ctx = await loadContext(principal, sessionId);
  assertUsable(ctx, { requireEnabled: true });

  const rt = runtime(sessionId);
  if (typeof input.speakingMs === "number" && Number.isFinite(input.speakingMs)) {
    rt.speakingMs = Math.max(0, input.speakingMs);
    rt.speakingReportedAt = Date.now();
  }
  relayFinals(sessionId, input.segments, rt);

  // Muted: generation stops entirely; the transcript keeps flowing. FR-RTA-008
  if (input.muted || rt.muted) return { fired: false, reason: "muted" };
  if (ctx.cadence <= 0) return { fired: false, reason: "manual_only" };
  if (currentSpeakingMs(rt) > SPEAKING_SUPPRESS_MS) return { fired: false, reason: "user_speaking" };
  if (rt.generating) return { fired: false, reason: "busy" };
  if (Date.now() - rt.lastClassifiedAt < CLASSIFY_MIN_INTERVAL_MS) return { fired: false, reason: "throttled" };

  const window = windowText(input.segments, undefined, undefined, ctx.userName);
  if (!window.text) return { fired: false, reason: "empty" };

  // The rate limit is checked before the classifier, not after it: the same
  // rule as §12.2, and a classifier call saved whenever the answer is no anyway.
  const cadence = await cadenceState(principal, sessionId);
  if (cadence.recentCount >= ctx.cadence) return { fired: false, reason: "cadence_limit" };
  if (cadence.sinceLastSeconds !== null && cadence.sinceLastSeconds < COOLDOWN_SECONDS) {
    return { fired: false, reason: "cooldown" };
  }

  rt.lastClassifiedAt = Date.now();
  rt.generating = true;
  try {
    const trigger = await classify(ctx, window);
    if (!trigger) return { fired: false, reason: "no_trigger" };
    const produced = await produce(principal, ctx, {
      trigger,
      window,
      force: false,
      recent: cadence.recent,
      budgetMs: env.assistantBudgetMs,
    });
    if (produced.kind !== "ok") return { fired: false, reason: produced.kind };
    if (await isDuplicate(produced.text, cadence.recent)) return { fired: false, reason: "duplicate" };
    return { fired: true, suggestion: await persist(principal, ctx, produced, window) };
  } catch (err) {
    console.error("[assistant] window failed", err instanceof Error ? err.message : err);
    return { fired: false, reason: "unavailable" };
  } finally {
    rt.generating = false;
  }
}

/**
 * `help_now` (FR-RTA-003): past the cap, the cooldown, the speaking rule and
 * the classifier — the user asked. It still works while muted: mute silences
 * unprompted suggestions, not the button.
 */
export async function handleHelpNow(
  principal: Principal,
  sessionId: string,
  input: { segments: Segment[]; intent?: HelpIntent },
): Promise<WindowOutcome> {
  const ctx = await loadContext(principal, sessionId);
  assertUsable(ctx, { requireEnabled: true });
  const window = windowText(input.segments, undefined, undefined, ctx.userName);
  if (!window.text) return { fired: false, reason: "empty" };
  const cadence = await cadenceState(principal, sessionId);
  const produced = await produce(principal, ctx, {
    trigger: "manual",
    window,
    force: true,
    recent: cadence.recent,
    budgetMs: HELP_NOW_BUDGET_MS,
    description: HELP_INTENT_DESCRIPTION[input.intent ?? "answer"],
  });
  if (produced.kind !== "ok") return { fired: false, reason: produced.kind };
  return { fired: true, suggestion: await persist(principal, ctx, produced, window) };
}

/** `summarise_now` (FR-RTA-004), gated on `live_interim`. */
export async function handleInterim(
  principal: Principal,
  sessionId: string,
  input: { segments: Segment[] },
): Promise<{ points: string[]; as_of_ms: number }> {
  const ctx = await loadContext(principal, sessionId);
  if (!ctx.canWrite) {
    throw problem.forbidden("Only the meeting's owner can use its private assistant.");
  }
  if (!ctx.entitled.live_interim) throw problem.planRequired("live_interim");
  if (!isLive(ctx.session.status)) {
    throw problem.conflict("The meeting is no longer live.", { code: "session_not_live", status: ctx.session.status });
  }
  const all = windowText(input.segments, Number.POSITIVE_INFINITY, 8000, ctx.userName);
  if (!all.text) return { points: [], as_of_ms: 0 };
  const { text } = recapPrompt({
    user_name: ctx.userName,
    language: languageName(ctx.session.language),
    window: all.text,
  });
  const result = await llm().structured<{ points: string[] }>([{ role: "user", content: text }], RECAP_SCHEMA, {
    model: env.llmSuggestModel ?? env.llmTriggerModel,
    temperature: 0,
  });
  const points = (result.value.points ?? []).filter((p) => typeof p === "string" && p.trim()).slice(0, 6);
  publish(sessionId, { type: "interim_summary", data: { points, text: points.join("\n"), as_of_ms: all.endMs } });
  return { points, as_of_ms: all.endMs };
}

/** `feedback` (FR-RTA-009): only the assistant's owner can rate its suggestions. */
export async function handleFeedback(principal: Principal, sessionId: string, id: string, value: 1 | -1) {
  await assertWritable(principal, sessionId);
  const row = await withUser(principal.userId, (db) =>
    db.maybe("update app.suggestions set feedback = $3 where id = $1 and session_id = $2 returning id", [
      id,
      sessionId,
      value,
    ]),
  );
  if (!row) throw problem.notFound("suggestion");
  return { ok: true };
}

async function assertWritable(principal: Principal, sessionId: string) {
  const row = await withUser(principal.userId, (db) =>
    db.maybe<{ writable: boolean; owner_user_id: string }>(
      "select owner_user_id, id in (select app.writable_session_ids()) as writable from app.sessions where id = $1",
      [sessionId],
    ),
  );
  if (!row) throw problem.notFound("session");
  assertSessionOwner(row, principal.userId);
  if (!row.writable) throw problem.forbidden("Only the meeting's owner can do this.");
}

/** `mute_suggestions` (FR-RTA-008): the panel stays open, generation stops. */
export async function handleMute(principal: Principal, sessionId: string, on: boolean) {
  await assertWritable(principal, sessionId);
  runtime(sessionId).muted = on;
  publish(sessionId, { type: "state", data: { muted: on } });
  return { muted: on };
}

/** `speaking`: the owner's mic has been active this long. §12.4 */
export async function handleSpeaking(principal: Principal, sessionId: string, ms: number) {
  await assertWritable(principal, sessionId);
  const rt = runtime(sessionId);
  rt.speakingMs = Math.max(0, Math.min(ms, 3_600_000));
  rt.speakingReportedAt = Date.now();
  return { speaking_ms: rt.speakingMs };
}

// ---------------------------------------------------------------------------
// FR-RTA-011: the configuration screen's "try it" — the real generation stage
// over a fixed sample conversation for the chosen meeting type. Nothing is
// persisted and nothing is sent anywhere.
// ---------------------------------------------------------------------------
const SAMPLE_WINDOWS: Record<string, string> = {
  general: "[0:05] דנה: אז מה הצעד הבא מבחינתכם?\n[0:12] אבי: עוד לא החלטנו, יש כמה כיוונים על השולחן.",
  sales:
    "[0:10] לקוחה: זה נשמע טוב, אבל המחיר גבוה ממה שתכננו לתקציב השנה.\n[0:18] לקוחה: יש לכם גמישות כלשהי?",
  interviewee: "[0:07] מראיינת: ספר לי על פרויקט שבו משהו השתבש, ואיך התמודדת?",
  interviewer:
    "[0:09] מועמד: בתפקיד הקודם הובלתי צוות של חמישה אנשים והעברנו מערכת שלמה לענן.\n[0:20] מועמד: זה היה פרויקט מורכב.",
  negotiation:
    "[0:06] צד שני: אנחנו לא יכולים להתחייב לשנתיים, מקסימום לשנה.\n[0:15] צד שני: ובתנאי שהמחיר נשאר קבוע?",
  support: "[0:04] לקוח: זו כבר הפעם השלישית שאני פונה על אותה תקלה, וזה ממש מתסכל.\n[0:11] לקוח: מה אתם מתכוונים לעשות?",
  team: "[0:08] נועה: הפיצ'ר לא יהיה מוכן לסוף הספרינט, יש תלות בצוות אחר.\n[0:16] עומר: אז מה עושים עם מועד ההשקה?",
};

export async function previewSuggestion(
  principal: Principal,
  input: {
    meetingType: string;
    customMeetingType: string;
    style: string;
    objective: string;
    businessContext: string;
  },
) {
  const setup = await withUser(principal.userId, async (db) => {
    const plan = await readPlan(db, principal.planCode);
    const { userName, company } = await readProfileAndUser(db, principal.userId);
    return { entitled: entitlementsFrom(plan.features), userName, company };
  });
  if (!setup.entitled.assistant) throw problem.planRequired("assistant");

  const sample = SAMPLE_WINDOWS[input.meetingType] ?? SAMPLE_WINDOWS.general;
  const window: Window = { text: sample, startMs: 0, endMs: 20_000 };
  const ctx: GenerationContext = {
    workspaceId: principal.workspaceId,
    userName: setup.userName,
    company: setup.company,
    entitled: setup.entitled,
    profile: {
      meetingType: input.meetingType,
      customMeetingType: input.customMeetingType,
      // The client sends drafted fields as "" — drafts never reach a prompt,
      // including this one. [FR-RTA-014]
      businessContext: input.businessContext,
      objective: input.objective,
      style: input.style,
      draftsExcluded: false,
    },
  };
  const trigger = env.useStubProviders ? (heuristicTrigger(sample) ?? "manual") : "manual";
  const produced = await produce(principal, ctx, {
    trigger,
    window,
    force: true,
    recent: [],
    budgetMs: 12_000,
  });
  if (produced.kind !== "ok") return { produced: false, reason: produced.kind, sample };
  return {
    produced: true,
    sample,
    trigger: produced.trigger,
    text: produced.text,
    rationale: produced.rationale,
    source_document: produced.document?.filename ?? null,
    latency_ms: produced.latencyMs,
  };
}
