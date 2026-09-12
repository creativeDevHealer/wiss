// stripe-psp.test.ts configuration. Imported before any server module, because env.ts reads process.env once.
import { setEnv } from "../harness";

setEnv({
  USE_STUB_PROVIDERS: "false",
  PSP_PROVIDER: "stripe",
  STRIPE_SECRET_KEY: "test-key",
  PSP_SECRET_KEY: undefined,
  STRIPE_API_VERSION: "2024-06-20",
  STRIPE_WEBHOOK_SECRET: "whsec_test-key",
  PSP_WEBHOOK_SECRET: undefined,
});
