import "server-only";
import { env } from "../env";
import { recogniserWithModel, type AsrAdapter } from "../adapters/asr";
import { elevenLabsAdapter, googleSttAdapter, sonioxAdapter } from "../adapters/asr-extra";

/**
 * The engines a bake-off runs on each window. diagnostics/bakeoff.ts
 *
 * Batch engines are the recognisers this deployment can call: OpenAI and
 * Deepgram (Wiss's processors already) when their keys are set, with OpenAI's
 * model variants beside ASR_MODEL; ElevenLabs, Soniox and Google only when an
 * operator has set their key, and marked `new_processor` because Wiss sends
 * them nothing otherwise.
 *
 * Stored engines cost nothing: the meeting's own transcripts for the same
 * stretch — the bot provider's live text, and the recogniser's when that is
 * what was kept. A realtime model cannot be re-run on a recording, so the
 * stored live text is the only realtime entry.
 *
 * Prices are list prices per audio minute as published when this was written,
 * for an order of magnitude only; the report calls them estimates.
 */

export interface EngineSpec {
  id: string;
  vendor: string;
  model: string;
  label: string;
  kind: "batch" | "stored";
  new_processor: boolean;
  usd_per_minute: number | null;
}

const OPENAI_PRICE: Record<string, number> = {
  "whisper-1": 0.006,
  "gpt-4o-transcribe": 0.006,
  "gpt-4o-mini-transcribe": 0.003,
};

export const STORED_LIVE = "stored:live";
export const STORED_RECOGNISER = "stored:recogniser";

export function storedEngines(): EngineSpec[] {
  return [
    {
      id: STORED_LIVE, vendor: "skribby", model: env.skribbyTranscriptionModel, kind: "stored", new_processor: false, usd_per_minute: null,
      label: `Live transcript as stored (bot provider's realtime model; SKRIBBY_TRANSCRIPTION_MODEL is now ${env.skribbyTranscriptionModel})`,
    },
    {
      id: STORED_RECOGNISER, vendor: "wiss", model: "stored", kind: "stored", new_processor: false, usd_per_minute: null,
      label: "Recogniser transcript as stored (when the meeting kept it)",
    },
  ];
}

/** The batch engines this deployment can run now. */
export function batchEngines(): EngineSpec[] {
  const out: EngineSpec[] = [];
  if (env.asrApiKey) {
    for (const model of [...new Set([env.asrModel, ...env.bakeoffOpenAiModels])]) {
      out.push({
        id: `openai:${model}`, vendor: "openai", model, kind: "batch", new_processor: false,
        usd_per_minute: OPENAI_PRICE[model] ?? null,
        label: `OpenAI ${model}${model === env.asrModel ? " (ASR_MODEL)" : ""}`,
      });
    }
  }
  if (env.deepgramApiKey) {
    out.push({
      id: `deepgram:${env.deepgramModel}`, vendor: "deepgram", model: env.deepgramModel, kind: "batch", new_processor: false,
      usd_per_minute: 0.0043, label: `Deepgram ${env.deepgramModel}`,
    });
  }
  if (env.elevenlabsApiKey) {
    out.push({
      id: `elevenlabs:${env.elevenlabsSttModel}`, vendor: "elevenlabs", model: env.elevenlabsSttModel, kind: "batch", new_processor: true,
      usd_per_minute: 0.0067, label: `ElevenLabs ${env.elevenlabsSttModel}`,
    });
  }
  if (env.sonioxApiKey) {
    out.push({
      id: `soniox:${env.sonioxAsyncModel}`, vendor: "soniox", model: env.sonioxAsyncModel, kind: "batch", new_processor: true,
      usd_per_minute: 0.0017, label: `Soniox ${env.sonioxAsyncModel} (async)`,
    });
  }
  if (env.googleSttApiKey) {
    out.push({
      id: `google:${env.googleSttModel}`, vendor: "google", model: env.googleSttModel, kind: "batch", new_processor: true,
      usd_per_minute: 0.016, label: `Google Speech-to-Text v1 ${env.googleSttModel}`,
    });
  }
  return out;
}

/** The recogniser behind a batch engine id. */
export function adapterFor(engine: EngineSpec): AsrAdapter {
  switch (engine.vendor) {
    case "openai": return recogniserWithModel("openai", engine.model);
    case "deepgram": return recogniserWithModel("deepgram", engine.model);
    case "elevenlabs": return elevenLabsAdapter(engine.model);
    case "soniox": return sonioxAdapter(engine.model);
    case "google": return googleSttAdapter(engine.model);
    default: throw new Error(`no recogniser for engine ${engine.id}`);
  }
}
