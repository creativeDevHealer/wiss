# Runbooks

Failure modes and responses, from the technical design §24, mapped onto this
codebase: the metrics that show each failure, the queues and tables involved,
and the commands that respond to it.

**Tools used throughout**

| Tool | What it is |
| --- | --- |
| `GET /api/v1/metrics` (Bearer `CRON_SECRET`) | Prometheus scrape: `wiss_queue_ready_jobs{queue}`, `wiss_queue_oldest_ready_seconds{queue}`, `wiss_dead_letters`, `wiss_stuck_sessions`, `wiss_pipeline_latency_p*`, `wiss_join_punctuality_ratio`, `wiss_delivery_success_ratio`, `wiss_http_request_duration_ms` |
| `GET /api/v1/health` | Database reachability, migrations applied, which providers are configured |
| `node scripts/ops.mjs …` | Operator CLI. Reads by default; every write needs `--yes` and says what it will do first |
| `POST /api/v1/sessions/:id/retry` | Resumes a failed session from its last durable step (§7.1) |

Queue names (`src/lib/server/jobs.ts`): `capture.dispatch`, `maintenance.capture_scan`,
`ingest.finalise`, `asr.batch`, `understand.summarise`, `understand.embed`,
`deliver.email`, `deliver.whatsapp`, `export.run`, `webhook.apply`,
`maintenance.*` sweeps.

---

## Bot provider outage

**Presentation.** Dispatches fail; capture success collapses. `wiss_join_punctuality_ratio`
drops; `ops.mjs dead --queue capture.dispatch` fills.

**Response.** Page.

### Skribby (current provider)

The bot provider is Skribby (`BOT_PROVIDER=skribby`), configured with
`SKRIBBY_API_KEY`. Sessions dispatched under an earlier provider keep it: the
provider is part of each stored bot id.

- **Joining.** Bots join Zoom, Teams and Meet through the platform's web client,
  as guests, so Zoom meetings other accounts host need no Zoom Marketplace app.
  A meeting that refuses guests (`auth_required`, failing `meeting_locked`) needs
  a signed-in bot: for Zoom, Wiss sends a ZAK from the owner's Zoom connection
  (`GET /users/me/token?type=zak`, logged as `zoom token …` when refused); for
  Meet and Teams, a stored account (`SKRIBBY_MEET_ACCOUNT_ID`,
  `SKRIBBY_TEAMS_ACCOUNT_ID`; Teams accounts need MFA off). Skribby tries as a
  guest first either way. A Zoom link must carry its passcode (`?pwd=`), or the
  bot fails `not_admitted` at once. On Teams, a bot name with brackets never
  reaches the lobby (it sits in `joining`; tested on teams.live.com 2026-10-02),
  so Teams bots get `BOT_DISPLAY_NAME` with brackets turned into a dash:
  "Wiss Notetaker - recording". `bot_detected` means the platform blocked
  the bot; Skribby retries three times on fresh addresses before giving up
  (`join_timeout`).
- **Webhooks.** Each bot is created with `/api/v1/webhooks/skribby?session_id=<id>`
  when `SKRIBBY_WEBHOOK_SECRET` is set (Settings > Webhook Settings) and
  `APP_URL` is HTTPS. Only `status_update` is sent, once, never retried:
  capture_scan's polling is the backstop. Deliveries are verified against
  `X-Skribby-Signature` and a timestamp within five minutes; a 401 in the logs
  means the secret does not match or the server clock is off.
- **Live transcript.** Skribby sends live lines, participants and chat only over
  a WebSocket. Wiss does not hold one open: it connects, reads the `connected`
  snapshot (the meeting so far), and disconnects, on each live-view poll and
  capture scan (one connection serves several readers for 5 s). The model is
  `SKRIBBY_TRANSCRIPTION_MODEL` (`soniox/stt-rt-v5`: Hebrew, and it detects the
  language when a session names none). Other realtime models need a language;
  Wiss sends `ASR_DEFAULT_LANGUAGE`. Early lines can carry "Speaker 1" until
  Skribby matches voices to names. Wiss names those lines from the platform's
  speaking indicator (`GET /bot/{id}?with-speaker-events=true`): the person
  shown speaking for most of a line said it, and with one person in the
  meeting every line is theirs. Without evidence a line keeps an anonymous
  label (`S1`, shown "Speaker 1"); the owner's own lines read "You". The transcript of
  record is Skribby's final one (`TRANSCRIPT_SOURCE` unset is `provider`);
  `TRANSCRIPT_SOURCE=recogniser` transcribes the recording with
  `ASR_BATCH_PROVIDER` instead.
- **Plan refusals.** A 403 is logged as `skribby refused the request` with
  Skribby's own wording. "Your plan does not allow the usage of addons" is the
  Free plan refusing video: upgrade to Pay As You Go, or set `SKRIBBY_VIDEO=false`.
  The bot's picture must be at most 1.5 MB (`SKRIBBY_AVATAR_URL`, default the
  cover as `/brand/wiss-meeting-cover-avatar.jpg`); a refused picture is
  dropped and the create sent again, so it never stops a bot.
  The Free plan also refuses realtime models (only Audio Only and
  `groq/whisper-large-v3-turbo`).
- **Recording.** WebM (video only for plans with video, and only while
  `SKRIBBY_VIDEO` is not `false`), fetched once the bot
  reaches `finished`; `leaving`, `processing` and `transcribing` keep the session
  capturing. Skribby's copy expires (`recording_available_until`); Wiss streams
  it into `media-raw` when the meeting is collected.
- **Join message.** On Meet and Teams, passed as `initial_chat_message`;
  Skribby posts it once in (`native_assumed` in the log). On Zoom, Skribby's
  own message goes to whichever chat the Zoom window has selected and did not
  appear, so Wiss posts it itself 20 s after admission: a `chat-message` action
  on the full-access WebSocket, `to: "Meeting Group Chat"` (logged as
  `bot join announcement` … `accepted`). The REST chat endpoint is deprecated.
- **Leaving.** Skribby leaves by itself: `last_person_detection`
  (`BOT_EMPTY_LEAVE_SECONDS`, rounded up to minutes), `empty_meeting_timeout`
  (`BOT_NO_ONE_JOINED_SECONDS`), `waiting_room_timeout`
  (`BOT_WAITING_ROOM_SECONDS`; over 10 minutes Skribby can charge for the wait),
  and `time_limit` 121 minutes. `silence_detection` is off: silence alone never
  ends a meeting. Skribby cannot tell another notetaker from a person, so Wiss's
  presence check (from the snapshot, by name) leaves a room only bots remain in.
