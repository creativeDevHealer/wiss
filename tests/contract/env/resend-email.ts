// resend-email.test.ts configuration. Imported before any server module, because env.ts reads process.env once.
import { setEnv } from "../harness";

setEnv({
  USE_STUB_PROVIDERS: "false",
  RESEND_API_KEY: "test-key",
  EMAIL_PROVIDER_KEY: undefined,
  EMAIL_FROM: "Wiss <summaries@wiss.test>",
});
