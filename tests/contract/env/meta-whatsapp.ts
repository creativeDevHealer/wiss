// meta-whatsapp.test.ts configuration. Imported before any server module, because env.ts reads process.env once.
import { setEnv } from "../harness";

setEnv({
  USE_STUB_PROVIDERS: "false",
  WHATSAPP_PROVIDER: "meta",
  WHATSAPP_PHONE_ID: "106540352242922",
  WHATSAPP_BUSINESS_PHONE_NUMBER_ID: undefined,
  WHATSAPP_PHONE_NUMBER_ID: undefined,
  WHATSAPP_TOKEN: "test-key",
  WHATSAPP_BUSINESS_ACCESS_TOKEN: undefined,
  WHATSAPP_ACCESS_TOKEN: undefined,
  WHATSAPP_API_VERSION: undefined,
  WHATSAPP_TEMPLATE_SUMMARY: "meeting_summary",
  WHATSAPP_TEMPLATE_LANG: "he",
  WHATSAPP_TEMPLATE_COMPACT_SUMMARY: "wiss_meeting_summary_v3",
  WHATSAPP_TEMPLATE_RICH_SUMMARY: "wiss_meeting_summary_v2",
});
