// Exercise application defaults, not the historical model pinned by openai-llm.
import { setEnv } from "../harness";

setEnv({
  USE_STUB_PROVIDERS: "false",
  LLM_PROVIDER: "openai",
  LLM_API_KEY: "test-key",
  OPENAI_API_KEY: undefined,
  LLM_BASE_URL: "https://api.openai.com/v1",
  LLM_SUMMARY_MODEL: undefined,
  OPENAI_SUMMARY_MODEL: undefined,
  LLM_TRIGGER_MODEL: undefined,
  LLM_SUGGEST_MODEL: undefined,
  LLM_MAX_RETRIES: "1",
});
