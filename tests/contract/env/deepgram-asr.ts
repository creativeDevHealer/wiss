// deepgram-asr.test.ts configuration. Imported before any server module, because env.ts reads process.env once.
import { setEnv } from "../harness";

setEnv({
  USE_STUB_PROVIDERS: "false",
  ASR_BATCH_PROVIDER: "deepgram",
  ASR_PROVIDER: undefined,
  DEEPGRAM_API_KEY: "test-key",
  DEEPGRAM_MODEL: "nova-3",
  ASR_API_KEY: undefined,
  OPENAI_API_KEY: undefined,
  ASR_FALLBACK_PROVIDER: "none",
});
