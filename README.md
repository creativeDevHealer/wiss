# Meeting intelligence platform

Hebrew-first meeting intelligence: a bot joins video meetings, the recording is
transcribed, and the user gets grounded summaries, action items, cross-meeting
answers and — on paid plans — live coaching while the meeting runs.

Built to `MeetingPlatformTechnicalDesign.pdf` (architecture, schema, pipeline,
API contract) against `wiss clone.pdf` (functional and non-functional
requirements). Section references in the code (`§7.1`) point at the first;
`FR-`/`NFR-` identifiers at the second.

Next.js 16 · React 19 · Tailwind 4 · Postgres 17 (Supabase) · TypeScript ·
Skribby meeting bots · ffmpeg.

The interface is Hebrew (right-to-left) by default and fully available in
English (left-to-right), chosen per user in Settings → General and independent
of each meeting's transcription language (NFR-004). Strings live in
`src/lib/i18n/dictionaries/` — the core dictionaries plus one file per product
area (`areas/meetings.ts`, `capture.ts`, `platform.ts`); the English side must
mirror the Hebrew shape exactly or the typecheck fails.

## Run

```bash
npm install
cp .env.example .env      # fill in DATABASE_URL, AUTH_SECRET, KMS_KEY_ID
npm run setup             # migrations, storage buckets, capability report
npm run dev               # http://localhost:3000
npm run worker            # the pipeline, in a second terminal (or a 1-minute cron on /api/v1/jobs/run)
```

`dev` and `build` are pinned to `--webpack`. Turbopack currently fails on this
machine with `EBUSY … rename server-reference-manifest.json` (a Windows file
lock, not a code problem). `npm run dev:turbo` tries Turbopack anyway.

