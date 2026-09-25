// vexa-bot.test.ts configuration. Imported before any server module, because env.ts reads process.env once.
import { setEnv } from "../harness";

setEnv({
  USE_STUB_PROVIDERS: "false",
  BOT_PROVIDER: "vexa",
  VEXA_API_URL: "https://api.cloud.vexa.ai",
  VEXA_API_KEY: "test-key",
  VEXA_CHAT_ENABLED: "false",
  // An obsolete deployment variable must not restore Wiss's silence timeout.
  BOT_IDLE_LEAVE_SECONDS: "1",
});
