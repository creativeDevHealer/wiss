// openai-embeddings.test.ts configuration. Imported before any server module, because env.ts reads process.env once.
import { setEnv } from "../harness";

setEnv({
  USE_STUB_PROVIDERS: "false",
  LLM_API_KEY: "test-key",
  OPENAI_API_KEY: undefined,
  LLM_BASE_URL: "https://api.openai.com/v1",
  EMBEDDING_MODEL: "text-embedding-3-small",
  OPENAI_EMBEDDING_MODEL: undefined,
});
