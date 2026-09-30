import { setEnv } from "../harness";

setEnv({
  USE_STUB_PROVIDERS: "false",
  BOT_PROVIDER: "attendee",
  APP_URL: "https://wiss.example.com",
  ATTENDEE_API_URL: "https://app.attendee.dev",
  ATTENDEE_API_KEY: "test-attendee-key",
  // base64 of "test-attendee-webhook-secret"
  ATTENDEE_WEBHOOK_SECRET: "dGVzdC1hdHRlbmRlZS13ZWJob29rLXNlY3JldA==",
  // Unset: the deployed default, the meeting's own captions.
  ATTENDEE_TRANSCRIPTION: undefined,
  ATTENDEE_RECORDING_VIEW: undefined,
  ATTENDEE_RECORDING_RESOLUTION: undefined,
  BOT_IMAGE_URL: "https://wiss.example.com/brand/wiss-meeting-cover-video.png",
  BOT_EMPTY_LEAVE_SECONDS: undefined,
  BOT_WAITING_ROOM_SECONDS: undefined,
  BOT_NO_ONE_JOINED_SECONDS: undefined,
  STORAGE_DRIVER: "supabase",
  STORAGE_BUCKET_PREFIX: "",
  SUPABASE_URL: "https://storage.example.test",
  SUPABASE_SERVICE_ROLE_KEY: "test-storage-key",
  // Integration tokens are sealed at rest; the Zoom token callback reads one.
  KMS_PROVIDER: "local",
  KMS_KEY_ID: "attendee-contract-passphrase",
  KMS_MASTER_KEYS: undefined,
  KMS_ACTIVE_KEY_ID: undefined,
  BOT_DISPLAY_NAME: undefined,
});
