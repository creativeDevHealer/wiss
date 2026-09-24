import { JobStore } from "./store.mjs";
import { RecorderRunner } from "./runner.mjs";
import { createApi } from "./api.mjs";
import { pruneMedia } from "./retention.mjs";
import { attachMeetstreamAudioBridge } from "./audio-bridge.mjs";

function seconds(name, fallback, min, max) {
  const value = Number(process.env[name] || fallback);
  if (!Number.isInteger(value) || value < min || value > max) throw new Error(`Invalid ${name}`);
  return value;
}

const store = new JobStore(process.env.RECORDER_DATA_DIR || "/data");
await store.load();
const runner = new RecorderRunner(store, {
  emptyLeaveSeconds: seconds("RECORDER_EMPTY_LEAVE_SECONDS", 60, 60, 1800),
  joinTimeoutSeconds: seconds("RECORDER_JOIN_TIMEOUT_SECONDS", 600, 30, 1800),
  maxMeetingSeconds: seconds("RECORDER_MAX_MEETING_SECONDS", 7200, 60, 14400),
  minFreeBytes: 2 * 1024 ** 3,
});
await runner.recover();
const retentionHours = seconds("RECORDER_RETENTION_HOURS", 72, 24, 720);
await pruneMedia(store, retentionHours);
let pruning = false;
const retentionTimer = setInterval(async () => {
  if (pruning) return;
  pruning = true;
  try { await pruneMedia(store, retentionHours); }
  catch { console.error("Recorder retention check failed"); }
  finally { pruning = false; }
}, 3600000);
retentionTimer.unref();
const server = createApi({ store, runner, apiKey: process.env.RECORDER_API_KEY });
const bridgeConfigured = !!process.env.WISS_APP_URL || !!process.env.MEETSTREAM_AUDIO_BRIDGE_SECRET;
if (bridgeConfigured && (!process.env.WISS_APP_URL || !process.env.MEETSTREAM_AUDIO_BRIDGE_SECRET)) {
  throw new Error("WISS_APP_URL and MEETSTREAM_AUDIO_BRIDGE_SECRET must be configured together");
}
const audioBridge = bridgeConfigured ? attachMeetstreamAudioBridge(server, {
  appUrl: process.env.WISS_APP_URL,
  secret: process.env.MEETSTREAM_AUDIO_BRIDGE_SECRET,
}) : null;
server.listen(Number(process.env.PORT || 3001), "0.0.0.0", () => console.info("Recorder API ready"));
let closing = false;
for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, async () => {
  if (closing) return;
  closing = true;
  clearInterval(retentionTimer);
  audioBridge?.close();
  server.close();
  await runner.shutdown();
  server.closeAllConnections();
});
