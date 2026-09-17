// vexa-bot-scope.test.ts configuration: a hosted Bot-scoped key with no Transcription key.
// Imported before any server module, because env.ts reads process.env once.
import { setEnv } from "../harness";

setEnv({
  USE_STUB_PROVIDERS: "false",
  BOT_PROVIDER: "vexa",
  VEXA_API_URL: "https://api.cloud.vexa.ai",
  VEXA_API_KEY: "vxa_bot_test-key",
  VEXA_TRANSCRIPTION_API_KEY: undefined,
});
