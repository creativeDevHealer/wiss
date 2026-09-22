import "./meetstream-bot";
import { setEnv } from "../harness";

setEnv({
  ASR_BATCH_PROVIDER: "openai",
  ASR_API_KEY: "test-asr-key",
  OPENAI_API_KEY: "test-openai-key",
  ASR_MODEL: "whisper-1",
  ASR_FALLBACK_PROVIDER: undefined,
  TRANSCRIPT_SOURCE: "asr",
});
