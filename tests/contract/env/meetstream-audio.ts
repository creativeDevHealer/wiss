import { setEnv } from "../harness";

setEnv({
  USE_STUB_PROVIDERS: "false",
  BOT_PROVIDER: "meetstream",
  APP_URL: "https://wiss.example.com",
  MEETSTREAM_API_URL: "https://api.meetstream.ai/api/v1",
  MEETSTREAM_API_KEY: "test-meetstream-key",
  MEETSTREAM_CALLBACK_SECRET: "test-callback-secret",
  MEETSTREAM_LIVE_TRANSCRIPTION: "true",
  MEETSTREAM_REALTIME_EVENTS: "false",
  MEETSTREAM_AUDIO_BRIDGE_URL: "wss://recorder.example.test/v1/meetstream/audio",
  MEETSTREAM_AUDIO_BRIDGE_SECRET: "test-audio-bridge-secret-1234567890",
  ASR_STREAM_PROVIDER: "openai",
  ASR_API_KEY: "test-openai-key",
  ASR_MODEL: "whisper-1",
});
