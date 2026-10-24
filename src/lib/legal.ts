/**
 * Sub-processors and browser storage, as the code and this deployment's
 * configuration actually have them. NFR-041, NFR-043, NFR-044.
 *
 * Kept as data beside the code, so the privacy page cannot drift from what the
 * product does: an adapter added without a row here shows up in review. The
 * deployment facts — who hosts the app, in which region the database runs,
 * which bot and recogniser are configured — come from the server's
 * configuration (env.ts) through `DeploymentFacts`; nothing here guesses them.
 * Where a fact is not configured, the row says so rather than inventing one.
 *
 * The contractual side — a signed DPA with each provider, and a transfer
 * mechanism for data leaving Israel — is the operator's to put in place, and
 * the page says so rather than implying it is done.
 *
 * The descriptions are in the platform dictionary (C22): both lists take an
 * optional trailing locale and default to Hebrew. Names, keys and technical
 * kinds (IndexedDB, localStorage) are the same in every language.
 *
 * Client-safe: plain data and pure functions.
 */

import type { Locale } from "./i18n/config";
import { translate, type Vars } from "./i18n/translate";

export type SubProcessorCategory = "hosting" | "processor" | "integration";

export interface SubProcessor {
  key: string;
  name: string;
  role: string;
  data: string;
  /** Where it processes data. null = not configured for this deployment yet. */
  location: string | null;
  when: string;
  category: SubProcessorCategory;
  /** Used by this deployment as configured. The list names every provider the code can use. */
  active: boolean;
}

/** What the server knows about this deployment. Built from env.ts by the page. */
export interface DeploymentFacts {
  hostingProvider?: string | null;
  hostingRegion?: string | null;
  dataRegion?: string | null;
  /** SUBPROCESSOR_REGIONS: "vexa=EU (Germany),deepgram=US". */
  regions?: string | null;
  botProvider?: string | null;
  /** ATTENDEE_TRANSCRIPTION: what transcribes an Attendee meeting live. */
  botTranscription?: string | null;
  /** VEXA_API_URL: Vexa's hosted cloud, or a self-hosted deployment of the open core. */
  botApiUrl?: string | null;
  asrProvider?: string | null;
  asrFallbackProvider?: string | null;
  llmProvider?: string | null;
  whatsappProvider?: string | null;
  microsoftConfigured?: boolean;
}

/** "vexa=EU (Germany),deepgram=US" → key → location. */
export function parseRegions(raw: string | null | undefined): Map<string, string> {
  const out = new Map<string, string>();
  for (const part of (raw ?? "").split(",")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim().toLowerCase();
    const value = part.slice(idx + 1).trim();
    if (key && value) out.set(key, value);
  }
  return out;
}

/**
 * Where each provider processes data by default, per its public documentation
 * for the plans this product uses (a dictionary key under plat.legal).
 * SUBPROCESSOR_REGIONS overrides any of them for a deployment configured with a
 * different region.
 */
const DEFAULT_REGION: Record<string, "regionUs" | "regionUsIreland"> = {
  openai: "regionUs",
  deepgram: "regionUs",
  resend: "regionUs",
  meta: "regionUs",
  twilio: "regionUs",
  stripe: "regionUsIreland",
  google: "regionUs",
  zoom: "regionUs",
};

const lower = (v: string | null | undefined) => (v ?? "").toLowerCase();

/** A translator scoped to plat.legal. */
function legalT(locale: Locale) {
  return (key: string, vars?: Vars) => translate(locale, `plat.legal.${key}`, vars);
}