- **Capacity.** Skribby limits concurrent bots per organisation (Free 3, PAYG 25).
  At the limit a create is refused with 403 (`concurrency_limit` in the log) and
  the dispatch job retries.
- **Duplicates.** Skribby has no deduplication key. A create whose answer was
  lost to a timeout is retried and can leave a second bot in the meeting; stop
  the stray one from Skribby's dashboard.
- **Diagnosis.** Status changes are logged as `skribby bot state` / `skribby bot exit`
  with `new_status`, `old_status` and `stop_reason`. 401 on dispatch means the
  API key needs attention.
- **Rollback.** Restore `BOT_PROVIDER=attendee` and redeploy. New meetings use
  Attendee; bots already dispatched finish with Skribby.

### Attendee (previous provider)

Attendee hosted (`BOT_PROVIDER=attendee`) is configured with `ATTENDEE_API_KEY`.

- **Webhooks.** Each bot is created with its own webhook,
  `/api/v1/webhooks/attendee?session_id=<id>`, for `bot.state_change`,
  `transcript.update` and `participant_events.join_leave`. It is registered only
  when `ATTENDEE_WEBHOOK_SECRET` is set (the project secret from Attendee's
  Settings > Webhooks) and `APP_URL` is HTTPS. Deliveries are verified against
  `X-Webhook-Signature`; a 401 in the logs means the secret does not match.
  Without webhooks, bots still record: capture_scan polls their state every
  minute, but the live assistant gets no transcript.
- **Transcription.** Live lines come from the meeting's own captions
  (`ATTENDEE_TRANSCRIPTION=captions`, the default): Google Meet `iw-IL`/`en-US`,
  Teams `he-il`/`en-us` (Teams switches the caption language for everyone),
  Zoom `Hebrew`/`English`, from the session's language. Each caption line
  arrives a second or two after it is spoken, and the live view polls every
  1.5 s. `ATTENDEE_TRANSCRIPTION=deepgram` uses the Deepgram key saved in
  Attendee's Settings > Credentials instead (model `ATTENDEE_DEEPGRAM_MODEL`):
  better words, but Attendee sends a speaker's audio only once they pause, so
  lines lag by seconds. The transcript of record is made after the meeting from
  the recording (`ASR_BATCH_PROVIDER`), whichever feeds the live view.
- **Long recordings.** A recording is streamed from Attendee into `media-raw`
  (hashed on the way, never held in memory: 34 minutes of 720p is ~300 MB).
  Ingest hashes it as a stream and ffmpeg reads it from a signed URL; a
  browser-ready MP4 (H.264 + AAC, up to 1080p) is copied into `media-playback`
  inside the store rather than re-encoded. "instance was killed because it ran
  out of available memory" on `/api/v1/jobs/run` means a recording is being
  read whole somewhere again.
- **Recording.** mp4 for plans with video, mp3 otherwise. Layout is set by
  `ATTENDEE_RECORDING_VIEW` (`gallery_view` default, `speaker_view`,
  `speaker_view_no_sidebar`) and `ATTENDEE_RECORDING_RESOLUTION` (`720p`
  default, `1080p`). The file is fetched once the bot reaches `ended`.
- **Join message.** Passed as `bot_chat_message`; Attendee posts it on
  admission. Attendee has no chat log of the bot's own messages, so Wiss
  never sends a second one (`native_assumed`). Attendee rejects emojis.
- **Leaving.** Attendee leaves by itself: `only_participant_in_meeting_timeout_seconds`
  (`BOT_EMPTY_LEAVE_SECONDS`, 120), `waiting_room_timeout_seconds`
  (`BOT_WAITING_ROOM_SECONDS`, 900), `wait_for_host_to_start_meeting_timeout_seconds`
  (`BOT_NO_ONE_JOINED_SECONDS`, 900), and `max_uptime_seconds` 7260. Silence
  alone never ends a meeting (`silence_timeout_seconds` is 7260 too). Other
  notetakers do not count as people (`bot_keywords`). Wiss still enforces the
  plan cap itself.
- **Nobody came.** Attendee's own timers do not cover a bot let into a room
  nobody else joins (its alone-in-the-meeting timer starts only after someone
  else has been there). Wiss checks: `BOT_NO_ONE_JOINED_SECONDS` (900) after
  admission, with no person (other notetakers aside) in Attendee's participant
  list and no `participant_events.join_leave` join seen, the session fails
  `no_one_joined` and the bot leaves (`bot alone since admission` in the log).
  A meeting that closes sooner, with a silent recording and nobody in the list,
  fails `no_one_joined` instead of `media_empty`. Check the link the bot was
  sent to: the usual cause is an old or wrong meeting link.
- **Zoom meetings other accounts host.** Zoom admits a bot there only with an
  on-behalf token for a user of the bot's Zoom app, and only once Zoom has
  approved the app. Each Zoom bot is created with
  `callback_settings.zoom_tokens_url` (`/api/v1/webhooks/attendee/zoom-tokens`,
  signed like the webhooks); Wiss answers with a token from the meeting
  owner's Zoom connection (`GET /users/me/token?type=onbehalf`, scope
  `user:read:token`). No connection, or Zoom refusing, answers `{}` and the
  bot joins as before. Logged as `zoom tokens: …`; users who connected Zoom
  before the scope was added reconnect once.
- **Diagnosis.** State changes are logged as `attendee bot state` / `attendee bot exit`
  with `new_state`, `event_type` and `event_sub_type` (for example
  `could_not_join_meeting` / `waiting_room_timeout_exceeded`). Attendee's
  dashboard shows each bot's own log. 401/403 on dispatch means the API key
  needs attention.
- **Rollback.** Restore `BOT_PROVIDER=meetstream` and redeploy. New meetings use
  MeetStream; bots already dispatched finish with Attendee.

### MeetStream (previous provider)

MeetStream (`BOT_PROVIDER=meetstream`) is configured with
`MEETSTREAM_API_KEY`. `MEETSTREAM_CALLBACK_SECRET` signs a session-bound token
in each bot's callback URL at `/api/v1/webhooks/bots`, registered on dispatch
on HTTPS deployments. Optional workspace webhooks use a separate
`MEETSTREAM_WEBHOOK_SECRET` (HMAC). Polling every 30 seconds remains the fallback.
`BOT_IMAGE_URL` must be public HTTPS. Run `node scripts/meetstream-setup.mjs --check`
for a read-only authentication check; no bot is created or billed.

