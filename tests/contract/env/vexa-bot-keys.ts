// vexa-bot-keys.test.ts configuration: a hosted Vexa account's two scoped keys.
// Imported before any server module, because env.ts reads process.env once.
import { setEnv } from "../harness";

setEnv({
  USE_STUB_PROVIDERS: "false",
  BOT_PROVIDER: "vexa",
  VEXA_API_URL: "https://api.cloud.vexa.ai",
  VEXA_API_KEY: "vxa_bot_test-key",
  VEXA_TRANSCRIPTION_API_KEY: "vxa_tx_test-key",
  VEXA_CHAT_ENABLED: "true",
});
