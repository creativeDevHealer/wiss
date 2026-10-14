// asr-extra.test.ts configuration. Imported before any server module, because env.ts reads process.env once.
import { setEnv } from "../harness";

setEnv({
  USE_STUB_PROVIDERS: "false",
  ASR_BATCH_PROVIDER: "openai",
  ASR_PROVIDER: undefined,
  ASR_API_KEY: "test-openai-key",
  OPENAI_API_KEY: undefined,
  ASR_MODEL: "gpt-4o-transcribe",
  ASR_BAKEOFF_OPENAI_MODELS: "gpt-4o-transcribe,whisper-1",
  DEEPGRAM_API_KEY: "test-deepgram-key",
  DEEPGRAM_MODEL: "nova-3",
  ELEVENLABS_API_KEY: "test-elevenlabs-key",
  ELEVENLABS_STT_MODEL: undefined,
  SONIOX_API_KEY: "test-soniox-key",
  SONIOX_ASYNC_MODEL: undefined,
  GOOGLE_STT_API_KEY: "test-google-key",
  GOOGLE_STT_MODEL: undefined,
  SKRIBBY_TRANSCRIPTION_MODEL: undefined,
});