For the meeting cover, use `/brand/wiss-meeting-cover-video.png`, the opaque,
lightly denoised 1080p export. Keep `/brand/wiss-meeting-cover-2k.png` as the original.
If the public PNG is sharp but the camera tile is not, check Google Meet's
Settings > Video > Receive resolution (720p or 1080p). The documented
`send_image` request has no output-resolution control; persistent sender-side
blur needs investigation by MeetStream, not a larger source PNG.
The participant-list initial is expected for anonymous Google Meet bots. A
custom profile photo requires a configured signed-in Google account, which is
not enabled in this integration.

The assistant chat invitation is passed as `bot_message` when creating a
MeetStream bot, and MeetStream posts it on admission. A meeting should see one
invitation, never two. Wiss also enqueues a `capture.announce` job in the admission
transaction, due 20 seconds later. The job checks `get_chats` for this
session's assistant link, and sends `send_message` only when the chat log is
readable and the link is missing from it, or when the bot has no native message.
The bot has one when its details carry a `BotMessage` or a
`RequestPayload.bot_message`. If `get_chats` is unavailable and the bot has a
native message, the job trusts MeetStream's post and sends nothing
(`native_assumed`). A provider with a native message and no chat log at all
(the browser recorder) gets no job. The invitation points directly to the compact
`/live/<id>/float` view and preserves that destination through sign-in.
This route is a launcher: it requests a 560 x 460 popup at
`/live/<id>/float?window=1`, then closes the launcher only after the popup
reports that it has loaded. There is no **Open floating assistant** gate: if
Chrome blocks or refuses the automatic popup, the assistant immediately runs
in the current tab, including suggestions and the live-transcript switch.
An unsuccessful automatic launch displays a window-opening error instead of
silently looking like the intended full-page experience. After a refused launch,
returning to the tab from site settings retries once per return. There is no
timer-based retry, and closing an opened popup does not trigger reopening.
To permit automatic separate windows from chat links, allow **Pop-ups and
redirects** for the deployed Wiss origin in Chrome's site settings. JavaScript
cannot bypass this browser permission, and PiP requires a user gesture.
The permission must match the address-bar origin (for example,
`https://wiss-seven.vercel.app`, not a different Wiss domain). Reload the
launcher or reopen the chat link after granting it. API sign-in redirects
preserve `/float` for a launcher and `?window=1` only for a standalone popup.
The inline assistant's optional pop-out icon prefers Chrome's Document
Picture-in-Picture window, falling back to an ordinary popup. Suggestions and
transcript visibility survive moving into PiP and back. PiP keeps its owning
tab open: closing that tab also closes its PiP window. Do not apply the
standalone popup's close-launcher handshake to PiP. If the optional pop-out is
also refused, show an error and leave the current assistant usable.
Tabs opened through browser controls may not be script-closable; those retain
a **Focus assistant window** button without running a duplicate assistant.
If that separate window closes, the assistant resumes in the remaining tab
without automatically reopening another window.
The popup includes Wiss branding and a live-transcript switch. Hiding the
transcript does not stop the transcript feed used for suggestions. The normal
live page also prefers always-on-top Document Picture-in-Picture. Ordinary
popups may outlive their launcher; PiP windows may not.
No additional environment variables are needed for popup launching.
Run `npx playwright test --config playwright.assistant.config.ts` for isolated
browser checks (local auth and mocked meeting APIs; no real bot messages).
The URL is not a public share or bearer credential. Only `owner_user_id` may use
the assistant, its SSE stream, its actions and the live transcript endpoint;
workspace administration and meeting shares do not grant that access.
Disabling the recording notice omits that text but still sends the assistant link.

