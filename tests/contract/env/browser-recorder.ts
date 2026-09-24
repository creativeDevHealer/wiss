import { setEnv } from "../harness";
setEnv({
  USE_STUB_PROVIDERS: "false", BOT_PROVIDER: "browser",
  BROWSER_RECORDER_API_URL: "https://recorder.example.test",
  BROWSER_RECORDER_API_KEY: "test-recorder-key",
  MEETSTREAM_API_KEY: "test-meetstream-key", MEETSTREAM_API_URL: "https://api.meetstream.ai/api/v1",
});