Without provider keys, set `USE_STUB_PROVIDERS=true` and `STORAGE_DRIVER=local`
to exercise the whole pipeline against deterministic fixtures. Both are explicit
opt-ins — see [Configuration fails loudly](#configuration-fails-loudly).

| | |
|---|---|
| `npm test` | end-to-end checks against the running server and a real database |
| `npm run test:rls` | tenancy and authorization checks (§23.3), straight against the policies |
| `npm run test:unit` | pure-function unit tests (§23.1) — no database |
| `npm run test:contract` | provider adapters against recorded fixtures (§23.4) — no network |
| `npm run test:e2e` | Playwright browser flows + axe accessibility checks (§18.4) |
| `npm run check:tenancy` | fails on any service-pool query without a tenancy annotation (§5.3) |
| `npm run lint:logical` | fails on physical left/right in UI code (NFR-002) |
| `npm run routes` | writes `src/app/api/v1/**/route.ts` from its route table — never edit those by hand |
| `npm run migrate` | apply pending migrations · `migrate:status` to list them |
| `npm run psql "…"` | one-off query, as the owner |
| `node scripts/ops.mjs …` | operator commands for the runbooks — see [docs/runbooks.md](docs/runbooks.md) |
| `node scripts/meetstream-setup.mjs [--apply] [--local] [--check]` | configures MeetStream from `.env.production`; optional local copy and read-only API check |
| `node scripts/eval-asr.mjs <corpus>` | WER / CER / entity WER per segment, Hebrew-normalised (§23.6) |
| `node scripts/eval-summaries.mjs …` | schema, citation and action-item metrics against their gates (§23.5) |

CI (`.github/workflows/ci.yml`) runs the typecheck, the tenancy check, the
logical-properties lint, the unit and contract suites, the build, every
migration (twice — they must be idempotent) followed by the RLS suite, the
end-to-end suite, and Playwright with axe — the last three against a local
Supabase stack with stub providers.

## Architecture

```
browser ──▶ /api/v1/*  ─── withUser() ──▶ Postgres         RLS enforced,
               │   ▲                      (role wiss_api)   §5.2
               │   └── SSE: session progress, chat, live assistant
               ├── signed PUT ──────────▶ object store      media never
               │                                            transits the API
               └── enqueue ─────────────▶ jobs.queue
                                              │
scheduler ─▶ /api/v1/jobs/run ─ workers ──────┘            RLS bypassed,
                                  │                         tenant-scoped by
                                  ▼                         payload, §5.3
             MeetStream bots · ffmpeg · ASR (Deepgram / OpenAI) · LLM · embeddings ·
             email (Resend) · WhatsApp (Meta / Twilio) · PSP (Stripe)
```

Five design principles from §1.3 decide the arguments, in priority order:

1. **Never lose captured media.** A meeting cannot be re-run. Media is durable
   before anything else touches it, and every stage after capture is re-runnable
   from what is stored.
2. **Authorization is enforced at the data layer.** Row-level security in the
   database, not filtering in application code — including model retrieval.
3. **Every model output is grounded and attributable.** Summaries, action items
   and answers carry citations to transcript spans, stored alongside the text.
4. **External calls are idempotent and retryable.** Every dispatch, send and
   charge carries an idempotency key; every consumer tolerates duplicates.
5. **Failure is a state, not an exception.** Every failure is persisted with a
   code from a closed set, and every non-terminal state has a dwell limit.

### Where things live

```
src/lib/server/
  env.ts          all configuration, declared once, fails loudly
  db.ts           the two pools — withUser (RLS) and withService (bypass)
  problem.ts      RFC 9457 responses + the closed failure set (appendix 25.1)
  http.ts         §16.1 conventions: idempotency, pagination, shared rate limits
  auth.ts         identity via Supabase, verification gate, the request principal
  kms.ts crypto.ts  envelope encryption (per-record data keys), ULIDs
  storage.ts      buckets, path scheme, signed URLs (§6)
  media.ts        ffmpeg: probe, canonical FLAC, playback, ASR windows, clips, silences
  hebrew.ts       §9.4 normalisation and the search-folding key
  documents.ts    knowledge-base text extraction (PDF, DOCX, DOC, CSV, TXT, JSON)
  quota.ts        the hold/consume/release ledger (§14)
  jobs.ts         queue, retry policies, schedules (§17)
  sessions.ts     the one state machine every capture path converges on (§7)
  participants.ts speaker names from the bot, calendar attendee emails, workspace members
  understand.ts   summarisation, extraction, the §10.2 validation pipeline
  retrieval.ts    chunking, hybrid search, the citation gate (§11)
  prompts.ts      versioned prompts and their schemas (§10.1)
  notify.ts       in-app + email notifications, per-event per-channel preferences
  realtime/       the live assistant: trigger pipeline, rate limits, SSE hub (§12)
  workers/        every queue handler, one module per area, merged by index.ts
  adapters/       bot (Skribby; Attendee, MeetStream, legacy Vexa), ASR, LLM, embeddings, delivery, PSP — each behind an interface
  api/            route handlers, bound to paths by scripts/gen-routes.mjs

src/lib/
  store.tsx       client cache of server-owned data, and the API client
  usePlans.ts     live plans and entitlements from GET /plans — the one source for every screen
  i18n/           interface language (Hebrew default, English), useT()/getT()
  format.ts       durations, dates, status and failure-code labels
```

`src/app/api/v1/**/route.ts` is **generated** by `scripts/gen-routes.mjs` from a
single map. Edit the handler in `src/lib/server/api/`, not the route file, and
re-run the generator to add an endpoint.

## Routes

| Route | Screen |
|---|---|
| `/` | Signed-out landing; signed-in visitors go to the dashboard |
| `/login` `/register` `/reset` `/reset/confirm` `/verify` `/mfa` | Auth: email + password, Google, email verification, TOTP with recovery codes |
| `/invite/[id]` | Accepting a workspace invitation |
| `/onboarding` | Resumable first run, ending on the first capture |
| `/dashboard` | Capture controls, cross-meeting Ask, calendar, quota, guided tour |
| `/meetings` · `/meetings/[id]` | Archive; transcript and summary workspace with synced playback |
| `/live/[id]` | Live transcript and the real-time assistant for a meeting in progress |
| `/record` `/upload` | Browser capture (chunked, crash-safe) and batch file upload |
| `/assistant` | Real-time assistant configuration and knowledge base |
| `/settings?tab=…` | Seven independently addressable tabs |
| `/pricing` `/checkout` `/billing/invoices/[id]` | Plans from live data, hosted checkout, Israeli tax invoices |
| `/deliveries/confirm/[id]` `/deliveries/unsubscribe` | "All participants" confirmation; one-click unsubscribe |
| `/docs` `/support` `/privacy` `/terms` `/accessibility` `/data-deletion` | Public |

`src/middleware.ts` keeps signed-out visitors off the application shell and
sends accounts that haven't finished onboarding back to it. It is a
cookie-presence check on the edge runtime and **not** an authorization control —
every route handler calls `requirePrincipal` and every query runs under RLS.

## The API

`/api/v1`, snake_case on the wire to match the database, cursor pagination,
`Idempotency-Key` honoured on every mutating endpoint (24 h, body-hashed),
RFC 9457 problem details, and `RateLimit-*` headers from a Postgres-backed
limiter with separate buckets for auth, dispatch and AI. All of it lives in
`http.ts`; a handler that reimplements one of these will drift from the others.

```
POST /sessions/dispatch              send a bot to a link (Zoom, Meet, Teams)
POST /sessions/upload[/check]        quota check, reserve + signed upload URL
POST /sessions/record                browser capture; chunks via /sessions/:id/chunks
POST /sessions/:id/upload-complete   the durability boundary
GET  /sessions/:id/live              live transcript (bot or browser)
GET  /sessions/:id/events            SSE: status and stage changes
GET  /sessions                       ?q=&from=&to=&source=&status=&participant=&folder_id=&tag=&cursor=
GET  /sessions/:id                   ?include=utterances
POST /sessions/:id/chat              grounded answer, scoped to one meeting (SSE when asked)
POST /ask                            grounded answer, across everything readable
GET  /billing/quota                  period, entitled, consumed, held, remaining
POST /webhooks/{bots,psp,email,zoom,whatsapp}   signature-verified, deduplicated, applied off the request path
GET  /health                         what this deployment can actually do
```

`GET /api/v1/health` is the one to check after a deploy: it names every
capability — bots, transcription, transcoder, email, WhatsApp, billing, tax
invoices, calendar — and which are unconfigured.

## Configuration fails loudly

The prototype this replaces fell back to a local JSON file whenever the database
was unconfigured, so a production deploy with a missing variable looked healthy
while writing to a container's ephemeral disk. That behaviour is gone:

- A missing **required** variable throws on first use.
- A missing **optional** variable disables its feature, the interface says so
  where the feature would be, and `/api/v1/health` names it.
- Stubs and the local storage driver are opted into **by name**, never selected
  by an absent credential. An unconfigured WhatsApp or email channel settles its
  deliveries as failed with `not_configured` — never as a silent "sent".

## What the pipeline does

```
scheduled → dispatching → joining → waiting_room → capturing → captured
          → transcribing → transcribed → summarising → ready
```

One state machine, four capture paths (calendar auto-join, link, browser,
upload), guarded transitions (`update … where status = $expected`), and a dwell
limit on every non-terminal state so nothing sits in "processing" forever — a
stage past its §5.3 ceiling is marked delayed and the workspace says so.
Failures carry a code from the closed set in appendix 25.1 — never a raw
provider string.

**Meeting bots use Skribby** (`BOT_PROVIDER=skribby`). Bots join Zoom, Teams and
Meet as guests through the web client, so no Zoom Marketplace app is needed for
meetings other accounts host. Live lines come from a realtime model
(`SKRIBBY_TRANSCRIPTION_MODEL`, Soniox by default) and are read from Skribby's
WebSocket snapshot on each poll; status changes arrive by signed webhook, with
capture_scan polling as the backstop. See the Skribby section of
[docs/runbooks.md](docs/runbooks.md). Meetings dispatched under an earlier
provider finish with it.

**MeetStream (an earlier provider).** Dispatch sends a stable session deduplication
key so sequential retries return the same bot. The provider does not serialize
simultaneous first requests; dispatch must remain on the job queue.
Bots send `BOT_IMAGE_URL` (the Wiss meeting cover at
`/brand/wiss-meeting-cover-video.png` by default) to their camera tile on admission.
This opaque 1920x1080 PNG is lightly denoised and sharpened for video encoding;
the original 3840x2160 artwork remains at `/brand/wiss-meeting-cover-2k.png`.
Deploy the public image before starting a bot so MeetStream can fetch it without
authentication. The same URL is supplied as `bot_image_url`, but it does not
replace Google Meet's small participant-list avatar for guest bots. Google Meet
continues to use the participant's initial; a real photo requires a signed-in
Google account. Guest joining remains enabled. See
[MeetStream's Google Meet guide](https://docs.meetstream.ai/guides/platforms/google-meet).
An HD source image does not guarantee an HD camera stream: sender encoding,
network adaptation and the viewer's receive-resolution setting still apply.
Bots request video only for plans with the `video` entitlement; other plans
remain audio-only. English and Hebrew meetings enable MeetStream's Deepgram
Nova-3 streaming when `MEETSTREAM_LIVE_TRANSCRIPTION=true` (default), `APP_URL`
is public HTTPS and `MEETSTREAM_CALLBACK_SECRET` is configured.
Apply migration `0049_live_transcripts.sql` before deploying this path.
Committed phrases are stored behind owner-only RLS and polled every three
seconds by the live assistant, including its compact window. If the account's
native streaming provider is unavailable, the optional signed PCM bridge in
`services/meeting-recorder` feeds `ASR_STREAM_PROVIDER` while preserving
post-call transcription. Browser live transcription is unchanged. See
[MeetStream live transcription](https://docs.meetstream.ai/guides/transcription-recordings/live-transcription).
Streaming bots do not emit `bot.done`; the adapter checks audio readiness after
they stop, and Wiss still produces its final transcript from the full recording.
MeetStream enforces silence timeouts, while Wiss
enforces the plan's session cap on every platform.
Existing Vexa handles retain their provider for polling, stopping and retrieval.

On admission the bot posts an `/live/<session-id>/float` link in the meeting chat,
opening the compact assistant directly. The link contains no access token:
sign-in and session ownership are enforced on assistant context, streaming,
actions and live transcript endpoints, including for workspace admins. Other
participants may see the chat link but cannot access the owner's assistant.
The recording-notice preference controls only the notice text, not the invitation.
The meeting detail page no longer offers a separate live-transcript button.
MeetStream receives this text in `create_bot.bot_message`, so it posts at join
time without waiting for Wiss's callback worker or a `send_message` command.
Polling reads the persisted `BotMessage` (or the stored request's `bot_message`)
to avoid a second announcement: `send_message` goes out only when `get_chats`
is readable and shows the link missing, never merely because it is unavailable.
Bots without a native message get the admission-time `send_message` instead;
failed live chat commands are logged and do not stop recording.

Set `MEETSTREAM_API_KEY` in `.env.production`, then run
`node scripts/meetstream-setup.mjs --apply --local`. This selects the provider,
generates a callback secret and configures the public image in production and
local env files without printing credentials. Production deployment settings
must also receive these variables. Per-bot lifecycle callbacks are configured
automatically on HTTPS deployments, with a session-bound URL token because
MeetStream does not sign per-bot callbacks. Local HTTP development uses polling.
Optional workspace webhooks use `/api/v1/webhooks/bots?provider=meetstream` and
`MEETSTREAM_WEBHOOK_SECRET` from the dashboard. Their HMAC signature is verified
over the raw body. Events trigger an API status check; event data never sets
session state directly. Polling covers missed callbacks.

**Ingest** probes the real duration with ffmpeg (quota is held against it, not
the client's claim), stores the raw capture with its SHA-256, and writes a
canonical 16 kHz mono FLAC for the recogniser and a compressed playback copy.
**Transcription** runs on Deepgram (diarized, with custom vocabulary as key
terms) or OpenAI (windowed under the 25 MB cap), with a configurable fallback
recogniser; output is Hebrew-normalised (§9.4). Quota is consumed once, after a
usable transcript exists — a failed transcription is never charged.

Summaries pass a validation pipeline (§10.2) before they are stored — local
schema validation with one retry, citation existence, citation plausibility,
language — and are never partially written. A citation pointing at an unrelated
utterance is rejected, because a fabricated citation is worse than none. A
summary the user edited stays the primary version; regeneration is offered
beside it.

## Icons

**Iconsax** (`iconsax-reactjs`, MIT), Linear variant throughout.

Every component imports from `@/components/icons` — a single module that maps
Iconsax's vendor names onto names describing what each icon *means* here
(`Mic` → `Microphone2`, `Home` → `Home2`, `Settings` → `Setting2`, `Search` →
`SearchNormal1`). Call sites stay readable, and swapping icon sets again is a
one-file change.

Props are `variant` (`Linear` default, plus `Outline`/`Bold`/`Bulk`/`Broken`/
`TwoTone`), `color` (defaults to `currentColor`, so icons inherit text colour)
and `size`; everything else spreads onto the `<svg>`, so `className` works.
There is no `strokeWidth` — weight is baked per variant, which is what keeps
the set optically consistent.

The sidebar's nav glyphs are filled (`variant="Bold"`); the top bar and rail
stay Linear. `Close` is `Add` rotated 45° and `Check` is `TickCircle` Bold,
because Iconsax has no bare ✕ or tick. `components/icons/brands.tsx` holds
hand-drawn Zoom, Google Calendar, WhatsApp, Meet and Gmail marks — swap in the
official assets from each provider's brand kit before shipping.

## Typeface

**Talent FS**, self-hosted through `next/font/local` with a metric-matched
fallback, so there is no third-party font request and no layout shift. Both cuts
carry alef–tav, A–Z, digits and ₪ in one file, so a Hebrew sentence containing a
Latin product name never changes font mid-line (NFR-003).

Talent FS ships **Light (300) and Regular (400) only**; anything heavier is
synthesised by the browser, so the real weight scale is three steps
(`--weight-body` / `--weight-emphasis` / `--weight-heading` in `globals.css`).
The fix is the missing cuts: drop the `.ttf`s into `public/fonts/`, convert to
WOFF2 into `src/fonts/`, and add them to the `src` array in `layout.tsx`.
Talent FS is a commercial typeface — confirm the licence covers web embedding.

## Brand assets

`public/brand/` is generated from the two supplied lockups, resampled onto one
542×215 canvas with the mark aligned, so swapping theme changes pixels and
nothing else. The swap is CSS-only (`.brand-logo-light` / `.brand-logo-dark`),
covering light, dark and system with no flash on load.

## Deliberate departures from the benchmark

Each of these is a defect the requirements spec records and forbids
reproducing; the layout is unchanged, only the behaviour.

| Benchmark | Here | Requirement |
|---|---|---|
| Summary recipients default to *all participants* | Kept as the reference shows (owner's decision, overriding FR-ONB-005); the first all-participants send still lists the addresses and waits for confirmation | FR-ONB-005, FR-DLV-003 |
| Every plan renders `0₪` | Prices from live plan data; a missing price is an error state that blocks checkout | FR-BIL-011 |
| Seats: 3 on pricing, 5 in team settings | One number from `app.plans` | FR-TEA-009 |
| Role silently writes first-person business context | Written as a labelled draft, excluded from prompts until confirmed | FR-RTA-014 |
| Mic-only is the recording default | Mic + system is the default, marked *recommended* | FR-CAP-020 |
| Onboarding ends on a card wall | Kept as the reference shows (owner's decision, overriding FR-ONB-012): step 9/9 offers the 7-day Pro trial or continuing free; the choice is recorded, so the dashboard's plan prompt doesn't ask again | FR-ONB-012/013 |
| Calendar requested five times | Once in onboarding, once as a dismissible dashboard prompt | FR-ONB-014 |
| Language policy differs between settings and FAQ | One sentence, one source (`src/lib/language-policy.ts`) | FR-ASR-004 |

## Known limits and deviations

These are decisions or external constraints, not missing code:

- **Live assistant transport is SSE + POST, not a WebSocket** (§12.1). Next.js
  route handlers cannot upgrade connections; the protocol messages are the same.
- **Meeting-chat announcement on join** (FR-CAP-042) uses MeetStream's native
  `bot_message` field and respects host chat permissions. The user's announcement
  preference controls the recording notice; the assistant invitation remains.
- **Bot transcript previews** support English through MeetStream's Nova-2
  streaming path. Hebrew and bots created in batch mode remain post-meeting only.
  Live webhooks are best-effort; final transcription uses the full recording.
- **Password hashing** is Supabase's bcrypt at cost 10; FR-AUTH-003 asks for ≥ 12
  and hosted Supabase does not expose the cost. See `supabase/README.md`.
- **Payments run on Stripe** behind `adapters/psp.ts`. FR-BIL-014 asks for an
  Israeli processor; adding one is a second adapter once one is chosen. Tax
  invoices are issued in-app, without Tax Authority allocation numbers.
- **Browser live-transcript previews** are held per web process; a multi-instance
  deployment can show a partial preview. The stored transcript is unaffected.
- **Recogniser quality on Hebrew** is unmeasured: choose Deepgram vs. OpenAI
  after running `scripts/eval-asr.mjs` on a real Hebrew corpus (§23.6).
- **The content security policy still allows inline scripts** (§20.2). A
  per-request nonce removes that, at the cost of rendering every page per
  request; the trade-off is written up in `next.config.ts`.
- **Heading weights are synthesised** (NFR-003): Talent FS ships only Light and
  Regular. Real Medium/Bold need the extra cuts and a web licence.
- **Rate-limit numbers are starting values** (auth: 60 per IP and 10 per address
  per 5 minutes; AI: 30 per minute per user) — tune them for production traffic;
  `RATE_LIMIT_SCALE` scales them all.

## Credentials

Code paths exist for all of these; set them and the capability turns on
(`/api/v1/health` lists what is missing):

| Capability | Variables |
|---|---|
| Meeting bots | `BOT_PROVIDER=meetstream`, `MEETSTREAM_API_KEY`, `MEETSTREAM_CALLBACK_SECRET`, public HTTPS `BOT_IMAGE_URL`; optional `MEETSTREAM_WEBHOOK_SECRET` for workspace webhooks |
| Transcription | `ASR_BATCH_PROVIDER` (`deepgram`/`openai`), `DEEPGRAM_API_KEY` and/or `ASR_API_KEY`, optional `ASR_FALLBACK_PROVIDER` |
| Summaries, chat, assistant | `LLM_API_KEY` (+ model variables) |
| Object storage | `SUPABASE_SERVICE_ROLE_KEY` |
| Email | `RESEND_API_KEY`, `RESEND_WEBHOOK_SECRET` + SPF/DKIM/DMARC on the sending domain |
| WhatsApp | Meta `WHATSAPP_PHONE_ID`/`WHATSAPP_TOKEN`/`WHATSAPP_APP_SECRET` + approved template (`WHATSAPP_TEMPLATE_SUMMARY`), or Twilio + `TWILIO_CONTENT_SID_SUMMARY` |
| Payments and invoices | `STRIPE_*`, Stripe price ids on `app.plans`, `VAT_RATE_PERCENT`, `INVOICE_SUPPLIER_*` |
| Calendar / Zoom / Teams | `GOOGLE_CLIENT_*`, `MICROSOFT_CLIENT_*`, `ZOOM_CLIENT_*`, `ZOOM_WEBHOOK_SECRET_TOKEN` |
| Encryption keys | `KMS_PROVIDER`, `KMS_MASTER_KEYS`, `KMS_ACTIVE_KEY_ID` (legacy `KMS_KEY_ID` still decrypts) |
| Observability | `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_SERVICE_NAME`; alert rules in `ops/alerts.yml` |
| Legal pages | `LEGAL_ENTITY_*`, `PRIVACY_CONTACT_EMAIL`, `ACCESSIBILITY_COORDINATOR_*`, `HOSTING_PROVIDER`/`HOSTING_REGION`, `SUBPROCESSOR_REGIONS` |

WhatsApp meeting summaries are sent in Hebrew, regardless of the account
language. When a meeting is in English, the title and key points are translated
to Hebrew before sending. Meta must have an approved Hebrew summary template.

## Deploying to Vercel

The repository is ready for Vercel with the project's **Root Directory set to
`wiss-app`** (the parent folder holds the specs and assets).

- **The job runner is a cron.** `vercel.json` calls `/api/v1/jobs/run` every
  minute (Vercel sends `CRON_SECRET` as the Bearer token; the route accepts GET
  for this). Per-minute crons need a **Pro** plan — on Hobby, crons run once a
  day and the deploy rejects this schedule. On Hobby, remove the `crons` entry
  and call the endpoint every minute from an external scheduler instead
  (`curl -fsS -X POST -H "Authorization: Bearer $CRON_SECRET" https://<app>/api/v1/jobs/run`,
  or `npm run worker` on any always-on machine with `APP_URL` pointed at the
  deployment).
- **Time limits.** Each run stops claiming jobs after 240 s of its 300 s limit;
  what is left runs on the next tick. Streams (progress, chat, the live
  assistant) reconnect when the platform ends them.
- **Region.** Functions run in `iad1`, next to a Supabase project in
  `us-east-1`. Change `regions` in `vercel.json` if the database is elsewhere.
- **ffmpeg** ships inside the functions that need it (`outputFileTracingIncludes`
  in `next.config.ts`); `/api/v1/health` reports `transcoder: true` when it
  loaded.
- **Uploads never pass through a function** (Vercel caps request bodies at
  4.5 MB): media, recording chunks, avatars and knowledge-base documents all go
  to storage by signed URL.
- **Database connections.** Serverless instances multiply connections, and
  Supabase's session pooler (port 5432) admits 15. Use the **transaction
  pooler** — the same host on port **6543** — for `DATABASE_URL` on Vercel, with
  `DATABASE_POOL_MAX=2`. The application sets its role and user only inside
  transactions, which is what transaction pooling needs. Keep port 5432 for
  `npm run migrate`.
- **Storage must be `supabase`** (`STORAGE_DRIVER=supabase`): a function's disk
  is temporary. Run `npm run setup` once against the project to create the
  buckets.
- **Environment variables** go in Vercel → Settings → Environment Variables:
  everything from `.env` except `NODE_ENV` (Vercel sets it), with `APP_URL` and
  `NEXT_PUBLIC_APP_URL` set to the deployment's https address, and
  `HOSTING_PROVIDER=Vercel`, `HOSTING_REGION=iad1 (Washington, D.C.)`.
- **Callbacks to register** with the new address: Supabase → Authentication →
  URL Configuration (`https://<app>/**`); Google and Zoom OAuth redirect URIs
  (`/api/v1/oauth/google_calendar/callback`, `/api/v1/oauth/zoom/callback`), the
  Microsoft Entra Web redirect URI (`/api/v1/oauth/microsoft/callback`), and the
  matching `GOOGLE_REDIRECT_URI`, `MICROSOFT_REDIRECT_URI`, and `ZOOM_REDIRECT_URI`; MeetStream callbacks
  (`/api/v1/webhooks/bots`, configured per dispatch), Stripe (`/api/v1/webhooks/psp`),
  Resend (`/api/v1/webhooks/email`), Zoom (`/api/v1/webhooks/zoom`) and
  WhatsApp (`/api/v1/webhooks/whatsapp`).

## Before launch

- **Legal text.** `/privacy`, `/terms` and `/accessibility` are structured drafts
  generated from real configuration (sub-processors, storage inventory,
  retention); the prose, the controller's details and a signed DPA per provider
  are counsel's. Counsel should also approve the bot's display name, the
  recording-consent wording (`src/lib/recording-consent.ts`) and the WhatsApp
  opt-in text.
- **Stripe.** Register `<APP_URL>/api/v1/webhooks/psp`, enable the Customer
  Portal, and fill the price ids on `app.plans`.
- **Scheduling.** A once-a-minute cron on `/api/v1/jobs/run` (Bearer
  `CRON_SECRET`), or `npm run worker`.
- **Pin the database CA.** `DATABASE_CA_CERT` — the Supabase pooler's chain is
  otherwise accepted unverified.
- **Split the worker deployment.** Give the workers `DATABASE_URL_WORKER` and a
  separate host so the service credential is absent from the API's environment
  (§5.3).
- **Supabase dashboard.** Email templates using `token_hash`, OTP expiry 3600 s,
  TOTP enabled; `grant delete on auth.sessions to postgres` so signing out a
  single device works.
- **Commercial numbers.** Prices, the Pro trial length, top-up price and the
  auto-recharge caps in `app.plans` are placeholders for a commercial decision.
- **Talent FS licence** and the **official third-party marks**, as above.