If a chat link is missing, inspect the `capture.announce` queue and dead letters,
then `/bots/<id>/detail` and `/bots/<id>/get_chats`. Transient chat failures retry
up to eight attempts, 45 seconds apart (subject to worker cadence). Recording
continues even if every chat attempt fails. Completed/leaving meetings are
skipped, as are permanent permission or unsupported-command failures.
Every outcome is logged with `session_id` under `bot join announcement`:
`announcement` is `observed`, `native_assumed`, `accepted` (with the HTTP
`status` and `chat_history`: `missing`, `unavailable` or `unsupported`), or
`refused` (a warning, `bot join announcement was not sent`, with `status` and
`failure_code`). Also search for `meeting chat command refused`.
Queue/dead-letter errors retain the
provider, HTTP status and a fixed failure category (for example, `meetstream;
HTTP 503; delivery_timeout`), never raw provider prose or the message body.
An HTTP success counts as accepted only
when the provider's response confirms acceptance; it is not a delivery receipt.
If chat history is unavailable, Wiss does not send a native invitation again:
sending it on unavailable history put the invitation in almost every meeting
twice (`get_chats` is unavailable for nearly all live MeetStream bots). If
MeetStream's own post is ever lost while `get_chats` is unavailable, the meeting
has no invitation; the owner can still open `/live/<session-id>/float` directly.
No further automatic sends occur after an accepted send.
`get_chats` can return HTTP 202 while a meeting is live, with a pending manifest;
this is unavailable evidence, not an empty chat or proof of successful delivery.
When native configuration is present and live commands fail, check the provider
failure before changing plan entitlements: Pro includes the assistant, and the
join-message path is independent of the assistant entitlement. The owner can
still open `/live/<session-id>/float` directly while chat delivery is investigated.
Deploy both app and worker and create a new meeting to test; already-admitted
bots do not retroactively get the new admission job. No new environment
variables or migrations are needed. Check host chat permissions and contact
MeetStream if accepted commands still do not appear. Provider chat behavior:
[MeetStream chat and visuals](https://docs.meetstream.ai/guides/features/chat-and-visuals).

1. Confirm it is the provider: `ops.mjs dead --queue capture.dispatch` — the
   `last_error` column carries the provider's status and message — and
   `GET /api/v1/health` (`bots`, `botWebhooks`). HTTP 402 means insufficient
   MeetStream credit; 401/403 means the API credential needs attention.
2. Stop useless holds: set `BOT_PROVIDER=none` and redeploy. Dispatch then fails
   fast with `not_configured` instead of holding quota against meetings the bot
   cannot join.
3. Tell affected users that scheduled capture is down and that browser recording
   and upload still work.
4. Backfill nothing — those meetings are gone. When the provider recovers,
   restore `BOT_PROVIDER=meetstream` and redeploy; do not replay old
   `capture.dispatch` dead letters for meetings that have already ended.
5. Meetings that ended during the outage but whose bot was in the call: the
   capture path waits `BOT_RECORDING_GRACE_SECONDS` (20 minutes by default) for
   the provider's recording and final transcript — check those
   sessions reached `captured` before closing the incident.

## Bot leaves during silence

Wiss no longer requests a leave because a live transcript is empty, unchanged,
or unavailable. `maintenance.capture_scan` still saves interim transcripts and
enforces the plan's maximum session length. `BOT_IDLE_LEAVE_SECONDS` and the
legacy Vexa silence-timeout override have been removed. Delete the obsolete
variable from Vercel and worker configuration; stale values are ignored.

This does **not** disable MeetStream's independent voice-inactivity timer.
At 1800 s it ended every bot that reached 30 minutes, 1806 s after recording
began (production logs, 2026-09-26), because its voice detection missed the
speech. `MEETSTREAM_VOICE_INACTIVITY_SECONDS` is now clamped to 60-7260 seconds
and defaults to 7260 (the longest plan cap, 2 h, plus a minute); the same 7260 is
sent as `in_call_recording_timeout`. MeetStream does not document a maximum: if
it refuses either field with a 400 that names it, or with a 400 that names
nothing once live transcription is off, dispatch logs a warning
(`timers_named` says which) and retries once with
`voice_inactivity_timeout=1800` and no recording limit, so look for
"MeetStream refused the extended leave timeouts" before assuming the long timer
is in force. An explicit `MEETSTREAM_VOICE_INACTIVITY_SECONDS=1800`
left in Vercel keeps the old behaviour; remove it.
The [provider reference](https://docs.meetstream.ai/guides/features/automatic-leave-configuration)
describes a container-enforced timer but does not document a disable value.
Do not assume that zero, null, omission, or an arbitrarily large value disables
it: omission uses the provider default and unsupported values can reject dispatch.
Before promising empty-room-only exits, obtain a supported disable setting from
MeetStream and verify it in a silent occupied meeting, then an empty room.
Keep host removal, meeting-end events, manual stops and plan limits effective.

For a reported five-minute exit, inspect the affected bot's
`RequestPayload.automatic_leave` and stopped-event reason. A local environment
file does not prove what Vercel, the worker, or an already-created bot received.
Distinguish voice inactivity from everyone-left, hard-cap, host removal and
provider errors. The legacy Vexa provider also has its own no-audio timeout:
without an override, its [default is ten minutes](https://docs.vexa.ai/configuration).
Removing Wiss's override does not disable that provider default or reconfigure
an existing bot. Do not describe either managed provider as empty-room-only
until its independent silence timer has been disabled and verified.

## Bot stays after everyone leaves

Bots leave two minutes after the last other participant (Attendee's
`only_participant_in_meeting_timeout_seconds`, MeetStream's
`automatic_leave.everyone_left_timeout`, whose [documented range](https://docs.meetstream.ai/guides/features/automatic-leave-configuration)
is 60-1800). A bot that leaves cannot come back: at 60 s a host who dropped
and rejoined lost the rest of the meeting, and at 300 s a finished meeting kept
recording an empty room for five minutes. `BOT_EMPTY_LEAVE_SECONDS` overrides
this (clamped to 60-1800 seconds) and also sets the wait of Wiss's own
empty-room re-check. This applies after another participant has joined and then
the bot is left alone; it does not shorten the wait for the first participant,
or the separate `MEETSTREAM_VOICE_INACTIVITY_SECONDS` silence timeout (above).

MeetStream leaves and stops recording itself. Its stopped/processing status is
picked up by the callback worker or the capture scan. Wiss waits for the audio
to become available, saves it durably, and queues `ingest.finalise` for the usual
transcription and summary pipeline. The recording grace period is a maximum
wait for missing media, not an extra delay once audio is ready.

Deploy the app and worker, then create a new bot; running bots retain the old
creation-time timeout. Check `RequestPayload.automatic_leave` in bot details and
the `bot.stopped` event reason. An additional notetaker still counts as another
participant, so this empty-roster timer does not cover bot-only meetings with
multiple notetakers. If audio is ready but processing stalls, check the capture
scan and ingestion job queues.

Every removal Wiss itself requests logs `bot leave requested` with the
`session_id` and a `reason`: `hard_cap`, `everyone_left`, `user_stop`,
`capture_dwell_limit`, `cancelled_during_dispatch`, `cancelled:<reason>` or
`failed:<code>`. A bot that left with none of these was ended by MeetStream's
own timers or the meeting. MeetStream's reason is logged as `meetstream bot exit`
for every `bot.leaving`, `bot.stopped`, `bot.done` and bot failure webhook
(`warn` for a failure), with `event`, `bot_id`, `session_id`, `bot_status`,
`status_code` and `provider_message`. `provider_message` is MeetStream's
`message` with links removed and credentials masked, at most 200 characters.
The same three fields are kept in the event's `app.webhook_events.payload.data`.
A MeetStream `Error` after admission no longer fails
the session: Wiss logs "bot failed during capture; keeping what it recorded" and
collects the recording, or the provider transcript, as for a finished meeting,
waiting up to `BOT_RECORDING_GRACE_SECONDS` for them. A refusal after admission
(`RecordingPermissionDenied`) is collected at once. Bots still waiting
to be admitted are failed by the session sweep only after
`BOT_JOIN_LEAD_SECONDS + BOT_WAITING_ROOM_SECONDS + 120` (1200 s by default),
and only once MeetStream confirms the bot is still outside.

## Bot rejected before joining (HTTP 400)

Check the session's `failure_detail` as well as worker logs. Non-retryable
dispatch rejections fail the session directly and do not create a dead letter.
Each one logs `bot dispatch refused` (error) first, with `session_id`,
`failure_code` and `detail`.
MeetStream's [error reference](https://docs.meetstream.ai/errors) documents 400
as validation failure before bot creation, including unsupported or unconfigured
transcription providers. A valid MeetStream API key does not establish that the
account's selected streaming provider is configured.

For an English live-transcription request rejected with 400, Wiss makes one
fallback request with post-call transcription. It keeps the same session
deduplication key, meeting, image, chat invitation, lifecycle callback and leave
timers. A newly created fallback bot has `live_transcript_enabled=false`; the
assistant shows that the live transcript is unavailable, while recording and
post-meeting processing remain enabled. Replayed bots retain their actual mode.
Other HTTP errors, timeouts and malformed success responses do not trigger this
fallback. With the leave-timer fallback (above) this is at most three create
requests; a 400 after both fallbacks is terminal.

The fallback warning and terminal `failure_detail` include allowlisted validation
categories and field names, not raw provider messages that can echo secrets or
meeting content. These are diagnostic hints, not proof of the rejected setting.
Check the named fields and MeetStream account integrations; contact MeetStream
support if the category remains unclear. Never post callback tokens in tickets.

As a temporary mitigation, set `MEETSTREAM_LIVE_TRANSCRIPTION=false` in both app
and worker deployments and redeploy, then add a new notetaker. This disables the
live feed and restores post-call dispatch; it does not fix unrelated validation
errors. Do not replay deleted or finished meetings. Re-enable streaming only
after checking the account configuration and testing a fresh bot.

## Bot late, or missing from a calendar meeting

Each `/api/v1/jobs/run` tick begins with the calendar dispatch scan, which takes
events starting within `BOT_JOIN_LEAD_SECONDS` (180 s by default). The tick then
sends the `capture.dispatch` jobs the scan queued before it claims any other
work, so `create_bot` goes out in the same minute rather than at the next tick.
Whenever something was due or missed, the scan logs `calendar dispatch scan`
with `due`, `missed`, `bots_configured` and `outcomes` (`dispatched`, `linked`,
`skipped:plan`, `skipped:quota`, `skipped:claimed`).

`linked` means the event took over a session that already existed, and each one
logs `calendar event linked to an existing session` with `event_id`,
`session_id` and `session_status`. An event links only to the same owner's
session for the same meeting (platform and meeting id, not link text) that is
still `scheduled` to `capturing`. Its bot must not have finished or been asked
to leave, and unless it is already `capturing` it must be scheduled within 15
minutes of the event's start. A bot already recording in the room takes the
event whenever it was sent: a link sent by hand well before the start, or the
earlier meeting on a recurring link still running. One session then holds both,
under the plan cap from its own start. A bot sent by hand more than 15 minutes
early and still waiting to be admitted does not, and the event sends its own.

Sending a bot by link reuses the owner's live session for the same meeting,
compared the same way. A session whose bot has finished or been asked to leave
is not reused, so sending again sends a new bot. Other accounts' bots are not
considered.

`capture.dispatch` makes 6 attempts, 15 s apart (in practice once per tick).
A session may stay `dispatching` for 300 s, and the session sweep reports
`dispatch_pending` instead of failing it while its dispatch job is still queued,
up to 600 s. After that, or when the job dead-letters, it fails with
`dispatch_timeout`. A retry of a failed bot session sends a new bot with
MeetStream deduplication key `wiss:<session_id>:<retry epoch ms>`. The first
dispatch keeps `wiss:<session_id>`.

## Meeting video playback

New MeetStream bots request `video_required=true` when the workspace plan has
the `video` entitlement. The setting is preserved if live transcription falls
back to post-call mode. See [MeetStream recordings](https://docs.meetstream.ai/guides/transcription-recordings/retrieve-recordings).
Deploy both the app and worker before adding a new notetaker. Existing bots keep
their creation-time settings; an audio-only meeting cannot gain video retroactively.

Capture reads the bot's persisted `RequestPayload`, downloads `get_video` for
video-enabled bots and saves the MP4 in private raw storage before advancing to
ingestion. A 202 remains pending. After `BOT_RECORDING_GRACE_SECONDS`, missing
video can fall back to audio so post-meeting processing is not lost. Expired
video or a completed bot with no video can also fall back to audio. Provider
authentication and download failures remain errors, not silent fallbacks.

A recording is held in the worker's memory while it is saved, so one larger
than `RECORDING_MAX_BYTES` (800 MB by default, 50 MB-2 GB) is not downloaded.
Its declared size is checked first; without one, the download stops once it
passes the limit. Each refusal logs `recording too large to download` with
`bot_id`, `kind`, `bytes` and `max_bytes`. A video that is too large falls back
to the audio at once. Audio that is too large falls back to MeetStream's
transcript (`transcript_provenance.reason` is `recording_too_large`), or fails
the session with `media_too_large` if MeetStream has no transcript.

Ingestion retains a compressed video playback copy on video-enabled plans and
extracts a separate FLAC for transcription. The detail and share APIs sign the
stored media using their existing access checks; no MeetStream credential or
provider download URL is exposed in the player. A plan without video retains
audio playback. No database migration is needed for this change.

The meeting workspace exposes Play and Share in the header, a persistent player,
video above the notes, and synchronized transcript timestamps. Mobile uses a
notes/transcript switch. Verify the actual page with isolated fixture APIs using
`node tests/ui/meeting-detail.mjs` while a local dev server runs; set `UI_DEV_URL`
if it is not on port 3000. This checks media pixels/playback, sharing controls,
read-only access, English/Hebrew layouts and narrow screens without contacting
production. Screenshots are written under `.data/meeting-detail-ui/`.

## Bot live transcript missing

Migration `0049_live_transcripts.sql` is required before deploying the live feed.
New English and Hebrew bots use `deepgram_streaming` (Nova-3, sentence mode) by
default. `MEETSTREAM_LIVE_TRANSCRIPTION=false` disables it, and
`MEETSTREAM_LIVE_LANGUAGES` can narrow the enabled languages. Dispatch requires
a public HTTPS `APP_URL` and `MEETSTREAM_CALLBACK_SECRET`; no provider credential
is sent in this payload. The streaming provider must be enabled on the MeetStream
account. See [MeetStream live transcription](https://docs.meetstream.ai/guides/transcription-recordings/live-transcription)
and [Deepgram's Hebrew Nova-3 announcement](https://developers.deepgram.com/changelog/2026/2/3).

When native streaming is unavailable, deploy the recorder service's signed PCM
bridge and set `MEETSTREAM_AUDIO_BRIDGE_URL` plus the same 32+ character
`MEETSTREAM_AUDIO_BRIDGE_SECRET` in the app and worker. Set `WISS_APP_URL` and
the secret in the recorder service. The bridge keeps MeetStream's post-call
transcript enabled, batches eight seconds of speaker-tagged audio, and sends it
to `/api/v1/webhooks/meetstream/audio`; Wiss transcribes it with
`ASR_STREAM_PROVIDER`. See `services/meeting-recorder/README.md`.

1. Redeploy both app and worker, then create a new bot. Running bots keep their
   original provider configuration. Inspect the bot detail's `RequestPayload`
   for `recording_config.transcript.provider.deepgram_streaming` and
   `live_transcription_required.webhook_url`, or for
   `live_audio_required.websocket_url` when using the bridge. Treat the full
   URLs as secrets; do not paste their query tokens into logs or tickets.
2. Check `app.sessions.live_transcript_enabled` for that bot's session. The
   transcript callback is `/api/v1/webhooks/meetstream/transcript`, with a
   session-bound HMAC token distinct from the lifecycle callback token. The
   callback additionally checks the stored bot id and active session state.
   Missing/bad tokens return 401; malformed payloads return 400, oversized
   payloads 413, and database failures 503 (`live transcript storage failed`).
   The audio callback performs the same session and bot checks before spending
   an ASR request and retries transient ASR failures from the bridge.
3. Only committed phrases are stored in `app.live_transcript_segments`.
   Interim words are acknowledged without storage. Check segment counts and
   timestamps, not transcript text. MeetStream's webhook delivery is
   best-effort, so failed deliveries may leave gaps in the live preview.
4. The owner's assistant polls every three seconds and replaces its bounded
   snapshot, preserving late phrases and corrections. Other users, including
   workspace admins, cannot read this feed. The compact view stacks transcript
   and suggestions with independent scrolling.
5. Streaming does not produce a provider post-call transcript or `bot.done`.
   Audio retrieval after stopping checks `get_audio` readiness instead. Wiss
   keeps the full-recording transcription flow and snapshots the committed
   feed for speaker attribution. Housekeeping removes preview rows older than
   one day only after the session is ready, failed, cancelled or deleted.

## Unattributed speakers or text during silence

1. Check the session's `transcript_provenance`, provider snapshot, and the
   utterances' `speaker_label` and `participant_id`. An undiarized recogniser
   plus an empty provider transcript can leave every line unnamed even when
   the provider roster contains the attendee's name.
2. With speaker identification enabled, the batch worker can name speech from
   exactly one observed, named provider attendee (excluding the configured bot
   name). It does not infer attendance from the owner or calendar invitation,
   and refuses this fallback for multiple voices or conflicting names.
   `speaker_attribution=single_provider_participant` records this fallback.
   The existing participant writer then links the name to a unique workspace
   member; a shared name does not identify an account.
3. Before grouping recognised segments, the worker checks the canonical audio
   for near-silence at -55 dB lasting at least one second. Only segments fully
   inside those intervals, away from speech boundaries, are excluded.
   `silence_segments_removed` records the count. Text or ASR confidence alone
   is not evidence that a line should be deleted.
4. For an approved repair of a completed meeting, back up its rows, preserve
   user edits and retained utterance IDs, and check summary/task citations
   before deleting any line. Reindex only that session via `understand.embed`.
   Do not replay summarisation or delivery just to repair speaker links: that
   can replace tasks and send another summary email.
5. Talk-time shares use attributed utterance durations. Longest monologue
   requires an identified speaker and splits at pauses over 2.5 seconds; it
   must not treat a full recording's silent gaps as continuous speech.

## ASR provider outage

**Presentation.** Sessions pile up in `transcribing`. `ops.mjs stuck` shows them;
`wiss_queue_oldest_ready_seconds{queue="asr.batch"}` climbs.

**Response.** Media is already durable, so nothing is lost.

1. Let retries ride. Users see "transcribing" for longer, not an error.
2. The secondary recogniser (ADR-09): with `ASR_FALLBACK_PROVIDER` set
   (`deepgram` with `DEEPGRAM_API_KEY`, or `openai` with `ASR_API_KEY`) a batch
   that fails on the primary with a provider-side error is retried on the
   fallback automatically; `GET /api/v1/health` reports `transcriptionFallback`.
   If it is not configured, set it and redeploy — no code change. For a
   prolonged outage of the primary, swap `ASR_BATCH_PROVIDER` and
   `ASR_FALLBACK_PROVIDER` so new work goes straight to the healthy one.
3. Watch `wiss_provider_calls_total{provider="asr"}` and
   `wiss_transcription_ratio_p95`: the fallback may be slower.
4. After recovery, replay what died: `ops.mjs dead --queue asr.batch`, then
   `ops.mjs replay --queue asr.batch --yes`.

## Hebrew transcription diagnostics

Two operator tools for judging Hebrew transcript quality on real meetings.
Both run inside the deployment (`src/lib/server/diagnostics/`), keep what they
produce in Wiss's private storage and database only (exports bucket under the
meeting's own `{workspace}/{session}/` prefix; `app.ops_*` tables, service pool
only), and delete it after `retention_days` (default 14, at most 30) through
`maintenance.diagnostics_purge`, hourly. Deleting the meeting or the account
deletes them too. Every call is Bearer `CRON_SECRET`; nothing is ever shown to
a user. Needs migration `0054_ops_transcription_diagnostics.sql`.

### Raw live-snapshot capture (is the live feed interim or final?)

Skribby's live lines reach Wiss as the `connected` snapshot it reads on each
live-view poll and capture scan. While capture is armed for a meeting, each
snapshot read is also kept as it arrived (`transcripts` array and arrival
time, de-duplicated by content, at most `max_snapshots`). The write happens
after the poll answers and never fails it.

1. Before the meeting: `node scripts/ops.mjs live-capture arm --owner <email> --minutes 240 --yes`
   (or `--session <id>`). Arms apply within 30 s on every instance.
2. During it, the owner's live page being open gives a snapshot about every
   5 s (the live view's poll; an operator cannot open another account's live
   page). Without a viewer, capture_scan's presence check still reads one about
   every 30 s.
3. After it: `live-capture list` (sessions and counts), then
   `live-capture analyse <session>` — whether segments change after they first
   appear (grew, rewritten, end moved, removed), how long until stable, segment
   lengths, speaker fields, a verdict, and 3–5 example sequences.
   `live-capture raw <session> <seq>` prints one snapshot as stored.
4. `live-capture disarm --owner <email> --yes` when done (it also lapses at `--minutes`).

### Recogniser bake-off (which engine transcribes Hebrew best?)

`node scripts/ops.mjs asr-bakeoff start --owner <email> --limit 3 --window 180 --windows 3 --yes`
picks the owner's most recent finished Hebrew meetings with a stored recording
(bot meetings first), and per meeting cuts `--windows` stretches of about
`--window` seconds where the transcript shows speech (ffmpeg in the job, from
the canonical FLAC). Every configured engine transcribes the same audio:

| Engine | Enabled by | Processor |
| --- | --- | --- |
| OpenAI `ASR_MODEL` plus `ASR_BAKEOFF_OPENAI_MODELS` (default gpt-4o-transcribe, whisper-1, gpt-4o-mini-transcribe) | `ASR_API_KEY` | existing |
| Deepgram `DEEPGRAM_MODEL`, language `he` | `DEEPGRAM_API_KEY` | existing |
| ElevenLabs Scribe (`ELEVENLABS_STT_MODEL`, default scribe_v2) | `ELEVENLABS_API_KEY` | **new** |
| Soniox async (`SONIOX_ASYNC_MODEL`, default stt-async-v5); file and transcription deleted after | `SONIOX_API_KEY` | **new** |
| Google Speech-to-Text v1 (`GOOGLE_STT_MODEL`, default `default`, iw-IL) | `GOOGLE_STT_API_KEY` | **new** |
| The meeting's stored live transcript (Skribby's realtime model) and, when kept, its stored recogniser transcript | always | — |

The start answer lists the engines and `new_data_processors`. An engine that
fails is recorded with its status and code (an OpenAI account without credit
shows `429 (insufficient_quota) — the account has no credit left`); the rest go on.

Review at the `review_url` it returns (`/ops/asr-bakeoff/<run>`): type
`CRON_SECRET` and your initials, listen to each window, rate each lettered
transcript 1–5 and pick the best, optionally paste a corrected reference text,
then **Reveal the engines** for names, average ratings, best picks, WER/CER
against the references (Hebrew-normalised), English-term recall, agreement
between engines, latency and estimated cost. `asr-bakeoff report <run> --reveal`
prints the same. `asr-bakeoff list` shows runs and progress.

**Realtime models.** A realtime model cannot be re-run on a recording: the
bake-off's only realtime entry is the stored live text. To compare realtime
models, set `SKRIBBY_TRANSCRIPTION_MODEL` (an environment change, so a
redeploy) for test meetings only: best, play the same recorded conversation
into two test meetings, one per model; otherwise alternate models across
comparable test meetings. Arm live capture for them, then run a bake-off on
those meetings (`--sessions`) so the batch engines give a common yardstick.

## LLM outage

**Presentation.** Sessions stall in `summarising`.

**Response.** Transcripts are ready and readable — the meeting page shows them
while the summary is pending. Do not fail the sessions.

1. Retry until the provider returns; `understand.summarise` retries on its own.
2. After recovery: `ops.mjs replay --queue understand.summarise --yes`.

## Ingest failure

**Presentation.** A session cannot leave `captured`. `ops.mjs stuck` lists it with
`has_media`.

**Response.** Page. This is the only path that can lose a capture.

1. Check object-store reachability first (Supabase Storage status, and
   `GET /api/v1/health`).
2. Then the recording itself: the session's `media_key` in `app.sessions`, and
   whether the object exists in the `captures` bucket.
3. Assemble manually from what survives before anything else, then
   `POST /api/v1/sessions/:id/retry`.

## Calendar token revoked

**Presentation.** Auto-join silently stops for one user.

**Response.** Detected by the hourly `maintenance.integration_health` job, which
marks the integration revoked and notifies the user (FR-INT-005). Zoom
de-authorisations arrive at `POST /api/v1/webhooks/zoom` and do the same at once.
Nothing to do by hand unless the notification did not go out — check
`app.notifications` for `integration.revoked` / `integration.expiring`.

## Queue backlog

**Presentation.** Latency objective breached: `wiss_pipeline_latency_p*` over
target, `wiss_queue_ready_jobs` growing, `ops.mjs queues` shows the queue.

**Response.** Scale the affected worker. If it is `asr.batch`, check the
provider's concurrency limits **before** adding workers — more consumers against
a rate-limited provider makes it worse.

## Duplicate bot in a meeting

**Presentation.** Two bots visible to participants.

**Response.** Serious and user-visible; it means an idempotency key broke.

1. Remove one bot immediately (provider console).
2. Audit dispatch for the missing key: `jobs.queue` rows for `capture.dispatch`
   with the session's id in `payload`, and `app.sessions.external_bot_id`.

## Quota drift

**Presentation.** A customer disputes their balance.

**Response.** Replay the ledger; every hold, consume and release is attributable
to a session.

1. `ops.mjs ledger <workspace-id> [YYYY-MM]` — every entry, with a running balance
   and per-kind totals.
2. Correct with an adjust entry and a note — never by editing history:
   `ops.mjs adjust <workspace-id> <signed-seconds> "<ticket, reason>" --yes`.

## Summary sent to the wrong recipients

**Presentation.** Customer complaint; a potential data incident.

**Response.** Treat as an incident.

1. Stop further sends for the workspace:
   `ops.mjs pause-deliveries <workspace-id> "<incident id>" --yes`. Queued
   deliveries are suppressed; new ones are held until resumed.
2. The exact recipient list: `ops.mjs deliveries <session-id>`.
3. Review whether the confirmation gate of §13.1 was bypassed — the session
   owner's `recipients` preference and the delivery rows' idempotency keys.
4. When resolved: `ops.mjs resume-deliveries <workspace-id> --yes`.

---

## Dead letters in general

A job that exhausts its attempts moves to `jobs.dead` with its last error.
`wiss_dead_letters` counts those not yet replayed.

A job whose worker was killed on its last attempt (the function's time limit,
or running out of memory) moves there too. It never reached `jobs.fail`, so
the next claim after its five-minute lease buries it (migration 0052). Its
`last_error` is `exceeded max_attempts (lease expired)`, followed by the last
error it recorded, if any. The runner's session failure code is not applied to
these; a meeting's session is re-queued or failed by the session sweep at its
stage's dwell limit.
Before 0052, such a job was claimed again after every lease, forever.

```
node scripts/ops.mjs dead [--queue <name>]      # what died, and why
node scripts/ops.mjs replay <id> [<id>…] --yes  # after the cause is fixed
node scripts/ops.mjs replay --queue <name> --yes
```

Replay goes through the running app (`POST /api/v1/jobs/replay`), so each queue's
retry policy comes from `jobs.ts` rather than from this script. The same list is
available without database access at `GET /api/v1/jobs/dead?queue=&limit=`
(Bearer `CRON_SECRET`); last errors there are redacted.

---

# Alert responses

Every rule in `ops/alerts.yml` links to one of the sections below or above.
The series come from `GET /api/v1/metrics`; the database indicators are
recomputed on each scrape, so every instance reports the same value.

## Missed dispatch

**Presentation.** `MissedDispatch` pages: `wiss_missed_dispatches` > 0 — a
calendar event with join intent passed its start with no session.

**Response.** Page. The meeting will not happen again (NFR-023).

1. Find them: events with `join_intent`, no `dispatched_session_id`, and
   `starts_at` in the last hour (`app.calendar_events`).
2. If the meeting is still running, send the bot by link from the product on
   the user's behalf only with their agreement; otherwise tell the user.
3. Cause: `maintenance.capture_scan` not running (is `/api/v1/jobs/run` being
   called? `ops.mjs queues`), the scheduler stopped, or `capture.dispatch`
   dead-lettering (`ops.mjs dead --queue capture.dispatch`).

## Null price

**Presentation.** `NullPriceServed` pages: a public purchasable plan has no
`monthly_price_cents`, or the pricing surface reported serving one.

**Response.** Page — checkout is broken and revenue has stopped (FR-BIL-011).
Fix the row in `app.plans` (and its `psp_price_*`) and confirm `GET /api/v1/plans`
renders it; the gauge clears on the next scrape.

## RLS bypass

**Presentation.** `RlsBypassInApiPath` pages: the API role (`wiss_api`) can
bypass row-level security, or can SELECT from a table in `app` with no RLS.

**Response.** Treat as a security incident.

1. Which table: run the query behind `wiss_api_readable_tables_without_rls`
   (src/lib/server/api/metrics.ts), or `npm run test:rls`, whose last check
   names the tables.
2. Close it: `alter table … enable row level security` with a policy, or
   `revoke all on … from wiss_api` for platform tables. New monthly partitions
   are revoked by `app.ensure_month_partition` (0041).
3. Check the audit log and the database logs for access to that table since it
   became readable.

## Provider errors

**Presentation.** `ProviderErrorRate`: `wiss_provider_calls_total{outcome="error"}`
above 5% of calls for one provider over 15 minutes.

**Response.** Identify the provider from the label (bot, asr, llm, embeddings,
email, whatsapp, psp, calendar) and follow its outage section above. The
dead-letter list shows the provider's own error text, redacted.

## LLM output degrading

**Presentation.** `SchemaValidationFailures` (> 2%) or
`CitationValidationFailures` (> 1%), and `wiss_llm_invalid_output_ratio` rising.

**Response.** Model drift or a bad prompt deploy. Compare against the last
prompt change (`SUMMARY_PROMPT_VERSION`, src/lib/server/prompts.ts); roll the
prompt back like any deploy (§22.3). Sessions that failed with
`llm_invalid_output` can be retried from the meeting page once fixed.

## Metrics

**Presentation.** `MetricsDatabaseDown`: the scrape succeeds but the database
indicators could not be computed. The in-process series are still served.
Check `GET /api/v1/health` and the app log for `metrics: database indicators unavailable`.

---

# Routine operations

## Rotating the encryption key (§4.5)

Stored OAuth tokens and phone numbers are envelope-encrypted: each value has
its own data key, wrapped by a key-encryption key named in the blob.

1. Generate a key: `node -e "console.log('k2:'+require('crypto').randomBytes(32).toString('base64'))"`.
2. Add it to `KMS_MASTER_KEYS` (keep every existing entry) and set
   `KMS_ACTIVE_KEY_ID=k2`. Deploy. New values are sealed under k2 at once.
3. `node scripts/ops.mjs rotate-keys --yes` queues `maintenance.kms_rotate`,
   which re-encrypts every `*_enc` column not yet under k2 and writes a
   `keys.rotated` audit row with counts per column.
4. Run it again: a second run that rotates 0 values confirms nothing is left.
   Only then remove the old key from `KMS_MASTER_KEYS`.

`GET /api/v1/health` → `kms` shows the provider, the active key id and the
key ids loaded — never key material. Values written before envelope encryption
(format v1, keyed by `KMS_KEY_ID`) are rotated the same way; keep `KMS_KEY_ID`
set until they are.

## Feature flags (§22.3)

Per-workspace switches for staged rollout. Defaults live in
src/lib/server/flags.ts, deployment-wide overrides in `FEATURE_FLAGS`.

```
node scripts/ops.mjs flags <workspace-id>
node scripts/ops.mjs flag <workspace-id> retention.media_sweep off --note "legal hold #123" --yes
node scripts/ops.mjs flag <workspace-id> retention.media_sweep default --yes
```

Changes are audited (`feature_flag.changed`) and picked up within 30 seconds.
`retention.media_sweep off` pauses media deletion for one workspace — a legal
hold — without changing its configured period.

## Media retention (NFR-047)

Admins choose 30 / 90 / 365 days or never (Settings → Security). The nightly
`maintenance.retention_sweep` deletes the media objects of finished meetings
older than that — raw, canonical, playback — and keeps transcript, summary and
action items; the session records `media_expired_at` and a `media.expired`
audit row. `node scripts/ops.mjs retention <workspace-id>` shows the setting,
how many meetings still hold media and how many are due.

## The purge (§21.2)

`maintenance.purge` destroys soft-deleted sessions past `PURGE_GRACE_HOURS`:
every object under the session's prefix in every bucket, every row with that
`session_id` (discovered from the catalog, so new tables are covered), then the
session. Delivery records and quota-ledger rows are kept and detached; the audit
row `session.purged` records what went. A failure leaves the session whole for
the next run.

## Rate limits (NFR-035)

Counters are shared in Postgres (`app.rate_limits`), per user and per
workspace, per address for anonymous traffic, and per address and email on the
credential endpoints. Every response carries `RateLimit-Limit/-Remaining/
-Reset/-Policy`; a 429 also carries `Retry-After`. If Postgres is unreachable
the limiter falls back to per-instance memory and logs
`shared rate limiter unavailable`. `RATE_LIMIT_SCALE` multiplies every limit —
for a load test, never as an incident response.

## Native Google Meet browser recorder

The optional `BOT_PROVIDER=browser` uses `services/meeting-recorder` on a Linux
Docker host to capture the guest bot's actual Chromium window and system audio.
See [deployment and acceptance checklist](../services/meeting-recorder/README.md).
Configure `BROWSER_RECORDER_API_URL` (HTTPS origin) and
`BROWSER_RECORDER_API_KEY` on both the app and worker only after real-meeting
validation. Existing MeetStream handles keep their original provider.

This initial recorder is Google Meet only, one active meeting per instance,
and post-call transcription only. Local raw media expires after 72 hours;
monitor ingest before that deadline. Its local copy is separate from Wiss's
storage retention/purge, and must be included in privacy deletion operations.
Restore `BOT_PROVIDER=meetstream` to roll back new dispatches without interrupting
already-running browser recordings.

## Housekeeping

`maintenance.housekeeping` (hourly) deletes expired Idempotency-Key replays
(24 h), spent rate-limit windows, webhook events older than 30 days and SLI
samples older than 35 days. `maintenance.partitions` keeps three months of
partitions ahead and drops audit months only once they are entirely older than
13 months.
