#!/usr/bin/env node
/**
 * Generates src/app/api/v1/**\/route.ts from the handler map below.
 *
 * The handlers live in src/lib/server/api/*.ts; these files only bind them to
 * paths. Keeping them generated means the §16.2 endpoint table and the routing
 * tree cannot drift, and a new endpoint is one line here.
 *
 *   node scripts/gen-routes.mjs
 */
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const base = path.join(root, "src", "app", "api", "v1");

/** route path -> { module, exports: { HTTP_METHOD: exportedName } } */
const ROUTES = {
  // --- auth ---------------------------------------------------------------
  "auth/register":        ["api/auth", { POST: "POST_register" }],
  "auth/phone/link/send": ["api/auth", { POST: "POST_phoneLinkSend" }],
  "auth/phone/link/verify": ["api/auth", { POST: "POST_phoneLinkVerify" }],
  "auth/phone/send": ["api/auth", { POST: "POST_phoneSend" }],
  "auth/phone/verify": ["api/auth", { POST: "POST_phoneVerify" }],
  "auth/login":           ["api/auth", { POST: "POST_login" }],
  "auth/logout":          ["api/auth", { POST: "POST_logout" }],
  "auth/reset":           ["api/auth", { POST: "POST_resetRequest" }],
  "auth/reset/confirm":   ["api/auth", { POST: "POST_resetConfirm" }],
  "auth/google":          ["api/auth", { GET: "GET_googleStart" }],
  // The return leg for every Supabase flow: OAuth, email confirmation, reset.
  "auth/callback":        ["api/auth", { GET: "GET_callback" }],
  "me":                   ["api/auth", { GET: "GET_me" }],
  "onboarding":           ["api/auth", { POST: "POST_onboarding" }],
  // A visitor's pre-sign-up answers, adopted only onto an account with no progress.
  "onboarding/adopt":     ["api/auth", { POST: "POST_onboardingAdopt" }],
  // [growth] Browser-seen funnel milestones, and the Meta pixel's once-only ack.
  "funnel/event":         ["api/funnel", { POST: "POST_funnelEvent" }],
  "funnel/meta-reported": ["api/funnel", { POST: "POST_funnelMetaReported" }],
  "tour":                 ["api/auth", { POST: "POST_tourDone" }],
  // Two-step verification, §20. publicRoute: reachable at aal1, before the code.
  "auth/mfa":             ["api/mfa", { GET: "GET_mfa" }],
  "auth/mfa/enroll":      ["api/mfa", { POST: "POST_mfaEnroll" }],
  "auth/mfa/verify":      ["api/mfa", { POST: "POST_mfaVerify" }],
  "auth/mfa/[id]":        ["api/mfa", { DELETE: "DELETE_mfaFactor" }],

  // --- sessions -----------------------------------------------------------
  "sessions":                       ["api/sessions", { GET: "GET_list" }],
  "integrations/whatsapp-join": ["api/whatsapp-join", { GET:"GET_whatsappJoin", POST:"POST_whatsappJoin", DELETE:"DELETE_whatsappJoin" }],
  "sessions/dispatch":              ["api/capture", { POST: "POST_dispatch" }],
  "sessions/upload":                ["api/capture", { POST: "POST_upload" }],
  "sessions/record":                ["api/capture", { POST: "POST_record" }],
  "sessions/[id]":                  ["api/sessions", { GET: "GET_one", PATCH: "PATCH_one", DELETE: "DELETE_one" }],
  "sessions/[id]/upload-complete":  ["api/capture", { POST: "POST_uploadComplete" }],
  // Browser recording: the live partial transcript (FR-CAP-024).
  "sessions/[id]/live":             ["api/capture", { POST: "POST_live" }],
  "sessions/[id]/utterances":       ["api/sessions", { GET: "GET_utterances" }],
  "sessions/[id]/summary":          ["api/sessions", { POST: "POST_summary" }],
  "sessions/[id]/retry":            ["api/sessions", { POST: "POST_retry" }],
  // Sharing and clips, FR-MTG-003–005. The public view is anonymous by design.
  "sessions/[id]/share":            ["api/shares", { POST: "POST_share" }],
  "sessions/[id]/shares":           ["api/shares", { GET: "GET_shares" }],
  "sessions/[id]/sharing":          ["api/shares", { GET: "GET_sharing", PUT: "PUT_sharing" }],
  "sessions/[id]/preview":          ["api/shares", { GET: "GET_preview" }],
  "shares/[id]":                    ["api/shares", { DELETE: "DELETE_share" }],
  "public/shares/[token]":          ["api/shares", { GET: "GET_publicShare" }],
  "sessions/[id]/export":           ["api/sessions", { POST: "POST_export" }],
  "exports/[id]":                   ["api/sessions", { GET: "GET_export" }],
  // Organising the archive, FR-MTG-005/006/022 and FR-TEA-005.
  "sessions/bulk":                  ["api/organise", { POST: "POST_bulk" }],
  "sessions/[id]/tags":             ["api/organise", { PUT: "PUT_tags" }],
  "sessions/[id]/favorite":         ["api/organise", { PUT: "PUT_favorite", DELETE: "DELETE_favorite" }],
  "sessions/[id]/comments":         ["api/organise", { GET: "GET_comments", POST: "POST_comment" }],
  "comments/[id]":                  ["api/organise", { PATCH: "PATCH_comment", DELETE: "DELETE_comment" }],
  "folders":                        ["api/organise", { GET: "GET_folders", POST: "POST_folder" }],
  "folders/[id]":                   ["api/organise", { PATCH: "PATCH_folder", DELETE: "DELETE_folder" }],
  "folders/[id]/access":            ["api/organise", { PUT: "PUT_folderAccess" }],
  "tags":                           ["api/organise", { GET: "GET_tags" }],

  // --- transcript ---------------------------------------------------------
  "utterances/[id]":   ["api/transcript", { PATCH: "PATCH_utterance" }],
  "participants/[id]": ["api/transcript", { PATCH: "PATCH_participant" }],
  "summaries/[id]":    ["api/transcript", { GET: "GET_summary", PATCH: "PATCH_summary" }],

  // --- question answering -------------------------------------------------
  "sessions/[id]/chat": ["api/ask", { POST: "POST_sessionChat" }],
  "ask":                ["api/ask", { POST: "POST_ask" }],
  "chat":               ["api/ask", { GET: "GET_history" }],
  "action-items":       ["api/ask", { GET: "GET_actionItems" }],
  "action-items/[id]":  ["api/ask", { PATCH: "PATCH_actionItem" }],

  // --- assistant ----------------------------------------------------------
  "assistant/profile":                    ["api/assistant", { GET: "GET_profile", PUT: "PUT_profile" }],
  "assistant/kb":                         ["api/assistant", { POST: "POST_kb" }],
  "assistant/kb/[id]":                    ["api/assistant", { DELETE: "DELETE_kb", GET: "GET_kbUrl" }],
  "assistant/suggest":                    ["api/assistant", { POST: "POST_suggest" }],
  "assistant/recap":                      ["api/assistant", { POST: "POST_recap" }],
  "assistant/suggestions/[id]/feedback":  ["api/assistant", { POST: "POST_suggestionFeedback" }],

  // --- billing ------------------------------------------------------------
  "plans":            ["api/billing", { GET: "GET_plans" }],
  "billing/quota":    ["api/billing", { GET: "GET_quota" }],
  "billing/checkout": ["api/billing", { POST: "POST_checkout" }],
  "billing/topup":    ["api/billing", { POST: "POST_topup" }],
  "webhooks/psp":     ["api/billing", { POST: "POST_pspWebhook" }],

  // --- integrations and calendar ------------------------------------------
  "integrations":                   ["api/integrations", { GET: "GET_list" }],
  "integrations/[kind]":            ["api/integrations", { DELETE: "DELETE_disconnect" }],
  "integrations/[kind]/connect":    ["api/integrations", { POST: "POST_connect" }],
  "oauth/[kind]/callback":          ["api/integrations", { GET: "GET_callback" }],
  "calendar/events":                ["api/integrations", { GET: "GET_calendarEvents" }],
  "calendar/events/[id]/skip":      ["api/integrations", { POST: "POST_calendarSkip" }],
  "calendar/events/[id]/join":      ["api/integrations", { POST: "POST_calendarJoin" }],

  // --- account, preferences, team ----------------------------------------
  "profile":                 ["api/account", { PATCH: "PATCH_profile" }],
  "preferences":             ["api/account", { PATCH: "PATCH_preferences" }],
  "password":                ["api/account", { POST: "POST_changePassword" }],
  "notifications":           ["api/account", { GET: "GET_notifications" }],
  "notifications/read":      ["api/account", { POST: "POST_notificationsRead" }],
  "workspace":               ["api/account", { PATCH: "PATCH_workspace" }],
  "workspace/members":       ["api/account", { GET: "GET_members", POST: "POST_invite" }],
  "workspace/members/[id]":  ["api/account", { PATCH: "PATCH_member", DELETE: "DELETE_member" }],
  "workspace/audit":         ["api/account", { GET: "GET_audit" }],
  // Invitations and switching, FR-TEA-001–003. Invites were created and never
  // accepted — there was no endpoint to accept them.
  "workspace/invitations":             ["api/team", { GET: "GET_invitations" }],
  "workspace/invitations/[id]/accept": ["api/team", { POST: "POST_acceptInvitation" }],
  "workspace/invitations/[id]/decline":["api/team", { POST: "POST_declineInvitation" }],
  "workspaces":                        ["api/team", { GET: "GET_workspaces" }],
  "workspaces/[id]/activate":          ["api/team", { POST: "POST_activateWorkspace" }],
  // Inbound platform webhooks: WhatsApp STOP (FR-DLV-023), Zoom removal (FR-INT-014).
  "webhooks/whatsapp":                 ["api/webhooks", { GET: "GET_whatsappVerify", POST: "POST_whatsappInbound" }],
  "webhooks/zoom":                     ["api/webhooks", { POST: "POST_zoomEvents" }],
  // Prometheus scrape, §19. Bearer CRON_SECRET.
  "metrics":                           ["api/metrics", { GET: "GET_metrics" }],
  // Self-service subscription management, FR-BIL-012/013/015.
  "billing/subscription":              ["api/subscription", { GET: "GET_subscription" }],
  "billing/cancel":                    ["api/subscription", { POST: "POST_cancel" }],
  "billing/resume":                    ["api/subscription", { POST: "POST_resume" }],
  "billing/portal":                    ["api/subscription", { POST: "POST_portal" }],
  "billing/invoices":                  ["api/subscription", { GET: "GET_invoices" }],
  "billing/refund":                    ["api/subscription", { POST: "POST_refund" }],
  "account/export":          ["api/account", { GET: "GET_export" }],
  "account":                 ["api/account", { DELETE: "DELETE_account" }],

  // --- operations ---------------------------------------------------------
  "health":        ["api/ops", { GET: "GET_health" }],
  // GET for platform schedulers (Vercel Cron) that cannot POST.
  "jobs/run":      ["api/ops", { POST: "POST_jobsRun", GET: "GET_jobsRun" }],
  "media/[...path]": ["api/ops", { GET: "GET_media", PUT: "PUT_media" }],

  // ------------------------------------------------------------------------
  // Additions by work area. Each area appends only under its own marker, so
  // parallel edits never touch the same lines.
  // ------------------------------------------------------------------------
  // --- [pipeline] capture, bots, calendar, integrations --------------------
  // C1: live transcripts for supported bot providers and browser sessions.
  "sessions/[id]/live":                ["api/capture", { GET: "GET_live", POST: "POST_live" }],
  // FR-CAP-024 incremental browser upload: signed PUT URLs per (session, chunk_seq).
  "sessions/[id]/chunks":              ["api/capture", { POST: "POST_chunks" }],
  // FR-CAP-003: recall a dispatched bot, or ask a recording bot to leave now.
  "sessions/[id]/cancel":              ["api/capture", { POST: "POST_cancel" }],
  // FR-CAP-033: would this duration fit the remaining quota?
  "sessions/upload/check":             ["api/capture", { POST: "POST_uploadCheck" }],
  // FR-CAP-041: first-use acceptance of consent responsibility.
  "capture/consent":                   ["api/capture", { GET: "GET_consent", POST: "POST_consent" }],
  // FR-ASR-005/006: custom vocabulary and harvested suggestions.
  "vocabulary":                        ["api/vocabulary", { GET: "GET_vocabulary", POST: "POST_vocabulary" }],
  "vocabulary/[id]":                   ["api/vocabulary", { DELETE: "DELETE_vocabulary" }],
  "vocabulary/suggestions/[id]/accept": ["api/vocabulary", { POST: "POST_acceptSuggestion" }],
  "vocabulary/suggestions/[id]/dismiss": ["api/vocabulary", { POST: "POST_dismissSuggestion" }],
  // §8.2, §15.4: authenticated MeetStream callbacks and legacy Vexa webhooks.
  "webhooks/bots":                     ["api/webhooks", { POST: "POST_botEvents" }],
  "webhooks/meetstream/transcript":     ["api/meetstream-live", { POST: "POST_meetstreamTranscript" }],
  "webhooks/meetstream/events":         ["api/meetstream-live", { POST: "POST_meetstreamEvents" }],
  // Attendee bot-level webhooks: state changes, live transcript, participants.
  "webhooks/attendee":                 ["api/attendee-webhook", { POST: "POST_attendeeWebhook" }],
  "webhooks/attendee/zoom-tokens":     ["api/attendee-webhook", { POST: "POST_attendeeZoomTokens" }],
  // Skribby bot webhooks: status changes (live data is read from its WebSocket snapshot).
  "webhooks/skribby":                  ["api/skribby-webhook", { POST: "POST_skribbyWebhook" }],
  // Meetings added, edited and deleted in Wiss only — never written to the
  // provider (FR-INT-002) — and "sync now" for the caller's own calendars.
  "calendar/events":                   ["api/integrations", { GET: "GET_calendarEvents", POST: "POST_calendarEvent" }],
  "calendar/events/[id]":              ["api/integrations", { PATCH: "PATCH_calendarEvent", DELETE: "DELETE_calendarEvent" }],
  "calendar/sync":                     ["api/integrations", { POST: "POST_calendarSync" }],
  // A past calendar meeting nobody recorded, opened as a failed session (not_recorded).
  "calendar/events/[id]/session":      ["api/integrations", { POST: "POST_calendarSession" }],
  // --- [meetings] workspace, transcript, ask, exports, sharing -------------
  // C13: status and stage changes as server-sent events.
  "sessions/[id]/events":              ["api/sessions", { GET: "GET_events" }],
  // FR-MTG-004: the stored recording as a download (Content-Disposition).
  "sessions/[id]/audio":               ["api/sessions", { GET: "GET_audio" }],
  // FR-MTG-002: cached silences for skip-silence; queues the job on first ask.
  "sessions/[id]/silences":            ["api/sessions", { GET: "GET_silences" }],
  "sessions/[id]/participants":        ["api/sessions", { GET: "GET_participants" }],
  // FR-SUM-012/014: add an action item; export a meeting's items.
  "sessions/[id]/action-items":        ["api/ask", { POST: "POST_actionItem" }],
  "sessions/[id]/action-items/export": ["api/ask", { GET: "GET_sessionActionItemsExport" }],
  "action-items/export":               ["api/ask", { GET: "GET_actionItemsExport" }],
  // §10.5: make a summary version the one shown, sent and exported.
  "summaries/[id]/adopt":              ["api/transcript", { POST: "POST_adoptSummary" }],
  // --- [assistant-delivery] assistant, delivery, notifications -------------
  // Knowledge-base upload by signed URL: the file bypasses the API body limit.
  "assistant/kb/upload":            ["api/kbUpload", { POST: "POST_kbUpload" }],
  "assistant/kb/[id]/complete":     ["api/kbUpload", { POST: "POST_kbComplete" }],
  // The live assistant channel, §12.1 over SSE + POST (realtime/hub.ts says why).
  "sessions/[id]/assistant":           ["api/assistant", { GET: "GET_sessionAssistant", PATCH: "PATCH_sessionAssistant" }],
  "sessions/[id]/assistant/stream":    ["api/assistant", { GET: "GET_assistantStream" }],
  "sessions/[id]/assistant/events":    ["api/assistant", { POST: "POST_assistantEvent" }],
  "sessions/[id]/assistant/notes":     ["api/assistant", { GET: "GET_liveNotes" }],
  "assistant/preview":                 ["api/assistant", { POST: "POST_preview" }],
  // Recipients, the one-time confirmation and sending, FR-DLV-001–004, C20.
  "sessions/[id]/recipients":          ["api/delivery", { GET: "GET_recipients", PUT: "PUT_recipients" }],
  "sessions/[id]/recipients/confirm":  ["api/delivery", { POST: "POST_confirmRecipients" }],
  "sessions/[id]/deliveries":          ["api/delivery", { POST: "POST_sendNow" }],
  "delivery/settings":                 ["api/delivery", { GET: "GET_settings", PUT: "PUT_settings" }],
  "delivery/whatsapp":                 ["api/delivery", { POST: "POST_whatsapp", DELETE: "DELETE_whatsapp" }],
  "delivery/suppressions":             ["api/delivery", { GET: "GET_suppressions", POST: "POST_suppression" }],
  "delivery/suppressions/[id]":        ["api/delivery", { DELETE: "DELETE_suppression" }],
  // Public: RFC 8058 one-click unsubscribe, the email webhook, FR-INT-022 (C12).
  "unsubscribe":                       ["api/delivery", { GET: "GET_unsubscribe", POST: "POST_unsubscribe" }],
  "webhooks/email":                    ["api/delivery", { POST: "POST_emailWebhook" }],
  "public/phone-deletion":             ["api/delivery", { POST: "POST_phoneDeletion" }],
  // --- [account] auth, onboarding, settings, team --------------------------
  // Verification (FR-AUTH-002), re-authentication, and the reset page's own
  // status read (FR-AUTH-004). A repeated key replaces the entry above it.
  "auth/verify":                     ["api/auth", { POST: "POST_verify" }],
  "auth/verify/resend":              ["api/auth", { POST: "POST_verifyResend" }],
  "auth/reauth":                     ["api/auth", { POST: "POST_reauth" }],
  "auth/reset/confirm":              ["api/auth", { GET: "GET_resetStatus", POST: "POST_resetConfirm" }],
  "auth/mfa/recovery-codes":         ["api/mfa", { POST: "POST_mfaRecoveryCodes" }],
  "auth/mfa/recover":                ["api/mfa", { POST: "POST_mfaRecover" }],
  // Resumable onboarding (FR-ONB-008) and the plan choice after the first summary (FR-ONB-012).
  "onboarding/progress":             ["api/auth", { PUT: "PUT_onboardingProgress" }],
  "onboarding/plan-choice":          ["api/auth", { GET: "GET_planChoice", POST: "POST_planChoice" }],
  "profile/avatar":                  ["api/account", { POST: "POST_avatarUpload", DELETE: "DELETE_avatar" }],
  "profile/avatar/complete":         ["api/account", { POST: "POST_avatarComplete" }],
  // Active sessions (§20) and the asynchronous archive (§21.3).
  "account/sessions":                ["api/account", { GET: "GET_authSessions" }],
  "account/sessions/revoke-others":  ["api/account", { POST: "POST_revokeOtherSessions" }],
  "account/sessions/[id]":           ["api/account", { DELETE: "DELETE_authSession" }],
  "account/export":                  ["api/account", { GET: "GET_export", POST: "POST_exportRequest" }],
  "account/deletion":                ["api/account", { GET: "GET_deletion" }],
  // Teams: resend, leave, and the auto-join disclosure at sign-up (FR-TEA-003/004).
  "workspace/members/[id]/resend":   ["api/team", { POST: "POST_resendInvitation" }],
  "workspaces/[id]/leave":           ["api/team", { POST: "POST_leaveWorkspace" }],
  "public/autojoin":                 ["api/team", { GET: "GET_publicAutojoin" }],
  // --- [billing] plans, quota, subscription --------------------------------
  // The exact charge and date before the card (FR-BIL-016), extra seats (C7,
  // FR-TEA-008), auto-recharge (FR-BIL-004), the billing profile and Israeli
  // tax documents (FR-BIL-015), refundable purchases (FR-BIL-013).
  "billing/checkout/quote":            ["api/billing", { GET: "GET_checkoutQuote" }],
  // The pay press in the payment form, recorded as consent to the terms (§14).
  "billing/checkout/consent":          ["api/billing", { POST: "POST_checkoutConsent" }],
  // A plan switch: what it charges today and the card, before the CVC is asked.
  "billing/switch/preview":            ["api/billing", { POST: "POST_switchPreview" }],
  // The plan read back from the provider the moment a payment succeeds.
  "billing/sync":                      ["api/billing", { POST: "POST_billingSync" }],
  "billing/seats":                     ["api/subscription", { POST: "POST_seats" }],
  "billing/auto-recharge":             ["api/subscription", { GET: "GET_autoRecharge", PUT: "PUT_autoRecharge" }],
  "billing/profile":                   ["api/subscription", { GET: "GET_profile", PUT: "PUT_profile" }],
  "billing/payment-method":            ["api/subscription", { GET: "GET_paymentMethod" }],
  "billing/charges":                   ["api/subscription", { GET: "GET_charges" }],
  "billing/tax-documents":             ["api/subscription", { GET: "GET_taxDocuments" }],
  "billing/tax-documents/[id]":        ["api/subscription", { GET: "GET_taxDocument" }],
  // --- [ops] platform, privacy, operations ---------------------------------
  // §17.4: dead letters, listed and replayed (scripts/ops.mjs). Bearer CRON_SECRET.
  "jobs/dead":                         ["api/ops", { GET: "GET_deadLetters" }],
  "jobs/replay":                       ["api/ops", { POST: "POST_jobsReplay" }],
  // §4.5: re-encrypt stored secrets under the active KMS key. Bearer CRON_SECRET.
  "ops/rotate-keys":                   ["api/ops", { POST: "POST_rotateKeys" }],
  // One summary template to any number, to test WhatsApp delivery. Bearer CRON_SECRET.
  "ops/whatsapp-test":                 ["api/ops", { POST: "POST_whatsappTest" }],
  // Hebrew transcription diagnostics (api/diagnostics.ts). Bearer CRON_SECRET.
  // Raw Skribby live snapshots: arm/list/disarm, a session's snapshots, the analysis.
  "ops/live-capture":                  ["api/diagnostics", { GET: "GET_liveCapture", POST: "POST_liveCapture", DELETE: "DELETE_liveCapture" }],
  "ops/live-capture/[session]":        ["api/diagnostics", { GET: "GET_liveCaptureSession" }],
  "ops/live-capture/[session]/analysis": ["api/diagnostics", { GET: "GET_liveCaptureAnalysis" }],
  // The recogniser bake-off: start and list runs, the report, ratings and references.
  "ops/asr-bakeoff":                   ["api/diagnostics", { GET: "GET_asrBakeoffs", POST: "POST_asrBakeoff" }],
  "ops/asr-bakeoff/[run]":             ["api/diagnostics", { GET: "GET_asrBakeoff" }],
  "ops/asr-bakeoff/[run]/ratings":     ["api/diagnostics", { POST: "POST_asrBakeoffRatings" }],
  "ops/asr-bakeoff/[run]/reference":   ["api/diagnostics", { PUT: "PUT_asrBakeoffReference" }],
  // §22.3: the caller's workspace feature flags.
  "flags":                             ["api/ops", { GET: "GET_flags" }],
  // NFR-047 media retention (C11) and NFR-044 consent records.
  "privacy/retention":                 ["api/privacy", { GET: "GET_retention", PUT: "PUT_retention" }],
  "privacy/consent":                   ["api/privacy", { POST: "POST_consent" }],
  "privacy/marketing-consent":         ["api/privacy", { POST: "POST_marketingConsent" }],
  "privacy/marketing-attribution":     ["api/privacy", { POST: "POST_marketingAttribution" }],

  // --- [admin] platform-admin dashboard (/admin). Read-only, cross-tenant,
  // gated per-request by the ADMIN_EMAILS allowlist (api/admin.ts).
  "admin/overview":                    ["api/admin", { GET: "GET_adminOverview" }],
  "admin/funnel":                      ["api/admin", { GET: "GET_adminFunnel" }],
  "admin/onboarding":                  ["api/admin", { GET: "GET_adminOnboarding" }],
  "admin/series":                      ["api/admin", { GET: "GET_adminSeries" }],
  "admin/users":                       ["api/admin", { GET: "GET_adminUsers" }],
  "admin/meetings":                    ["api/admin", { GET: "GET_adminMeetings" }],
  "admin/usage":                       ["api/admin", { GET: "GET_adminUsage" }],
  "admin/calendar":                    ["api/admin", { GET: "GET_adminCalendar" }],
};

