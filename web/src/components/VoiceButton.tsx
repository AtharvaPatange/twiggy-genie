import type { VoiceLanguage } from '../hooks/useSpeech';
import { MicIcon, StopIcon, VolumeIcon } from './Icons';

export interface VoiceSettings {
  lang: VoiceLanguage;
  /** Send the message as soon as speech ends, instead of leaving it in the box to review. */
  autoSend: boolean;
  /** Speak Genie's replies. */
  readAloud: boolean;
}

interface ButtonProps {
  listening: boolean;
  disabled: boolean;
  lang: VoiceLanguage;
  onToggle: () => void;
}

/** The mic in the composer. Rendered only where the browser has speech recognition. */
export function VoiceButton({ listening, disabled, lang, onToggle }: ButtonProps) {
  const language = lang === 'hi-IN' ? 'Hindi' : 'English';
  return (
    <button
      type="button"
      className={`icon-button composer-mic${listening ? ' composer-mic-on' : ''}`}
      onClick={onToggle}
      disabled={disabled && !listening}
      aria-pressed={listening}
      aria-label={listening ? 'Stop listening' : `Speak your order in ${language}`}
      title={listening ? 'Stop listening' : `Speak your order (${language})`}
    >
      {listening ? <StopIcon size={18} /> : <MicIcon size={18} />}
    </button>
  );
}

interface OptionsProps {
  settings: VoiceSettings;
  onChange: (next: VoiceSettings) => void;
  canListen: boolean;
  canSpeak: boolean;
}

/** Voice preferences under the composer: language, auto-send and read-aloud. */
export function VoiceOptions({ settings, onChange, canListen, canSpeak }: OptionsProps) {
  if (!canListen && !canSpeak) return null;
  const setLang = (lang: VoiceLanguage) => onChange({ ...settings, lang });
  return (
    <div className="voice-options">
      {canListen ? (
        <>
          <div className="lang-toggle" role="group" aria-label="Voice language">
            <button type="button" className={`lang${settings.lang === 'en-IN' ? ' lang-on' : ''}`} aria-pressed={settings.lang === 'en-IN'} onClick={() => setLang('en-IN')} title="English (India)">
              EN
            </button>
            <button type="button" className={`lang${settings.lang === 'hi-IN' ? ' lang-on' : ''}`} aria-pressed={settings.lang === 'hi-IN'} onClick={() => setLang('hi-IN')} lang="hi" title="हिन्दी (Hindi)">
              हिं
            </button>
          </div>
          <label className="toggle">
            <input type="checkbox" checked={settings.autoSend} onChange={(e) => onChange({ ...settings, autoSend: e.target.checked })} />
            <span>Send when I stop speaking</span>
          </label>
        </>
      ) : null}
      {canSpeak ? (
        <label className="toggle">
          <input type="checkbox" checked={settings.readAloud} onChange={(e) => onChange({ ...settings, readAloud: e.target.checked })} />
          <VolumeIcon size={14} />
          <span>Read replies aloud</span>
        </label>
      ) : null}
    </div>
  );
}
