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
  MEETSTREAM_VOICE_INACTIVITY_SECONDS: "1800",
  // Off in production; on here so the empty-room check itself is exercised.
  MEETSTREAM_PRESENCE_CHECK: "true",
  BOT_EMPTY_LEAVE_SECONDS: undefined,
  STORAGE_DRIVER: "supabase",
  STORAGE_BUCKET_PREFIX: "",
  SUPABASE_URL: "https://storage.example.test",
  SUPABASE_SERVICE_ROLE_KEY: "test-storage-key",
  VEXA_API_KEY: "legacy-key",
  VEXA_API_URL: "https://api.cloud.vexa.ai",
});
