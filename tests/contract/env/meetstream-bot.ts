import { setEnv } from "../harness";

setEnv({
  USE_STUB_PROVIDERS: "false",
  BOT_PROVIDER: "meetstream",
  APP_URL: "https://wiss.example.com",
  MEETSTREAM_API_URL: "https://api.meetstream.ai/api/v1",
  MEETSTREAM_API_KEY: "test-meetstream-key",
  MEETSTREAM_CALLBACK_SECRET: "test-callback-secret",
  MEETSTREAM_LIVE_TRANSCRIPTION: "true",
  MEETSTREAM_LIVE_LANGUAGES: "en",
  BOT_IMAGE_URL: "https://wiss.example.com/brand/wiss-meeting-cover-video.png",
  // Unset: the leave timers under test are the deployed defaults.
  MEETSTREAM_VOICE_INACTIVITY_SECONDS: undefined,
  // Off in production; on here so the empty-room check itself is exercised.
  MEETSTREAM_PRESENCE_CHECK: "true",
  // Off so every create_bot body below is compared whole; the realtime
  // events are switched on by the tests that exercise them.
  MEETSTREAM_REALTIME_EVENTS: "false",
  MEETSTREAM_SCHEDULED_JOIN: undefined,
  MEETSTREAM_JOIN_EARLY_SECONDS: undefined,
  BOT_EMPTY_LEAVE_SECONDS: undefined,
  BOT_WAITING_ROOM_SECONDS: undefined,
  BOT_NO_ONE_JOINED_SECONDS: undefined,
  BOT_JOIN_LEAD_SECONDS: undefined,
  // Below the floor, so the 50 MB floor applies: a test can exceed it without
  // allocating the 800 MB default.
  RECORDING_MAX_BYTES: "1",
  STORAGE_DRIVER: "supabase",
  STORAGE_BUCKET_PREFIX: "",
  SUPABASE_URL: "https://storage.example.test",
  SUPABASE_SERVICE_ROLE_KEY: "test-storage-key",
  VEXA_API_KEY: "legacy-key",
  VEXA_API_URL: "https://api.cloud.vexa.ai",
});
