import "server-only";

/**
 * Configuration. Appendix 25.3.
 *
 * Everything the server reads from the environment is declared here once, with
 * its default and whether the system can run without it. Nothing else in the
 * codebase touches `process.env`.
 *
 * The rule this module exists to enforce: **a missing credential fails loudly**.
 * The prototype this replaces fell back to a local JSON file whenever the
 * database was unconfigured, which meant a production deploy with a missing
 * variable looked healthy while writing to a container's ephemeral disk. A
 * required variable that is absent now throws on first use, and the optional
 * ones are reported through `capabilities()` so a surface can say "this feature
 * is not configured" instead of failing at the point of use.
 */

function read(name: string): string | undefined {
  const value = process.env[name];
  return value === undefined || value.trim() === "" ? undefined : value.trim();
}

/** Throws unless the variable is present. Use at the point of use, not at import. */
export function required(name: string): string {
  const value = read(name);
  if (value === undefined) {
    throw new ConfigError(name);
  }
  return value;
}

export class ConfigError extends Error {
  readonly variable: string;
  constructor(variable: string) {
    super(
      `Missing required configuration: ${variable}. ` +
        `See .env.example for what it is and supabase/README.md for how to obtain it. ` +
        `The server will not silently degrade.`,
    );
    this.name = "ConfigError";
    this.variable = variable;
  }
}

function int(name: string, fallback: number): number {
  const raw = read(name);
  if (raw === undefined) return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) ? n : fallback;
}

function bool(name: string, fallback: boolean): boolean {
  const raw = read(name)?.toLowerCase();
  if (raw === undefined) return fallback;
  return raw === "1" || raw === "true" || raw === "yes";
}