/** The complete list, the application's own host first. */
export function subprocessors(facts: DeploymentFacts, locale: Locale = "he"): SubProcessor[] {
  const tr = legalT(locale);
  const regions = parseRegions(facts.regions);
  const where = (key: string, fallback: string | null = DEFAULT_REGION[key] ? tr(DEFAULT_REGION[key]) : null) =>
    regions.get(key) ?? fallback;
  const asr = lower(facts.asrProvider);
  const fallback = lower(facts.asrFallbackProvider);
  const llm = lower(facts.llmProvider);
  const whatsapp = lower(facts.whatsappProvider) || "meta";
  // A self-hosted Vexa runs on the operator's own infrastructure: then it is
  // not a separate processor's location but the application's host.
  let vexaHost: string | null = null;
  try {
    vexaHost = facts.botApiUrl ? new URL(facts.botApiUrl).hostname : null;
  } catch {
    vexaHost = null;
  }
  const vexaSelfHosted = !!vexaHost && !/(^|\.)vexa\.ai$/.test(vexaHost);
  const vexaLocation =
    regions.get("vexa") ??
    (vexaSelfHosted
      ? facts.hostingRegion
        ? tr("selfHostedIn", { region: facts.hostingRegion })
        : tr("selfHosted")
      : null);

  return [
    {
      key: "hosting",
      name: facts.hostingProvider || tr("hosting.name"),
      role: tr("hosting.role"),
      data: tr("hosting.data"),
      location: facts.hostingRegion || regions.get("hosting") || null,
      when: tr("always"),
      category: "hosting",
      active: true,
    },
    {
      key: "supabase",
      name: "Supabase",
      role: tr("supabase.role"),
      data: tr("supabase.data"),
      location: facts.dataRegion || where("supabase", null),
      when: tr("always"),
      category: "processor",
      active: true,
    },
    {
      key: "vexa",
      name: vexaSelfHosted ? tr("vexa.selfHostedName") : "Vexa",
      role: tr("vexa.role"),
      data: tr("vexa.data"),
      location: vexaLocation,
      when: tr("vexa.when"),
      category: "processor",
      active: lower(facts.botProvider) === "vexa",
    },
    {
      key: "meetstream",
      name: "MeetStream.ai",
      role: tr("vexa.role"),
      data: tr("vexa.data"),
      location: where("meetstream", null),
      when: tr("vexa.when"),
      category: "processor",
      active: lower(facts.botProvider) === "meetstream",
    },
    {
      key: "attendee",
      name: "Attendee",
      role: tr("vexa.role"),
      data: tr("vexa.data"),
      location: where("attendee", null),
      when: tr("vexa.when"),
      category: "processor",
      active: lower(facts.botProvider) === "attendee",
    },
    {
      key: "skribby",
      name: "Skribby",
      role: tr("vexa.role"),
      data: tr("vexa.data"),
      location: where("skribby", null),
      when: tr("vexa.when"),
      category: "processor",
      active: lower(facts.botProvider) === "skribby",
    },
    {
      key: "openai",
      name: "OpenAI",
      role: tr("openai.role"),
      data: tr("openai.data"),
      location: where("openai"),
      when: tr("openai.when"),
      category: "processor",
      active: asr === "openai" || fallback === "openai" || llm === "openai" || llm === "",
    },
    {
      key: "deepgram",
      name: "Deepgram",
      role: tr("deepgram.role"),
      data: tr("deepgram.data"),
      location: where("deepgram"),
      when: tr("deepgram.when"),
      category: "processor",
      // Attendee transcribes meetings live with the Deepgram key saved in its
      // dashboard, unless it reads the meeting's own captions.
      active: asr === "deepgram" || fallback === "deepgram" ||
        (lower(facts.botProvider) === "attendee" && lower(facts.botTranscription) === "deepgram"),
    },
    {
      key: "resend",
      name: "Resend",
      role: tr("resend.role"),
      data: tr("resend.data"),
      location: where("resend"),
      when: tr("resend.when"),
      category: "processor",
      active: true,
    },
    {
      key: "meta",
      name: "Meta (WhatsApp Cloud API)",
      role: tr("meta.role"),
      data: tr("meta.data"),
      location: where("meta"),
      when: tr("meta.when"),
      category: "processor",
      active: whatsapp === "meta",
    },
    {
      key: "twilio",
      name: "Twilio",
      role: tr("twilio.role"),
      data: tr("meta.data"),
      location: where("twilio"),
      when: tr("twilio.when"),
      category: "processor",
      active: whatsapp === "twilio",
    },
    {
      key: "stripe",
      name: "Stripe",
      role: tr("stripe.role"),
      data: tr("stripe.data"),
      location: where("stripe"),
      when: tr("stripe.when"),
      category: "processor",
      active: true,
    },
    {
      key: "google",
      name: "Google",
      role: tr("google.role"),
      data: tr("google.data"),
      location: where("google"),
      when: tr("google.when"),
      category: "integration",
      active: true,
    },
    {
      key: "microsoft",
      name: "Microsoft",
      role: tr("microsoft.role"),
      data: tr("microsoft.data"),
      location: where("microsoft", null),
      when: tr("microsoft.when"),
      category: "integration",
      active: facts.microsoftConfigured === true,
    },
    {
      key: "zoom",
      name: "Zoom",
      role: tr("zoom.role"),
      data: tr("zoom.data"),
      location: where("zoom"),
      when: tr("zoom.when"),
      category: "integration",
      active: true,
    },
  ];
}

