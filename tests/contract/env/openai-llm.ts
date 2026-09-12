// openai-llm.test.ts configuration. Imported before any server module, because env.ts reads process.env once.
import { setEnv } from "../harness";

setEnv({
  USE_STUB_PROVIDERS: "false",
  LLM_PROVIDER: "openai",
  LLM_API_KEY: "test-key",
  OPENAI_API_KEY: undefined,
  LLM_BASE_URL: "https://api.openai.com/v1",
  LLM_SUMMARY_MODEL: "gpt-4.1-mini",
  OPENAI_SUMMARY_MODEL: undefined,
  LLM_MAX_RETRIES: "1",
});