export const env = {
  nodeEnv: read("NODE_ENV") ?? "development",
  get isProduction() {
    return this.nodeEnv === "production";
  },
  appUrl: read("APP_URL") ?? read("NEXT_PUBLIC_APP_URL") ?? "http://localhost:3000",

  // --- database -------------------------------------------------------------
  // Two connection strings, deliberately. §5.3: the service credential is never
  // present in the API service's environment, so a leak in request-handling
  // code cannot escalate to a cross-tenant read. Where both point at the same
  // cluster (single-process development), the API pool still enters every
  // transaction as the `wiss_api` role, which cannot bypass RLS.
  get databaseUrl() {
    return required("DATABASE_URL");
  },
  get workerDatabaseUrl() {
    return read("DATABASE_URL_WORKER") ?? required("DATABASE_URL");
  },
  // 5, not 10: the service pool adds 3 more, and Supabase's session pooler
  // admits only 15 clients in total across every process that connects.
  databasePoolMax: int("DATABASE_POOL_MAX", 5),
  databaseCaCert: read("DATABASE_CA_CERT"),

  // --- auth -----------------------------------------------------------------
  get authSecret() {
    return required("AUTH_SECRET");
  },
  sessionCookieName: read("SESSION_COOKIE_NAME") ?? "wiss_session",
  sessionTtlDays: int("SESSION_TTL_DAYS", 30),
  accessTokenTtlSeconds: int("ACCESS_TOKEN_TTL_SECONDS", 900),
  /** Envelope-encryption key for OAuth tokens and phone numbers. §4.5 */
  get kmsKey() {
    return required("KMS_KEY_ID");
  },

  // --- object storage -------------------------------------------------------
  get supabaseUrl() {
    return read("SUPABASE_URL") ?? required("NEXT_PUBLIC_SUPABASE_URL");
  },
  get supabaseServiceKey() {
    return required("SUPABASE_SERVICE_ROLE_KEY");
  },
  storageBucketPrefix: read("STORAGE_BUCKET_PREFIX") ?? "",

  /**
   * Supabase Auth. §5.2 — identity is delegated, authorization is not.
   *
   * Supabase owns accounts, credentials, the OAuth dance and the session
   * cookies. This application still owns workspaces, memberships and every RLS
   * policy: a verified Supabase user is mapped onto an app.users row, and the
   * request continues to run under `set_config('app.user_id', ...)` exactly as
   * it did before. Nothing in §5.2 changes; only who vouches for the identity.
   *
   * The URL and service-role key are the storage ones above — one project.
   * These are the two additions, both non-throwing so that `capabilities()` can
   * report auth as unconfigured rather than crashing a page render.
   */
  supabaseAnonKey:
    read("NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY") ?? read("NEXT_PUBLIC_SUPABASE_ANON_KEY"),
  supabaseUrlOrNull: read("SUPABASE_URL") ?? read("NEXT_PUBLIC_SUPABASE_URL"),
  signedUrlTtlSeconds: int("SIGNED_URL_TTL_SECONDS", 900), // 15 min, §6.3

  // --- meeting bots [pipeline] ---------------------------------------------
  // BOT_PROVIDER picks the provider for new meetings (skribby, attendee,
  // meetstream, vexa, browser); a session already dispatched keeps its own.
  // The stub is selected only by USE_STUB_PROVIDERS, never by an absent key.
  botProvider: (read("BOT_PROVIDER") ?? "none").toLowerCase(),
  browserRecorderApiUrl: read("BROWSER_RECORDER_API_URL"),
  browserRecorderApiKey: read("BROWSER_RECORDER_API_KEY"),
  meetstreamApiUrl: (read("MEETSTREAM_API_URL") ?? "https://api.meetstream.ai/api/v1").replace(/\/+$/, ""),
  meetstreamApiKey: read("MEETSTREAM_API_KEY"),
  meetstreamLiveTranscript: bool("MEETSTREAM_LIVE_TRANSCRIPTION", true),
  // MeetStream answers get_participants with 404 while a bot is in the meeting
  // (observed 2026-09-26), so asking every scan only costs a request. Turn on
  // if the account gains mid-meeting participant lists.
  meetstreamPresenceCheck: bool("MEETSTREAM_PRESENCE_CHECK", false),
  meetstreamLiveModel: read("MEETSTREAM_LIVE_MODEL") ?? "nova-3",
  meetstreamLiveLanguages: (read("MEETSTREAM_LIVE_LANGUAGES") ?? "en,he").split(",").map(value => value.trim()).filter(Boolean),
  /** Optional self-hosted receiver for provider PCM audio when native live transcription is unavailable. */
  meetstreamAudioBridgeUrl: read("MEETSTREAM_AUDIO_BRIDGE_URL"),
  meetstreamAudioBridgeSecret: read("MEETSTREAM_AUDIO_BRIDGE_SECRET"),
  /**
   * MeetStream's silence timer: continuous silence, not meeting length, and at
   * most 1800 s — a longer value is refused with 400 (MeetStream support,
   * 2026-10). The 30-minute drop-offs of 2026-09-26 were on MeetStream's side,
   * not this timer (speech was detected, per support).
   */
  meetstreamVoiceInactivitySeconds: Math.min(1800, Math.max(60, int("MEETSTREAM_VOICE_INACTIVITY_SECONDS", 1800))),
  /**
   * Live participant join/leave and chat events (recording_config
   * realtime_endpoints) to a session-bound webhook: who came in, and whether
   * the bot's own join message reached the chat.
   */
  meetstreamRealtimeEvents: bool("MEETSTREAM_REALTIME_EVENTS", true),
  /**
   * Calendar meetings book the bot with join_at — MeetStream's punctual and
   * fastest start — instead of an immediate create_bot.
   */
  meetstreamScheduledJoin: bool("MEETSTREAM_SCHEDULED_JOIN", true),
  /** How long before the meeting's start a scheduled bot is booked to be in it. */
  meetstreamJoinEarlySeconds: Math.min(170, Math.max(0, int("MEETSTREAM_JOIN_EARLY_SECONDS", 60))),
  /** Signs session-bound tokens in per-bot callback URLs (those callbacks have no provider signature). */
  meetstreamCallbackSecret: read("MEETSTREAM_CALLBACK_SECRET"),
  /** Optional signing secret from a workspace webhook in the MeetStream dashboard. */
  meetstreamWebhookSecret: read("MEETSTREAM_WEBHOOK_SECRET"),
  // --- Attendee (hosted meeting bots) -------------------------------------
  attendeeApiUrl: (read("ATTENDEE_API_URL") ?? "https://app.attendee.dev").replace(/\/+$/, ""),
  attendeeApiKey: read("ATTENDEE_API_KEY"),
  /**
   * The project's webhook secret (Attendee dashboard, Settings -> Webhooks),
   * base64. Attendee signs every bot-level and project-level webhook with it.
   * Unset = the webhook endpoint refuses (503) and capture_scan polls instead.
   */
  attendeeWebhookSecret: read("ATTENDEE_WEBHOOK_SECRET"),
  /** gallery_view shows every participant, as Fathom's recordings do; speaker_view follows the speaker. */
  attendeeRecordingView: (["speaker_view", "gallery_view", "speaker_view_no_sidebar"] as const)
    .find((view) => view === read("ATTENDEE_RECORDING_VIEW")) ?? "gallery_view",
  /** Wiss plays back at up to 720p; 1080p doubles the file for no visible gain there. */
  attendeeRecordingResolution: read("ATTENDEE_RECORDING_RESOLUTION") === "1080p" ? "1080p" as const : "720p" as const,
  /**
   * Live transcription through Attendee: the provider whose key is saved in
   * the Attendee dashboard (Settings -> Credentials). "none" records without it.
   */
  // What transcribes a meeting live: the platform's own captions (near-instant,
  // as participants see them), Deepgram (per speaker, sent when they pause:
  // better words, seconds later), or nothing. The transcript of record is made
  // from the recording after the meeting either way.
  attendeeTranscription: (["captions", "deepgram", "none"] as const).find((p) => p === read("ATTENDEE_TRANSCRIPTION")) ?? "captions",
  attendeeDeepgramModel: read("ATTENDEE_DEEPGRAM_MODEL") ?? "nova-3",
  // --- Skribby (hosted meeting bots) --------------------------------------
  /** The EU region by default; https://platform-jp.skribby.io/api/v1 for an account in Japan. */
  skribbyApiUrl: (read("SKRIBBY_API_URL") ?? "https://platform.skribby.io/api/v1").replace(/\/+$/, ""),
  skribbyApiKey: read("SKRIBBY_API_KEY"),
  /**
   * The webhook signing secret (Skribby dashboard, Settings -> Webhook
   * Settings). Unset = the webhook endpoint refuses (503) and capture_scan
   * polls instead. Skribby sends each status change once and never retries,
   * so the polling stays on either way.
   */
  skribbyWebhookSecret: read("SKRIBBY_WEBHOOK_SECRET"),
  /**
   * What transcribes a meeting live. A realtime model is what gives the live
   * transcript and the assistant their lines; Soniox's handles Hebrew and can
   * detect the language itself when a session names none.
   */
  skribbyTranscriptionModel: read("SKRIBBY_TRANSCRIPTION_MODEL") ?? "soniox/stt-rt-v5",
  /**
   * Video is a paid Skribby add-on, refused on its Free plan ("Your plan does
   * not allow the usage of addons"). false records audio only, even for plans
   * that include video.
   */
  skribbyVideo: bool("SKRIBBY_VIDEO", true),
  /** The bot's picture (public HTTPS, at most 1.5 MB). Unset: the meeting cover as a JPEG. */
  skribbyAvatarUrl: read("SKRIBBY_AVATAR_URL"),
  /**
   * Stored accounts (Skribby dashboard, Settings -> Authenticated Accounts)
   * for meetings that refuse guests. The bot still tries as a guest first.
   */
  skribbyMeetAccountId: read("SKRIBBY_MEET_ACCOUNT_ID"),
  skribbyTeamsAccountId: read("SKRIBBY_TEAMS_ACCOUNT_ID"),
  vexaApiUrl: (read("VEXA_API_URL") ?? "https://api.cloud.vexa.ai").replace(/\/+$/, ""),
  /**
   * Vexa's hosted keys are scoped, and a hosted account gets two. The Bot key
   * controls bots — POST and DELETE /bots, GET /bots/status — and is refused
   * ("Insufficient scope") on meeting data. The Transcription key reads
   * meetings, transcripts, participants and recordings, and is refused on
   * /bots. adapters/bot.ts sends each request on the key its path needs.
   *
   * A self-hosted or full-scope deployment sets only VEXA_API_KEY, and it is
   * used for both. VEXA_BOT_API_KEY is accepted as the Bot key's other name.
   */
  vexaApiKey: read("VEXA_BOT_API_KEY") ?? read("VEXA_API_KEY"),
  vexaTranscriptionApiKey: read("VEXA_TRANSCRIPTION_API_KEY"),
  /** HMAC secret for X-Webhook-Signature on Vexa's deliveries. Unset = the webhook refuses (503). */
  vexaWebhookSecret: read("VEXA_WEBHOOK_SECRET"),
  /** FR-CAP-042: the open core has no chat endpoint; only a deployment that adds one sets this. */
  vexaChatEnabled: bool("VEXA_CHAT_ENABLED", false),
  /** Shown to every meeting participant, and must say it records (FR-CAP-040). */
  botDisplayName: read("BOT_DISPLAY_NAME") ?? "Wiss Notetaker (recording)",
  /** Public HTTPS image shown in the meeting. */
  botImageUrl: read("BOT_IMAGE_URL"),
  // A MeetStream bot takes 60-75 s from dispatch to the meeting's lobby
  // (measured 2026-09-27), and the dispatch scan runs once a minute, so 90 s
  // put the bot at the door after the start. 180 s has it waiting 1-2 minutes early.
  botJoinLeadSeconds: int("BOT_JOIN_LEAD_SECONDS", 180),
  // How long a bot waits to be admitted, and for anyone to arrive once in.
  // Generous on purpose: joining early, then leaving before a late host
  // arrives, would lose the meeting.
  botWaitingRoomSeconds: Math.min(3600, Math.max(300, int("BOT_WAITING_ROOM_SECONDS", 900))),
  botNoOneJoinedSeconds: Math.min(3600, Math.max(300, int("BOT_NO_ONE_JOINED_SECONDS", 900))),
  /**
   * How long a bot stays once the last other participant has left (Attendee's
   * only_participant_in_meeting_timeout_seconds; MeetStream accepts 60-1800).
   * Two minutes: at one, a host who dropped and rejoined lost the rest of the
   * meeting to a bot that had left for good; at five, a finished meeting kept
   * recording an empty room for minutes.
   */
  botEmptyLeaveSeconds: Math.min(1800, Math.max(60, int("BOT_EMPTY_LEAVE_SECONDS", 120))),
  /** "Done" is not "recording ready": how long to wait for the recording after the meeting ends. */
  botRecordingGraceSeconds: int("BOT_RECORDING_GRACE_SECONDS", 1200),
  /**
   * The largest bot recording a worker downloads. It is held in memory whole
   * and uploaded again, so a bigger one could kill the function, and with it
   * the job, at every retry. It is left with the provider and the meeting falls
   * back to the provider's transcript. 50 MB to 2 GB: below that an ordinary
   * hour of audio would be refused, and above it the recording alone fills a
   * default (2 GB) function.
   */
  recordingMaxBytes: Math.min(2048 * 1024 * 1024, Math.max(50 * 1024 * 1024, int("RECORDING_MAX_BYTES", 800 * 1024 * 1024))),

  // --- recognition and models ----------------------------------------------
  // [ADR-09] keeps the recogniser behind an interface precisely because this is
  // the choice most likely to change.
  asrProvider: read("ASR_BATCH_PROVIDER") ?? read("ASR_PROVIDER") ?? "openai",
  // Final transcripts are reprocessed from the recording. Live captions remain
  // available during capture and lend speaker names to the final transcript.
  transcriptSource: (read("TRANSCRIPT_SOURCE") ?? "recogniser")
    .toLowerCase() === "recogniser" ? "recogniser" : "provider",
  asrStreamProvider: read("ASR_STREAM_PROVIDER") ?? "openai",
  asrStreamModel: read("ASR_STREAM_MODEL") ?? "whisper-1",
  asrApiKey: read("ASR_API_KEY") ?? read("OPENAI_API_KEY"),
  asrModel: read("ASR_MODEL") ?? read("OPENAI_TRANSCRIPTION_MODEL") ?? "gpt-transcribe",
  asrDefaultLanguage: read("ASR_DEFAULT_LANGUAGE") ?? "he",
  // [pipeline] FR-ASR-011: Deepgram's batch recogniser diarizes; ASR_BATCH_PROVIDER=deepgram selects it.
  deepgramApiKey: read("DEEPGRAM_API_KEY"),
  deepgramModel: read("DEEPGRAM_MODEL") ?? "nova-3",
  /** §24: the secondary recogniser, used when the primary fails with a retryable error after its attempts. */
  asrFallbackProvider: (read("ASR_FALLBACK_PROVIDER") ?? "none").toLowerCase(),
  // [ops] The recogniser bake-off (diagnostics/bakeoff.ts). OpenAI model
  // variants run beside ASR_MODEL on the same audio; the vendors below are
  // not Wiss processors until an operator sets their key, and the report
  // marks them as new data processors when one is.
  bakeoffOpenAiModels: (read("ASR_BAKEOFF_OPENAI_MODELS") ?? "gpt-4o-transcribe,whisper-1,gpt-4o-mini-transcribe")
    .split(",").map((m) => m.trim()).filter((m) => /^[\w.-]{2,64}$/.test(m)),
  elevenlabsApiKey: read("ELEVENLABS_API_KEY"),
  elevenlabsSttModel: read("ELEVENLABS_STT_MODEL") ?? "scribe_v2",
  sonioxApiKey: read("SONIOX_API_KEY"),
  sonioxAsyncModel: read("SONIOX_ASYNC_MODEL") ?? "stt-async-v5",
  googleSttApiKey: read("GOOGLE_STT_API_KEY"),
  googleSttModel: read("GOOGLE_STT_MODEL") ?? "default",

  llmProvider: read("LLM_PROVIDER") ?? "openai",
  llmApiKey: read("LLM_API_KEY") ?? read("OPENAI_API_KEY"),
  llmBaseUrl: read("LLM_BASE_URL") ?? "https://api.openai.com/v1",
  llmSummaryModel: read("LLM_SUMMARY_MODEL") ?? read("OPENAI_SUMMARY_MODEL") ?? "gpt-6-sol",
  llmTriggerModel: read("LLM_TRIGGER_MODEL") ?? "gpt-6-luna",
  llmMaxRetries: int("LLM_MAX_RETRIES", 1),
  /** Must match vector(1536) in app.embeddings or the column changes. */
  embeddingModel: read("EMBEDDING_MODEL") ?? read("OPENAI_EMBEDDING_MODEL") ?? "text-embedding-3-small",

  // --- delivery -------------------------------------------------------------
  emailProviderKey: read("RESEND_API_KEY") ?? read("EMAIL_PROVIDER_KEY"),
  emailFrom: read("EMAIL_FROM") ?? "Wiss <no-reply@example.com>",
  whatsappProvider: read("WHATSAPP_PROVIDER") ?? "meta",
  whatsappPhoneId:
    read("WHATSAPP_PHONE_ID") ?? read("WHATSAPP_BUSINESS_PHONE_NUMBER_ID") ?? read("WHATSAPP_PHONE_NUMBER_ID"),
  whatsappToken: read("WHATSAPP_TOKEN") ?? read("WHATSAPP_BUSINESS_ACCESS_TOKEN") ?? read("WHATSAPP_ACCESS_TOKEN"),
  /** The Graph API version in the Cloud API's URL ("v24.0"). */
  whatsappApiVersion: read("WHATSAPP_API_VERSION") ?? "v24.0",
  whatsappVerifyToken: read("WHATSAPP_BUSINESS_VERIFY_TOKEN"),
  /** Meta signs inbound webhooks with the app secret (X-Hub-Signature-256). */
  whatsappAppSecret: read("WHATSAPP_APP_SECRET"),
  twilioAccountSid: read("TWILIO_ACCOUNT_SID"),
  twilioAuthToken: read("TWILIO_AUTH_TOKEN"),
  twilioWhatsappFrom: read("TWILIO_WHATSAPP_FROM"),

  // --- billing --------------------------------------------------------------
  pspSecretKey: read("STRIPE_SECRET_KEY") ?? read("PSP_SECRET_KEY"),
  pspPublishableKey: read("NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY"),
  pspWebhookSecret: read("STRIPE_WEBHOOK_SECRET") ?? read("PSP_WEBHOOK_SECRET"),
  /**
   * FR-BIL-013 cancellation fee: the lower of this percentage of the payment
   * and this cap. The defaults follow the consumer-protection cancellation
   * regulations as commonly read (5% or ₪100). A legal parameter, so it is
   * configuration — confirm it with counsel, change it here.
   */
  cancellationFeePercent: int("CANCELLATION_FEE_PERCENT", 5),
  cancellationFeeCapAgorot: int("CANCELLATION_FEE_CAP_AGOROT", 10_000),

  // --- [billing] provider, VAT, tax invoices, auto-recharge -----------------
  /** The PaymentProvider adapters/psp.ts builds. Only "stripe" is implemented (FR-BIL-014). */
  pspProvider: read("PSP_PROVIDER") ?? "stripe",
  /** Pins the provider API version, so response shapes cannot move under the code. */
  stripeApiVersion: read("STRIPE_API_VERSION") ?? "2024-06-20",
  /** Israeli VAT, percent. Prices are VAT-inclusive; tax documents break it out. FR-BIL-015 */
  vatRatePercent: (() => {
    const n = Number.parseFloat(read("VAT_RATE_PERCENT") ?? "");
    return Number.isFinite(n) && n >= 0 && n < 100 ? n : 18;
  })(),
  /** The supplier printed on every tax document. All three are required to issue one. */
  invoiceSupplierName: read("INVOICE_SUPPLIER_NAME"),
  invoiceSupplierVatId: read("INVOICE_SUPPLIER_VAT_ID"),
  invoiceSupplierAddress: read("INVOICE_SUPPLIER_ADDRESS"),
  invoiceSupplierEmail: read("INVOICE_SUPPLIER_EMAIL"),
  /** Upper bound on automatic top-up charges per workspace per month. FR-BIL-004 */
  autoRechargeMaxPerPeriod: int("AUTO_RECHARGE_MAX_PER_PERIOD", 3),

  // --- integrations ---------------------------------------------------------
  googleClientId: read("GOOGLE_CLIENT_ID"),
  googleClientSecret: read("GOOGLE_CLIENT_SECRET"),
  googleRedirectUri: read("GOOGLE_REDIRECT_URI"),
  /** The client Google connections were made with before a client migration: refresh only. */
  googleLegacyClientId: read("GOOGLE_LEGACY_CLIENT_ID"),
  googleLegacyClientSecret: read("GOOGLE_LEGACY_CLIENT_SECRET"),
  zoomClientId: read("ZOOM_CLIENT_ID"),
  zoomClientSecret: read("ZOOM_CLIENT_SECRET"),
  zoomRedirectUri: read("ZOOM_REDIRECT_URI"),
  zoomWebhookSecret: read("ZOOM_WEBHOOK_SECRET_TOKEN"),
  microsoftClientId: read("MICROSOFT_CLIENT_ID"),
  microsoftClientSecret: read("MICROSOFT_CLIENT_SECRET"),
  microsoftRedirectUri: read("MICROSOFT_REDIRECT_URI"),

  // --- jobs and lifecycle ---------------------------------------------------
  cronSecret: read("CRON_SECRET"),
  /**
   * [admin] The platform-admin dashboard (/admin): a comma-separated allowlist
   * of account emails. Empty means the dashboard is closed to everyone.
   */
  // Add an explicitly authorized operator without replacing an unreadable
  // production Secret containing the existing administrator list.
  adminEmails: [read("ADMIN_EMAILS"), read("ADMIN_EMAILS_ADDITIONAL")].filter(Boolean).join(","),
  /**
   * [growth] Accounts whose funnel rows are tests (beyond the admins): a
   * comma-separated list of whole addresses. Read-time only; nothing is
   * hidden from the product, only separated in the funnel report.
   */
  testAccountEmails: read("TEST_ACCOUNT_EMAILS") ?? "",
  /**
   * [growth] Server-side Meta Conversions API (lib/server/metaCapi.ts). Off
   * unless META_CAPI_ENABLED is set AND a token is configured; while off,
   * no conversion is even queued, so switching on never sends history.
   * The token is a secret: read here, sent only in the request body.
   */
  metaCapiEnabled: bool("META_CAPI_ENABLED", false),
  get metaCapiAccessToken() {
    return read("META_CAPI_ACCESS_TOKEN") ?? null;
  },
  metaCapiPixelId: read("META_CAPI_PIXEL_ID") ?? "3473514812844970",
  metaCapiApiVersion: read("META_CAPI_API_VERSION") ?? "v24.0",
  metaCapiTestEventCode: read("META_CAPI_TEST_EVENT_CODE") ?? null,
  metaCapiAllowPriorEvents: bool("META_CAPI_ALLOW_PRIOR_EVENTS", false),
  quotaTimezone: read("QUOTA_TIMEZONE") ?? "Asia/Jerusalem",
  sessionSweepIntervalSeconds: int("SESSION_SWEEP_INTERVAL_S", 60),
  purgeGraceHours: int("PURGE_GRACE_HOURS", 24),
  workerConcurrency: int("WORKER_CONCURRENCY", 4),

  // --- [assistant-delivery] real-time assistant, delivery, notifications ------
  /**
   * Resend signs its webhooks Svix-style; this is the `whsec_…` signing secret
   * from the Resend dashboard. Unset = POST /webhooks/email answers 503 and
   * only synchronous rejections count as bounces. §13.3
   */
  resendWebhookSecret: read("RESEND_WEBHOOK_SECRET"),
  /**
   * Twilio Content template (HX…) for the post-meeting summary. FR-DLV-023:
   * WhatsApp carries only pre-approved templates, never free text, so the
   * Twilio path is not configured without it.
   */
  twilioContentSidSummary: read("TWILIO_CONTENT_SID_SUMMARY"),
  /** Meta: the approved template's name and language for the same message. */
  whatsappTemplateSummary: read("WHATSAPP_TEMPLATE_SUMMARY") ?? read("WHATSAPP_TEMPLATE_NAME") ?? "meeting_summary",
  whatsappTemplateLanguage: read("WHATSAPP_TEMPLATE_LANG") ?? "he",
  /** Enable only after Meta approves the eight-field summary + meeting URL button. */
  whatsappTemplateRichSummary: read("WHATSAPP_TEMPLATE_RICH_SUMMARY"),
  whatsappTemplateStylePrefix: read("WHATSAPP_TEMPLATE_STYLE_PREFIX"),
  /**
   * The assistant's generation stage (§12.2). The classifier in front of it is
   * LLM_TRIGGER_MODEL; unset, generation uses the same model.
   */
  llmSuggestModel: read("LLM_SUGGEST_MODEL"),
  /**
   * §12.3 / FR-RTA-006: retrieval + generation budget for an unprompted
   * suggestion. A generation that exceeds it is abandoned, not delivered late.
   */
  assistantBudgetMs: int("ASSISTANT_BUDGET_MS", 3000),

  // --- [ops] platform, privacy, observability --------------------------------
  /** Key-management provider for envelope encryption (kms.ts). "local" = key material from this file. §4.5 */
  kmsProvider: read("KMS_PROVIDER") ?? "local",
  /** "id:base64,id:base64" — 32-byte key-encryption keys for the local provider. Read on use. */
  get kmsMasterKeys() {
    return read("KMS_MASTER_KEYS");
  },
  /** Which key wraps new data keys. Default: the first KMS_MASTER_KEYS entry, else the KMS_KEY_ID-derived key. */
  get kmsActiveKeyId() {
    return read("KMS_ACTIVE_KEY_ID");
  },
  /** debug | info | warn | error — log.ts. */
  logLevel: read("LOG_LEVEL") ?? "info",
  /** OpenTelemetry service name; @vercel/otel reads the same variable in instrumentation.ts. §19.1 */
  otelServiceName: read("OTEL_SERVICE_NAME") ?? "wiss-app",
  /** OTLP/HTTP collector. Unset: spans still correlate logs in-process but are not exported. */
  otelEndpoint: read("OTEL_EXPORTER_OTLP_ENDPOINT") ?? read("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT"),
  /** Deployment-wide feature-flag defaults, "flag=on,other=off" (flags.ts, §22.3). */
  featureFlagDefaults: read("FEATURE_FLAGS"),
  /** Multiplies every rate limit (NFR-035). 1 in production; a load test may raise it. */
  rateLimitScale: (() => {
    const n = Number.parseFloat(read("RATE_LIMIT_SCALE") ?? "");
    return Number.isFinite(n) && n > 0 ? n : 1;
  })(),
  /** NFR-041: the application's own host and region, first in the sub-processor list. */
  hostingProvider: read("HOSTING_PROVIDER"),
  hostingRegion: read("HOSTING_REGION"),
  /** Where the database and object storage run (the Supabase project's region). */
  dataRegion: read("DATA_REGION"),
  /** Per-provider processing locations, "vexa=EU (Germany),deepgram=US". legal.ts */
  subprocessorRegions: read("SUBPROCESSOR_REGIONS"),
  /** The database controller named on /privacy and /terms. */
  legalEntityName: read("LEGAL_ENTITY_NAME"),
  legalEntityId: read("LEGAL_ENTITY_ID"),
  legalAddress: read("LEGAL_ADDRESS"),
  privacyContactEmail: read("PRIVACY_CONTACT_EMAIL"),
  supportContactEmail: read("SUPPORT_CONTACT_EMAIL"),
  /** NFR-015: the accessibility statement names a coordinator and the last review date. */
  accessibilityCoordinatorName: read("ACCESSIBILITY_COORDINATOR_NAME"),
  accessibilityCoordinatorPhone: read("ACCESSIBILITY_COORDINATOR_PHONE"),
  accessibilityCoordinatorEmail: read("ACCESSIBILITY_COORDINATOR_EMAIL"),
  accessibilityLastAudit: read("ACCESSIBILITY_LAST_AUDIT_DATE"),

  // --- development ----------------------------------------------------------
  /**
   * Runs the pipeline against deterministic fixtures instead of real providers.
   * Explicit, never inferred from a missing key: the whole point is that an
   * unconfigured production deploy fails rather than quietly serving fakes.
   */
  useStubProviders: bool("USE_STUB_PROVIDERS", false),
} as const;

