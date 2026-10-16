/**
 * The meeting workspace's data: the shape GET /sessions/:id returns, the
 * client model it maps onto, and the labels the workspace shows. Pure.
 */
import type { SessionSource, SessionStatus } from "@/lib/types";
import { DEFAULT_LOCALE, type Locale } from "@/lib/i18n/config";
import { meetingsEn, meetingsHe } from "@/lib/i18n/dictionaries/areas/meetings";

// ---------------------------------------------------------------------------
// The wire (snake_case, §16.1)
// ---------------------------------------------------------------------------
export interface WireBlock {
  text: string;
  citations?: string[];
  person?: string;
}

export interface DetailPayload {
  session: {
    id: string;
    workspace_id: string;
    owner_user_id: string;
    title: string;
    source: string;
    platform: string | null;
    language: string;
    status: string;
    failure_code: string | null;
    scheduled_at: string | null;
    started_at: string | null;
    created_at: string;
    status_changed_at?: string;
    duration_seconds: number | null;
    has_video: boolean;
    summary_stale: boolean;
    diarized?: boolean | null;
    delayed_at?: string | null;
    transcript_provenance?: Record<string, unknown> | null;
    saving_recording?: boolean;
    folder_id: string | null;
    tags?: string[];
    is_favorite?: boolean;
    can_write?: boolean;
  };
  participants: {
    id: string;
    display_name: string;
    email: string | null;
    is_organiser: boolean;
    speaker_label: string | null;
    user_id: string | null;
  }[];
  summary: WireSummary | null;
  summary_versions: {
    id: string;
    version: number;
    template: string;
    length: string;
    generated_at: string;
    edited_at: string | null;
    adopted_at: string | null;
    is_primary: boolean;
  }[];
  summary_run: {
    id: string;
    status: "queued" | "running" | "done" | "failed";
    template: string;
    length: string;
    error_code: string | null;
    version: number | null;
    forced: boolean;
    created_at: string;
    finished_at: string | null;
    stalled: boolean;
  } | null;
  actions: {
    id: string;
    text: string;
    owner_participant_id: string | null;
    owner_confidence: number | null;
    due_date: string | null;
    status: string;
    source_utterance_id: string | null;
    created_by: string | null;
    prompt_version: string | null;
  }[];
  utterance_count: number;
  utterances?: {
    id: string;
    seq: number;
    speaker_label: string | null;
    participant_id: string | null;
    start_ms: number;
    end_ms: number;
    text: string;
    confidence: number | null;
    edited_at: string | null;
  }[];
  media_url: string | null;
  media_kind: "audio" | "video";
  can_download: boolean;
  /** What this reader sees (FR-MTG-005); absent from older servers, which meant everything. */
  view_level?: "summary" | "transcript" | "full";
}

export interface WireSummary {
  id: string;
  session_id?: string;
  version: number;
  template: string;
  length: string;
  overview: string;
  overview_citations: string[] | null;
  key_points: WireBlock[];
  decisions: WireBlock[];
  open_questions: WireBlock[];
  sections: Record<string, WireBlock[]> | null;
  generated_at: string;
  edited_at: string | null;
  adopted_at: string | null;
  is_primary?: boolean;
}

// ---------------------------------------------------------------------------
// The client model
// ---------------------------------------------------------------------------
export interface Block {
  text: string;
  citations: string[];
  person?: string;
}

export interface WsSummary {
  id: string;
  version: number;
  template: string;
  length: string;
  overview: Block;
  keyPoints: Block[];
  decisions: Block[];
  openQuestions: Block[];
  sections: Record<string, Block[]>;
  generatedAt: string;
  editedAt: string | null;
  adoptedAt: string | null;
}

export interface WsParticipant {
  id: string;
  displayName: string;
  email: string | null;
  speakerLabel: string | null;
  userId: string | null;
  color: string;
}

export interface WsUtterance {
  id: string;
  seq: number;
  speakerLabel: string | null;
  participantId: string | null;
  startMs: number;
  endMs: number;
  text: string;
  confidence: number | null;
  edited: boolean;
}

export interface WsAction {
  id: string;
  text: string;
  ownerParticipantId: string | null;
  dueDate: string | null;
  status: "open" | "done" | "dismissed";
  sourceUtteranceId: string | null;
  manual: boolean;
}

