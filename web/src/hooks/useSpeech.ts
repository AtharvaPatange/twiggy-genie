import { useCallback, useEffect, useRef, useState } from 'react';

// The Web Speech API is not in every TypeScript DOM lib, and Chrome still ships
// it prefixed. These are the few members this app uses.
interface RecognitionAlternative {
  readonly transcript: string;
}
interface RecognitionResult {
  readonly isFinal: boolean;
  readonly length: number;
  readonly [index: number]: RecognitionAlternative | undefined;
}
interface RecognitionEvent {
  readonly results: { readonly length: number; readonly [index: number]: RecognitionResult | undefined };
}
interface Recognition {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives: number;
  onstart: (() => void) | null;
  onresult: ((event: RecognitionEvent) => void) | null;
  onerror: ((event: { error: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}
type RecognitionConstructor = new () => Recognition;

function recognitionConstructor(): RecognitionConstructor | null {
  const w = window as unknown as { SpeechRecognition?: RecognitionConstructor; webkitSpeechRecognition?: RecognitionConstructor };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

export type VoiceLanguage = 'en-IN' | 'hi-IN';
export const isVoiceLanguage = (value: unknown): value is VoiceLanguage => value === 'en-IN' || value === 'hi-IN';

const ERRORS: Record<string, string> = {
  'not-allowed': 'Microphone access is blocked. Allow it in your browser’s site settings to order by voice.',
  'service-not-allowed': 'Voice input is not allowed in this browser.',
  'audio-capture': 'No microphone was found.',
  'no-speech': 'I did not hear anything. Tap the mic and try again.',
  network: 'Voice recognition needs a network connection.',
  'language-not-supported': 'This browser cannot recognise that language.',
};

interface RecognitionOptions {
  lang: VoiceLanguage;
  /** Called with everything heard so far, while the person is still speaking. */
  onInterim: (text: string) => void;
  /** Called once with the final transcript when they stop. */
  onFinal: (text: string) => void;
  onError: (message: string) => void;
}

export interface VoiceInput {
  supported: boolean;
  listening: boolean;
  start: () => void;
  stop: () => void;
}

/** Speech-to-text for the composer (Web Speech API). `supported` is false where the browser has none. */
export function useSpeechRecognition(options: RecognitionOptions): VoiceInput {
  const [supported] = useState(() => recognitionConstructor() !== null);
  const [listening, setListening] = useState(false);
  const active = useRef<Recognition | null>(null);
  const latest = useRef(options);
  useEffect(() => {
    latest.current = options;
  });

  const stop = useCallback(() => {
    active.current?.stop();
  }, []);

  const start = useCallback(() => {
    const Ctor = recognitionConstructor();
    if (!Ctor || active.current) return;
    const recognition = new Ctor();
    recognition.lang = latest.current.lang;
    recognition.continuous = false;
    recognition.interimResults = true;
    recognition.maxAlternatives = 1;

    let finalText = '';
    recognition.onstart = () => setListening(true);
    recognition.onresult = (event) => {
      let settled = '';
      let interim = '';
      for (let i = 0; i < event.results.length; i += 1) {
        const result = event.results[i];
        const transcript = result?.[0]?.transcript ?? '';
        if (result?.isFinal) settled += transcript;
        else interim += transcript;
      }
      finalText = settled.trim();
      latest.current.onInterim(`${settled}${interim}`.replace(/\s+/g, ' ').trim());
    };
    recognition.onerror = (event) => {
      if (event.error === 'aborted') return;
      latest.current.onError(ERRORS[event.error] ?? 'Voice input stopped unexpectedly. Please try again.');
    };
    recognition.onend = () => {
      if (active.current === recognition) active.current = null;
      setListening(false);
      if (finalText) latest.current.onFinal(finalText);
    };

    active.current = recognition;
    try {
      recognition.start();
    } catch {
      active.current = null;
      setListening(false);
      latest.current.onError('Voice input could not start. Please try again.');
    }
  }, []);

  useEffect(
    () => () => {
      const recognition = active.current;
      active.current = null;
      if (recognition) {
        recognition.onend = null;
        recognition.onresult = null;
        recognition.onerror = null;
        recognition.abort();
      }
    },
    [],
  );

  return { supported, listening, start, stop };
}

export interface Speaker {
  supported: boolean;
  speak: (text: string, fallbackLang: VoiceLanguage) => void;
  cancel: () => void;
}

const DEVANAGARI = /[\u0900-\u097F]/;

/** Text-to-speech for "read replies aloud" (speechSynthesis). */
export function useSpeaker(): Speaker {
  const [supported] = useState(() => 'speechSynthesis' in window && 'SpeechSynthesisUtterance' in window);

  const cancel = useCallback(() => {
    if (supported) window.speechSynthesis.cancel();
  }, [supported]);

  const speak = useCallback(
    (text: string, fallbackLang: VoiceLanguage) => {
      if (!supported) return;
      const plain = text
        .replace(/\*\*/g, '')
        .replace(/^\s*[•\-*]\s+/gm, '')
        .replace(/₹\s?/g, 'rupees ')
        .trim();
      if (!plain) return;
      window.speechSynthesis.cancel();
      const utterance = new SpeechSynthesisUtterance(plain);
      utterance.lang = DEVANAGARI.test(plain) ? 'hi-IN' : fallbackLang;
      window.speechSynthesis.speak(utterance);
    },
    [supported],
  );

  useEffect(() => cancel, [cancel]);

  return { supported, speak, cancel };
}