/**
 * What this deployment can actually do. Surfaces read this to disable a control
 * with an explanation rather than letting it fail at the point of use, and
 * `/api/v1/health` reports it.
 */
export function capabilities() {
  return {
    database: read("DATABASE_URL") !== undefined,
    storage: read("SUPABASE_SERVICE_ROLE_KEY") !== undefined,
    // [pipeline] the configured batch recogniser, not merely any key.
    transcription:
      env.useStubProviders ||
      (env.asrProvider === "deepgram" ? !!env.deepgramApiKey : env.asrApiKey !== undefined),
    summarisation: env.useStubProviders || env.llmApiKey !== undefined,
    retrieval: env.useStubProviders || env.llmApiKey !== undefined,
    // A provider key is what makes meeting bots usable.
    // A hosted Bot-scoped key ("vxa_bot_…") cannot read the meeting it starts,
    // so without the Transcription key beside it every bot would be created,
    // fail its first status read with 403 and be stopped a second later. That
    // is refused here, at dispatch, as "not configured" — not discovered after
    // a bot has joined someone's call.
    bots:
      env.useStubProviders ||
      (env.botProvider === "browser" && !!env.browserRecorderApiUrl && !!env.browserRecorderApiKey) ||
      (env.botProvider === "meetstream" && !!env.meetstreamApiKey) ||
      (env.botProvider === "attendee" && !!env.attendeeApiKey) ||
      (env.botProvider === "skribby" && !!env.skribbyApiKey) ||
      (env.botProvider === "vexa" &&
        !!env.vexaApiKey &&
        (!env.vexaApiKey.startsWith("vxa_bot_") || !!env.vexaTranscriptionApiKey)),
    /** [pipeline] signed status webhooks; without them capture_scan polling is the only path. */
    botWebhooks:
      env.useStubProviders ||
      (env.botProvider === "meetstream" &&
        (!!env.meetstreamWebhookSecret || (!!env.meetstreamCallbackSecret && env.appUrl.startsWith("https://")))) ||
      (env.botProvider === "attendee" && !!env.attendeeWebhookSecret && env.appUrl.startsWith("https://")) ||
      (env.botProvider === "skribby" && !!env.skribbyWebhookSecret && env.appUrl.startsWith("https://")) ||
      (env.botProvider === "vexa" && !!env.vexaWebhookSecret),
    /** [pipeline] FR-CAP-042: an in-meeting chat announcement is only possible where the provider exposes chat. */
    botAnnouncements:
      (env.botProvider === "browser" && !!env.browserRecorderApiUrl && !!env.browserRecorderApiKey) ||
      (env.botProvider === "meetstream" && !!env.meetstreamApiKey) ||
      (env.botProvider === "attendee" && !!env.attendeeApiKey) ||
      (env.botProvider === "skribby" && !!env.skribbyApiKey) ||
      (env.botProvider === "vexa" && !!env.vexaApiKey && env.vexaChatEnabled),
    /** [pipeline] §24: a secondary recogniser is configured for ASR outages. */
    transcriptionFallback:
      (env.asrFallbackProvider === "deepgram" && !!env.deepgramApiKey) ||
      (env.asrFallbackProvider === "openai" && !!env.asrApiKey),
    email: env.useStubProviders || !!env.emailProviderKey,
    whatsapp:
      env.useStubProviders ||
      (env.whatsappProvider === "twilio"
        ? !!env.twilioAccountSid && !!env.twilioAuthToken
        : !!env.whatsappPhoneId && !!env.whatsappToken),
    // [assistant-delivery] §13.3: provider webhooks settle deliveries and suppress bounces.
    emailWebhook: !!env.resendWebhookSecret,
    // [assistant-delivery] FR-DLV-023: an approved template exists to send; free text never goes out.
    whatsappTemplates:
      env.useStubProviders ||
      (env.whatsappProvider === "twilio"
        ? !!env.twilioContentSidSummary && !!env.twilioWhatsappFrom
        : !!env.whatsappTemplateSummary),
    billing: env.useStubProviders || !!env.pspSecretKey,
    // [billing] FR-BIL-015: a tax document names its supplier; without these none is issued.
    taxInvoices: !!env.invoiceSupplierName && !!env.invoiceSupplierVatId && !!env.invoiceSupplierAddress,
    googleCalendar: !!env.googleClientId && !!env.googleClientSecret,
    zoom: !!env.zoomClientId && !!env.zoomClientSecret,
    microsoft: !!env.microsoftClientId && !!env.microsoftClientSecret && !!env.microsoftRedirectUri,
    // [ops] §4.5: envelope encryption has key material (kms.ts reports provider and key ids on /health).
    encryption: read("KMS_KEY_ID") !== undefined || read("KMS_MASTER_KEYS") !== undefined,
    // [ops] §19.1: spans are exported to a collector.
    tracing: !!env.otelEndpoint,
    // [ops] §17.4, §19: the job runner, metrics scrape and dead-letter replay are authenticated.
    operations: !!env.cronSecret,
    // [admin] the platform dashboard has at least one allowed account.
    adminPanel: !!env.adminEmails,
  };
}

export type Capabilities = ReturnType<typeof capabilities>;
