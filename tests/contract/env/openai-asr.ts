// openai-asr.test.ts configuration. Imported before any server module, because env.ts reads process.env once.
import { setEnv } from "../harness";

setEnv({
  USE_STUB_PROVIDERS: "false",
  ASR_BATCH_PROVIDER: "openai",
  ASR_PROVIDER: undefined,
  ASR_API_KEY: "test-key",
  OPENAI_API_KEY: undefined,
  ASR_MODEL: "whisper-1",
  OPENAI_TRANSCRIPTION_MODEL: undefined,
  ASR_FALLBACK_PROVIDER: "none",
});
