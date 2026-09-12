"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useLocale } from "@/lib/i18n/client";
import { isLocale, type Locale } from "@/lib/i18n/config";

/**
 * Voice input for a question box (FR-ASK-004), on the browser's own speech
 * recogniser.
 *
 * Where the browser has none — Firefox, most in-app WebViews — `supported` is
 * false, and the control says so up front rather than failing on press. This
 * hook sends nothing to our servers until the user submits the question — but
 * the recognition is the browser's own, and in Chrome and Edge that means the
 * spoken question goes to the browser vendor's speech service. That is why it
 * is used only for a question the user chooses to speak, and never for meeting
 * audio: meeting audio goes only to the server's recogniser (useLiveTranscript).
 */

interface SpeechAlternative {
  transcript: string;
}
interface SpeechResult {
  isFinal: boolean;
  0: SpeechAlternative;
}
interface SpeechEvent {
  resultIndex: number;
  results: ArrayLike<SpeechResult>;
}
interface Recognition {
  lang: string;
  interimResults: boolean;
  continuous: boolean;
  start(): void;
  stop(): void;
  abort(): void;
  onresult: ((e: SpeechEvent) => void) | null;
  onend: (() => void) | null;
  onerror: (() => void) | null;
}
type RecognitionCtor = new () => Recognition;

function recognitionCtor(): RecognitionCtor | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as {
    SpeechRecognition?: RecognitionCtor;
    webkitSpeechRecognition?: RecognitionCtor;
  };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

/** The recogniser's language tag for each language the product speaks. */
const SPEECH_LANG: Record<Locale, string> = { he: "he-IL", en: "en-US" };

/**
 * `lang` is a meeting's language ("he" / "en") or a full BCP 47 tag. Without
 * one, the question is heard in the interface language (C22, NFR-004): a
 * question typed in English would be spoken in English too.
 */
export function useDictation(onText: (text: string, final: boolean) => void, lang?: string) {
  const uiLocale = useLocale();
  const recognitionLang = !lang ? SPEECH_LANG[uiLocale] : isLocale(lang) ? SPEECH_LANG[lang] : lang;
  const [supported, setSupported] = useState(false);
  const [listening, setListening] = useState(false);
  const rec = useRef<Recognition | null>(null);
  const callback = useRef(onText);
  callback.current = onText;

  // Detected after mount, never during render: the server has no window, and a
  // mismatch between the two renders would be a hydration error.
  useEffect(() => {
    setSupported(recognitionCtor() !== null);
    return () => rec.current?.abort();
  }, []);

  const start = useCallback(() => {
    const Ctor = recognitionCtor();
    if (!Ctor || rec.current) return;
    const r = new Ctor();
    r.lang = recognitionLang;
    r.interimResults = true;
    r.continuous = false;
    r.onresult = (e) => {
      let text = "";
      let final = false;
      for (let i = 0; i < e.results.length; i++) {
        text += e.results[i][0].transcript;
        if (e.results[i].isFinal) final = true;
      }
      callback.current(text.trim(), final);
    };
    const done = () => {
      rec.current = null;
      setListening(false);
    };
    r.onend = done;
    r.onerror = done;
    rec.current = r;
    setListening(true);
    r.start();
  }, [recognitionLang]);

  const stop = useCallback(() => rec.current?.stop(), []);

  return { supported, listening, start, stop };
}