export interface StorageMechanism {
  name: string;
  kind: string;
  purpose: string;
  lifetime: string;
  /** Necessary: never gated. Preference: written only after consent (lib/consent.ts). */
  category: "necessary" | "preference" | "marketing";
}

/**
 * The cookie name @supabase/ssr uses: `sb-<first label of the project host>-auth-token`.
 * Without a configured project there is no sign-in and so no such cookie.
 */
export function supabaseAuthCookie(supabaseUrl: string | null | undefined): string | null {
  if (!supabaseUrl) return null;
  try {
    const label = new URL(supabaseUrl).hostname.split(".")[0];
    return label ? `sb-${label}-auth-token` : null;
  } catch {
    return null;
  }
}

/**
 * Every cookie and browser-storage key the product sets (NFR-044): name, type,
 * purpose, lifetime. Advertising measurement has separate opt-in consent. The preference keys (type "preference" below) are
 * written only after the visitor agrees (lib/consent.ts canStore); everything
 * else is necessary for the service to work.
 * tests/unit/legal.test.ts fails if a localStorage key used in src is missing.
 */
export function storageInventory(supabaseUrl?: string | null, locale: Locale = "he"): StorageMechanism[] {
  const tr = legalT(locale);
  const auth = supabaseAuthCookie(supabaseUrl) ?? tr("storage.projectPlaceholder");
  const cookie = tr("storage.firstPartyCookie");
  const untilWithdrawn = tr("storage.untilWithdrawn");
  return [
    {
      name: tr("storage.authName", { name: auth }),
      kind: cookie,
      purpose: tr("storage.authPurpose"),
      lifetime: tr("storage.authLifetime"),
      category: "necessary",
    },
    {
      name: `${auth}-code-verifier`,
      kind: cookie,
      purpose: tr("storage.verifierPurpose"),
      lifetime: tr("storage.verifierLifetime"),
      category: "necessary",
    },
    {
      name: "wiss_consent",
      kind: cookie,
      purpose: tr("storage.consentPurpose"),
      lifetime: tr("storage.consentLifetime"),
      category: "necessary",
    },
    {
      name: "wiss_marketing",
      kind: cookie,
      purpose: locale === "he" ? "זכירת הבחירה לגבי מדידת פרסום ב־Meta, בנפרד מהעדפות תצוגה" : "Remembers the separate Meta ad measurement choice",
      lifetime: locale === "he" ? "180 ימים" : "180 days",
      category: "necessary",
    },
    {
      name: "_fbp, _fbc",
      kind: cookie,
      purpose: locale === "he" ? "שיוך הרשמות וניסיונות למודעות Meta, רק באישור מדידה. ללא תוכן פגישות או פרטי קשר" : "Attributes registrations and trials to Meta ads with measurement consent. No meeting content or contact details",
      lifetime: locale === "he" ? "90 ימים" : "90 days",
      category: "marketing",
    },
    {
      name: "wiss_registration",
      kind: cookie,
      purpose: locale === "he" ? "סימון הרשמה חדשה שאושרה בשרת. אינו מעניק הרשאה ואינו נשלח ל-Meta" : "Server-confirmed new registration marker. Grants no access and is not sent to Meta",
      lifetime: locale === "he" ? "יום אחד" : "1 day",
      category: "necessary",
    },
    {
      name: "wiss.marketing.sent",
      kind: "localStorage",
      purpose: locale === "he" ? "מניעת ספירה חוזרת של הרשמות וניסיונות, רק באישור מדידה. המזהים נשארים בדפדפן" : "Deduplicates registration and trial events with measurement permission. Identifiers stay in the browser",
      lifetime: untilWithdrawn,
      category: "marketing",
    },
    {
      name: "wiss_locale",
      kind: cookie,
      purpose: tr("storage.localePurpose"),
      lifetime: tr("storage.localeLifetime"),
      category: "necessary",
    },
    {
      name: "wiss-recordings",
      kind: "IndexedDB",
      purpose: tr("storage.recordingsPurpose"),
      lifetime: tr("storage.recordingsLifetime"),
      category: "necessary",
    },
    {
      name: "wiss.theme",
      kind: "localStorage",
      purpose: tr("storage.themePurpose"),
      lifetime: untilWithdrawn,
      category: "preference",
    },
    {
      name: "wiss.layout.v2",
      kind: "localStorage",
      purpose: tr("storage.layoutPurpose"),
      lifetime: untilWithdrawn,
      category: "preference",
    },
    {
      name: "wiss.player.rate, wiss.player.skipSilence",
      kind: "localStorage",
      purpose: tr("storage.playerPurpose"),
      lifetime: untilWithdrawn,
      category: "preference",
    },
    {
      name: "wiss.transcript.confidence, wiss.transcript.fillers",
      kind: "localStorage",
      purpose: tr("storage.transcriptPurpose"),
      lifetime: untilWithdrawn,
      category: "preference",
    },
    {
      name: "wiss.dismissed.calendar_connect, wiss.quotaBanner.dismissed, wiss.record.display-explained",
      kind: "localStorage",
      purpose: tr("storage.dismissedPurpose"),
      lifetime: untilWithdrawn,
      category: "preference",
    },
    {
      // sessionStorage, not localStorage (PlanChoicePrompt): it ends with the tab,
      // and withdrawing consent clears it with the other preferences (lib/consent.ts).
      name: "wiss.planChoice.later",
      kind: "sessionStorage",
      purpose: tr("storage.planChoicePurpose"),
      lifetime: tr("storage.sessionLifetime"),
      category: "preference",
    },
    {
      // Necessary: it is what carries a visitor's onboarding answers to the
      // account they create at the end (lib/onboarding-draft.ts). Never a
      // phone number, never a plan choice; expires after a day regardless.
      name: "wiss.onboarding.draft",
      kind: "sessionStorage",
      purpose: tr("storage.onboardingDraftPurpose"),
      lifetime: tr("storage.sessionLifetime"),
      category: "necessary",
    },
  ];
}

/** The inventory's names, for tests and for code that must check a key is disclosed. */
export const STORAGE_KEYS = [
  "wiss_marketing",
  "wiss.marketing.sent",
  "wiss_consent",
  "wiss_locale",
  "wiss-recordings",
  "wiss.theme",
  "wiss.layout.v2",
  "wiss.player.rate",
  "wiss.player.skipSilence",
  "wiss.transcript.confidence",
  "wiss.transcript.fillers",
  "wiss.dismissed.calendar_connect",
  "wiss.record.display-explained",
  "wiss.quotaBanner.dismissed",
  "wiss.planChoice.later",
  "wiss_registration",
  "wiss.onboarding.draft",
] as const;

/** Kept for existing imports: the inventory without a configured project. */
export const STORAGE: StorageMechanism[] = storageInventory(null);

/** Kept for existing imports: the list for a deployment with nothing configured. */
export const SUBPROCESSORS: SubProcessor[] = subprocessors({});