export interface Workspace {
  id: string;
  ownerUserId: string;
  title: string;
  source: SessionSource;
  platform: string | null;
  language: "he" | "en";
  status: SessionStatus | string;
  failureCode: string | null;
  /** Still 'capturing', but the bot is gone and the recording is being stored. */
  savingRecording: boolean;
  scheduledAt: string | null;
  startedAt: string;
  durationSeconds: number;
  hasVideo: boolean;
  summaryStale: boolean;
  folderId: string | null;
  tags: string[];
  favorite: boolean;
  canWrite: boolean;
  participants: WsParticipant[];
  utterances: WsUtterance[];
  utteranceCount: number;
  summary: WsSummary | null;
  versions: DetailPayload["summary_versions"];
  run: DetailPayload["summary_run"];
  actions: WsAction[];
  mediaKind: "audio" | "video";
  canDownload: boolean;
  /** "summary" or "transcript" when the owner shares less than all of it with this reader. */
  viewLevel: "summary" | "transcript" | "full";
  /** False when the recogniser could not separate speakers (FR-ASR-011); null before transcription. */
  diarized: boolean | null;
  /** Set when a stage passed its §5.3 hard ceiling — the session says so rather than appearing to hang (NFR-010). */
  delayedAt: string | null;
  /** "bot" when the transcript of record is the meeting bot's own, because no recording arrived (§8.2). */
  transcriptSource: "asr" | "bot" | null;
}

/** A palette so a speaker keeps one colour across the transcript. */
/**
 * Speaker identity colours, assigned in this order. The order is the
 * colour-blind safety: every neighbouring pair separates under deuteranopia,
 * protanopia and tritanopia on the light and the dark surface (validated with
 * the dataviz palette checks: worst adjacent CVD ΔE 14.1, normal-vision 20.3).
 */
export const SPEAKER_COLOURS = ["#2563eb", "#db2777", "#d97706", "#0891b2", "#7c3aed", "#16a34a"];

export function toBlock(b: WireBlock | null | undefined): Block {
  return { text: b?.text ?? "", citations: b?.citations ?? [], ...(b?.person ? { person: b.person } : {}) };
}

export function toSummary(s: WireSummary): WsSummary {
  return {
    id: s.id,
    version: s.version,
    template: s.template,
    length: s.length ?? "standard",
    overview: { text: s.overview, citations: s.overview_citations ?? [] },
    keyPoints: (s.key_points ?? []).map(toBlock),
    decisions: (s.decisions ?? []).map(toBlock),
    openQuestions: (s.open_questions ?? []).map(toBlock),
    sections: Object.fromEntries(Object.entries(s.sections ?? {}).map(([k, v]) => [k, (v ?? []).map(toBlock)])),
    generatedAt: s.generated_at,
    editedAt: s.edited_at,
    adoptedAt: s.adopted_at,
  };
}

export function toWorkspace(body: DetailPayload): Workspace {
  const s = body.session;
  return {
    id: s.id,
    ownerUserId: s.owner_user_id,
    title: s.title,
    source: s.source as SessionSource,
    platform: s.platform,
    language: s.language === "en" ? "en" : "he",
    status: s.status,
    failureCode: s.failure_code,
    savingRecording: !!s.saving_recording,
    scheduledAt: s.scheduled_at,
    startedAt: s.started_at ?? s.created_at,
    durationSeconds: s.duration_seconds ?? 0,
    hasVideo: s.has_video,
    summaryStale: s.summary_stale,
    folderId: s.folder_id ?? null,
    tags: s.tags ?? [],
    favorite: !!s.is_favorite,
    canWrite: s.can_write !== false,
    participants: body.participants.map((p, i) => ({
      id: p.id,
      displayName: p.display_name,
      email: p.email,
      speakerLabel: p.speaker_label,
      userId: p.user_id,
      color: SPEAKER_COLOURS[i % SPEAKER_COLOURS.length],
    })),
    utterances: (body.utterances ?? []).map((u) => ({
      id: u.id,
      seq: u.seq,
      speakerLabel: u.speaker_label,
      participantId: u.participant_id,
      startMs: u.start_ms,
      endMs: u.end_ms,
      text: u.text,
      confidence: u.confidence,
      edited: !!u.edited_at,
    })),
    utteranceCount: body.utterance_count ?? body.utterances?.length ?? 0,
    summary: body.summary ? toSummary(body.summary) : null,
    versions: body.summary_versions ?? [],
    run: body.summary_run,
    actions: body.actions.map((a) => ({
      id: a.id,
      text: a.text,
      ownerParticipantId: a.owner_participant_id,
      dueDate: a.due_date,
      status: (["open", "done", "dismissed"].includes(a.status) ? a.status : "open") as WsAction["status"],
      sourceUtteranceId: a.source_utterance_id,
      manual: a.prompt_version === "manual",
    })),
    mediaKind: body.media_kind ?? (s.has_video ? "video" : "audio"),
    canDownload: !!body.can_download,
    viewLevel: body.view_level ?? "full",
    diarized: s.diarized ?? null,
    delayedAt: s.delayed_at ?? null,
    // Pipeline writes source "asr" for the batch transcript and
    // "provider_transcript" when the bot's own segments became the record.
    transcriptSource:
      s.transcript_provenance?.source === "provider_transcript"
        ? "bot"
        : s.transcript_provenance?.source === "asr"
          ? "asr"
          : null,
  };
}

