import { setEnv } from "../harness";

setEnv({
  USE_STUB_PROVIDERS: "false",
  BOT_PROVIDER: "skribby",
  APP_URL: "https://wiss.example.com",
  // Unset: the EU region and the deployed default model.
  SKRIBBY_API_URL: undefined,
  SKRIBBY_API_KEY: "test-skribby-key",
  SKRIBBY_WEBHOOK_SECRET: "test-skribby-webhook-secret",
  SKRIBBY_TRANSCRIPTION_MODEL: undefined,
  SKRIBBY_MEET_ACCOUNT_ID: undefined,
  SKRIBBY_TEAMS_ACCOUNT_ID: "teams-account-1",
  BOT_IMAGE_URL: "https://wiss.example.com/brand/wiss-meeting-cover-video.png",
  BOT_EMPTY_LEAVE_SECONDS: undefined,
  BOT_WAITING_ROOM_SECONDS: undefined,
  BOT_NO_ONE_JOINED_SECONDS: undefined,
  ASR_DEFAULT_LANGUAGE: undefined,
  STORAGE_DRIVER: "supabase",
  STORAGE_BUCKET_PREFIX: "",
  SUPABASE_URL: "https://storage.example.test",
  SUPABASE_SERVICE_ROLE_KEY: "test-storage-key",
  // Integration tokens are sealed at rest; the Zoom ZAK lookup reads one.
  KMS_PROVIDER: "local",
  KMS_KEY_ID: "skribby-contract-passphrase",
  KMS_MASTER_KEYS: undefined,
  KMS_ACTIVE_KEY_ID: undefined,
  BOT_DISPLAY_NAME: undefined,
});
