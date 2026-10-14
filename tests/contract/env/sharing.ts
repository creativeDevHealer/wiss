// sharing.test.ts configuration. Imported before any server module, because env.ts reads process.env once.
import { setEnv } from "../harness";

setEnv({
  USE_STUB_PROVIDERS: "false",
  APP_URL: "https://app.wiss.test",
  AUTH_SECRET: "sharing-test-secret-0123456789abcdef",
  STORAGE_DRIVER: "local",
  RESEND_API_KEY: "test-key",
  EMAIL_PROVIDER_KEY: undefined,
  EMAIL_FROM: "Wiss <hello@wiss.test>",
});
