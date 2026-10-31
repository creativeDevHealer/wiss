import { GUEST_STEPS, memberStepForGuestIndex } from "./onboarding-steps";
import { encodeAttribution, parseEncodedAttribution } from "./growth/attribution";

/**
 * A visitor's onboarding answers, before there is an account to save them to.
 *
 * Kept in sessionStorage (this tab, gone when it closes) so a reload or the
 * Google / SMS sign-up round trip resumes at the same step with the same
 * answers. When sessionStorage is unavailable (blocked, private-mode quirks,
 * a throwing accessor) the draft lives in memory for as long as the page
 * does, and the flow says so — nothing is silently lost.
 *
 * What the draft deliberately never holds: a phone number, a plan or trial
 * choice, or any claim of being registered. Those exist only on the server,
 * for a real account. Every read is sanitised like hostile input: the value
 * round-trips through the browser.
 *
 * Pure apart from the storage handle it is given, so the tests drive it with
 * fakes (including one that throws).
 */

export const ONBOARDING_DRAFT_KEY = "wiss.onboarding.draft";
/** A draft older than this is a different visit: start over. */
export const DRAFT_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export type ConnectIntent = "" | "google_calendar" | "microsoft" | "zoom";

export interface GuestAnswers {
  display_name: string;
  role_key: string;
  role_other: string;
  join_mode: "all" | "none";
  recipients: "owner_only" | "owner_and_organiser" | "all_participants";
  deliver_email: boolean;
  deliver_whatsapp: boolean;
  company_description: string;
  attribution: string;
  attribution_other: string;
  /** The calendar the visitor asked to connect — done after sign-up. */
  connect_intent: ConnectIntent;
}

export interface GuestDraft {
  /** Index into GUEST_STEPS. */
  step: number;
  answers: GuestAnswers;
  savedAt: number;
  /**
   * [growth] A random id for this onboarding run, so its funnel milestone is
   * counted once however often the page reloads. Not a person-level id: a
   * new tab is a new run.
   */
  flowId?: string;
  /** [growth] The first-touch campaign labels (encoded Attribution), never a person's data. */
  attr?: string;
}

export const EMPTY_GUEST_ANSWERS: GuestAnswers = {
  display_name: "",
  role_key: "",
  role_other: "",
  join_mode: "all",
  recipients: "all_participants",
  deliver_email: true,
  deliver_whatsapp: false,
  company_description: "",
  attribution: "",
  attribution_other: "",
  connect_intent: "",
};

const TEXT_LIMITS: Partial<Record<keyof GuestAnswers, number>> = {
  display_name: 120,
  role_key: 40,
  role_other: 120,
  company_description: 2000,
  attribution: 120,
  attribution_other: 120,
};

const RECIPIENTS = ["owner_only", "owner_and_organiser", "all_participants"] as const;
const INTENTS: readonly ConnectIntent[] = ["", "google_calendar", "microsoft", "zoom"];

/** Keeps only known keys of the right type, within limits. Never throws. */
export function sanitizeGuestAnswers(raw: unknown): GuestAnswers {
  const o = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const out: GuestAnswers = { ...EMPTY_GUEST_ANSWERS };
  for (const [key, limit] of Object.entries(TEXT_LIMITS) as [keyof GuestAnswers, number][]) {
    if (typeof o[key] === "string") (out as unknown as Record<string, unknown>)[key] = (o[key] as string).slice(0, limit);
  }
  if (o.join_mode === "all" || o.join_mode === "none") out.join_mode = o.join_mode;
  if (typeof o.recipients === "string" && (RECIPIENTS as readonly string[]).includes(o.recipients)) {
    out.recipients = o.recipients as GuestAnswers["recipients"];
  }
  if (typeof o.deliver_email === "boolean") out.deliver_email = o.deliver_email;
  if (typeof o.deliver_whatsapp === "boolean") out.deliver_whatsapp = o.deliver_whatsapp;
  if (typeof o.connect_intent === "string" && INTENTS.includes(o.connect_intent as ConnectIntent)) {
    out.connect_intent = o.connect_intent as ConnectIntent;
  }
  return out;
}