/** The participant an utterance belongs to: by id first, then by diarization label. */
export function speakerLookup(participants: WsParticipant[]) {
  const byId = new Map(participants.map((p) => [p.id, p]));
  const byLabel = new Map(participants.filter((p) => p.speakerLabel).map((p) => [p.speakerLabel as string, p]));
  return (u: Pick<WsUtterance, "participantId" | "speakerLabel">): WsParticipant | undefined =>
    (u.participantId ? byId.get(u.participantId) : undefined) ?? (u.speakerLabel ? byLabel.get(u.speakerLabel) : undefined);
}

// ---------------------------------------------------------------------------
// States and stages. C14
// ---------------------------------------------------------------------------
export const TERMINAL_STATUSES = ["ready", "failed", "cancelled", "deleted"];

/** Before the transcript exists: capture/upload, then transcription. */
export const PRE_TRANSCRIPT = ["scheduled", "dispatching", "joining", "waiting_room", "capturing", "captured", "transcribing"];

export type StageKey = "capture" | "transcribe" | "summarise";

/**
 * Where a session is in "upload → transcribing → summarising". The first
 * stage is named by how the meeting was captured.
 */
export function stageOf(status: string): { index: number; key: StageKey } | null {
  switch (status) {
    case "scheduled":
    case "dispatching":
    case "joining":
    case "waiting_room":
    case "capturing":
    case "captured":
      return { index: 0, key: "capture" };
    case "transcribing":
      return { index: 1, key: "transcribe" };
    case "transcribed":
    case "summarising":
      return { index: 2, key: "summarise" };
    default:
      return null;
  }
}

// ---------------------------------------------------------------------------
// Labels keyed by a code off the wire. C22: the words are in the meetings
// dictionary; these read it directly so an unknown code falls back to itself
// (or to nothing) instead of rendering a raw dictionary key.
// ---------------------------------------------------------------------------
type LabelGroup = "stage" | "statusDetail" | "template" | "length" | "section" | "runError";
const MTG = { he: meetingsHe, en: meetingsEn } as const;

function labelOf(group: LabelGroup, key: string, locale: Locale): string | undefined {
  return ((MTG[locale] ?? MTG.he)[group] as Readonly<Record<string, string>>)[key];
}

export function captureStageLabel(source: string, locale: Locale = DEFAULT_LOCALE): string {
  return labelOf("stage", source === "upload" ? "upload" : source === "bot" ? "bot" : "record", locale)!;
}

/** The later stages' names: transcription, then summary. */
export function stageLabel(key: "transcribe" | "summarise", locale: Locale = DEFAULT_LOCALE): string {
  return labelOf("stage", key, locale)!;
}

/** One sentence on what is happening now, for each non-terminal status. */
export function statusDetail(status: string, locale: Locale = DEFAULT_LOCALE): string | undefined {
  return labelOf("statusDetail", status, locale);
}

// ---------------------------------------------------------------------------
// Summary labels. FR-SUM-005, FR-SUM-007
// ---------------------------------------------------------------------------
export function templateLabel(template: string, locale: Locale = DEFAULT_LOCALE): string {
  return labelOf("template", template, locale) ?? template;
}

export function lengthLabel(length: string, locale: Locale = DEFAULT_LOCALE): string {
  return labelOf("length", length, locale) ?? length;
}

export function sectionLabel(section: string, locale: Locale = DEFAULT_LOCALE): string {
  return labelOf("section", section, locale) ?? section;
}

/** The order a template's sections read in, where the stored object has no order of its own. */
export const SECTION_ORDER: Record<string, string[]> = {
  sales: ["objections", "next_steps"],
  interview: ["strengths", "concerns", "follow_up_questions"],
  one_to_one: ["feedback", "commitments"],
  standup: ["per_person", "blockers"],
  support: ["issue", "resolution", "follow_ups"],
};

export function orderedSections(template: string, sections: Record<string, Block[]>): [string, Block[]][] {
  const order = SECTION_ORDER[template] ?? [];
  const keys = [...order.filter((k) => k in sections), ...Object.keys(sections).filter((k) => !order.includes(k))];
  return keys.map((k) => [k, sections[k] ?? []]);
}

/** Why a summary run failed, for the codes that have a specific explanation. */
export function runErrorLabel(code: string | null | undefined, locale: Locale = DEFAULT_LOCALE): string | undefined {
  return code ? labelOf("runError", code, locale) : undefined;
}