let written = 0;

for (const [route, [module, methods]] of Object.entries(ROUTES)) {
  const dir = path.join(base, route);
  await mkdir(dir, { recursive: true });

  const names = [...new Set(Object.values(methods))];
  const aliases = Object.entries(methods)
    .map(([verb, name]) => (verb === name ? `export { ${name} };` : `export { ${name} as ${verb} };`))
    .join("\n");

  // Serverless hosts end an invocation at a duration limit. The job runner
  // (it time-boxes itself to 240 s — api/ops.ts) and the long-lived streams ask
  // for 300 s, the most every Vercel plan grants; the rest keep the default.
  const maxDuration = {
    "jobs/run": 300,
    "sessions/[id]/events": 300,
    "sessions/[id]/assistant/stream": 300,
    "sessions/[id]/assistant/events": 180,
    "sessions/[id]/chat": 300,
    "ask": 300,
    // Reads up to thousands of stored snapshots; scores every pair of engines.
    "ops/live-capture/[session]/analysis": 300,
    "ops/asr-bakeoff/[run]": 300,
  }[route];
  const durationLine = maxDuration
    ? `// Long-running on serverless hosts: see scripts/gen-routes.mjs.\nexport const maxDuration = ${maxDuration};\n`
    : "";

  const file = `// Generated by scripts/gen-routes.mjs — edit the handler, not this file.
// ${route} → src/lib/server/${module}.ts
import { ${names.join(", ")} } from "@/lib/server/${module}";

// Node, not edge: pg sockets, node:crypto and the storage driver all need it.
export const runtime = "nodejs";
// Every endpoint reads request-scoped identity, so none of them are static.
export const dynamic = "force-dynamic";
${durationLine}
${aliases}
`;

  await writeFile(path.join(dir, "route.ts"), file, "utf8");
  written++;
}

console.log(`${written} route files written under src/app/api/v1/`);