/** Parses a stored draft; anything malformed, unknown or stale reads as none. */
export function parseDraft(raw: string | null, now: number = Date.now()): GuestDraft | null {
  if (!raw) return null;
  let o: unknown;
  try {
    o = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!o || typeof o !== "object") return null;
  const d = o as Record<string, unknown>;
  if (d.v !== 1) return null;
  const savedAt = typeof d.savedAt === "number" ? d.savedAt : NaN;
  if (!Number.isFinite(savedAt) || now - savedAt > DRAFT_MAX_AGE_MS || savedAt - now > 60_000) return null;
  const step = typeof d.step === "number" && Number.isInteger(d.step) ? d.step : 0;
  const flowId = cleanFlowId(d.flowId);
  const attr = typeof d.attr === "string" && d.attr.length <= 2048 ? encodeAttribution(parseEncodedAttribution(d.attr)) : null;
  return {
    step: Math.min(Math.max(step, 0), GUEST_STEPS.length - 1),
    answers: sanitizeGuestAnswers(d.answers),
    savedAt,
    ...(flowId ? { flowId } : {}),
    ...(attr ? { attr } : {}),
  };
}

export function cleanFlowId(raw: unknown): string | null {
  return typeof raw === "string" && /^[a-z0-9-]{8,64}$/.test(raw) ? raw : null;
}

export function serializeDraft(draft: GuestDraft): string {
  const flowId = cleanFlowId(draft.flowId);
  return JSON.stringify({
    v: 1,
    step: draft.step,
    answers: sanitizeGuestAnswers(draft.answers),
    savedAt: draft.savedAt,
    ...(flowId ? { flowId } : {}),
    ...(draft.attr ? { attr: encodeAttribution(parseEncodedAttribution(draft.attr)) } : {}),
  });
}

/** The subset of Storage the store uses — sessionStorage in the browser, a fake in tests. */
export interface DraftStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/**
 * Reads and writes the draft, falling back to memory when the storage throws.
 * `persistent` says which one is in use, so the page can tell the visitor
 * that a reload or a Google round trip would lose the answers.
 */
export class DraftStore {
  private memory: string | null = null;
  persistent: boolean;

  constructor(private storage: DraftStorage | null) {
    this.persistent = !!storage && probe(storage);
  }

  read(now: number = Date.now()): GuestDraft | null {
    let raw: string | null = this.memory;
    if (this.persistent) {
      try {
        raw = this.storage!.getItem(ONBOARDING_DRAFT_KEY);
      } catch {
        this.persistent = false;
      }
    }
    return parseDraft(raw, now);
  }

  write(draft: GuestDraft): void {
    // The run's id and first-touch labels outlive every answer write: the
    // flow persists {step, answers} only, and must not drop them.
    const prev = draft.flowId && draft.attr ? null : this.read();
    const value = serializeDraft({
      ...draft,
      flowId: draft.flowId ?? prev?.flowId,
      attr: draft.attr ?? prev?.attr,
    });
    this.memory = value;
    if (!this.persistent) return;
    try {
      this.storage!.setItem(ONBOARDING_DRAFT_KEY, value);
    } catch {
      // Quota, a revoked permission: keep going on the in-memory copy.
      this.persistent = false;
    }
  }

  clear(): void {
    this.memory = null;
    try {
      this.storage?.removeItem(ONBOARDING_DRAFT_KEY);
    } catch {
      /* nothing stored, nothing to remove */
    }
  }
}

function probe(storage: DraftStorage): boolean {
  try {
    const key = `${ONBOARDING_DRAFT_KEY}.probe`;
    storage.setItem(key, "1");
    storage.removeItem(key);
    return true;
  } catch {
    return false;
  }
}

/** sessionStorage if the page can touch it at all, else none (memory only). */
export function browserDraftStorage(): DraftStorage | null {
  try {
    return typeof window !== "undefined" ? window.sessionStorage : null;
  } catch {
    return null;
  }
}

/**
 * What a signed-up visitor's draft becomes on the server: the answers in the
 * shape PUT /onboarding/progress keeps, marked as coming from a guest so the
 * paywall knows the delivery choice and the calendar connection still have
 * to be applied, and WhatsApp still has to be verified (whatsapp_saved false).
 */
export function draftToServer(draft: GuestDraft): {
  step: number;
  answers: Record<string, string | boolean>;
  attr?: string;
} {
  const a = sanitizeGuestAnswers(draft.answers);
  return {
    step: memberStepForGuestIndex(draft.step),
    answers: { ...a, whatsapp_saved: false, from_guest: true },
    // [growth] First-touch labels for the new account's signup row only.
    ...(draft.attr ? { attr: draft.attr } : {}),
  };
}
