import { useEffect, useLayoutEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { useSpeechRecognition } from '../hooks/useSpeech';
import { SendIcon, Spinner } from './Icons';
import { useToast } from './Toasts';
import { VoiceButton, VoiceOptions, type VoiceSettings } from './VoiceButton';

const MAX_LENGTH = 2000;

interface Props {
  /** A turn is streaming. */
  busy: boolean;
  /** The conversation is not ready yet (history loading). */
  disabled: boolean;
  /** Returns false if the message was not accepted. */
  onSend: (text: string) => boolean;
  voice: VoiceSettings;
  onVoiceChange: (next: VoiceSettings) => void;
  canSpeak: boolean;
  /** Called when the user starts talking, so a reply being read aloud stops. */
  onListenStart: () => void;
}

const join = (before: string, heard: string) => (before && heard ? `${before} ${heard}` : before || heard);

export function Composer({ busy, disabled, onSend, voice, onVoiceChange, canSpeak, onListenStart }: Props) {
  const toast = useToast();
  const [text, setText] = useState('');
  const input = useRef<HTMLTextAreaElement>(null);
  /** What was in the box before the mic was tapped; speech is appended to it. */
  const beforeSpeech = useRef('');
  const wasBusy = useRef(false);

  const submit = (value: string): boolean => {
    if (busy || disabled) return false;
    const accepted = onSend(value);
    if (accepted) setText('');
    return accepted;
  };

  const speech = useSpeechRecognition({
    lang: voice.lang,
    onInterim: (heard) => setText(join(beforeSpeech.current, heard).slice(0, MAX_LENGTH)),
    onFinal: (heard) => {
      const full = join(beforeSpeech.current, heard).slice(0, MAX_LENGTH);
      setText(full);
      if (voice.autoSend) submit(full);
      else input.current?.focus();
    },
    onError: (message) => toast.error(message),
  });

  const toggleMic = () => {
    if (speech.listening) {
      speech.stop();
      return;
    }
    beforeSpeech.current = text.trim();
    onListenStart();
    speech.start();
  };

  // Grow with the text, up to a few lines.
  useLayoutEffect(() => {
    const el = input.current;
    if (!el) return;
    el.style.height = 'auto';
    const wanted = el.scrollHeight;
    el.style.height = `${Math.min(wanted, 168)}px`;
    // scrollHeight is rounded, so a box sized to it can still show a sliver of scrollbar: only scroll once the cap is hit.
    el.style.overflowY = wanted > 168 ? 'auto' : 'hidden';
  }, [text]);

  // The box is disabled during a turn, which drops keyboard focus. Give it back afterwards on
  // devices with a real keyboard (on phones that would pop the on-screen keyboard over the reply).
  useEffect(() => {
    if (wasBusy.current && !busy && window.matchMedia('(pointer: fine)').matches) {
      const focused = document.activeElement;
      if (!focused || focused === document.body) input.current?.focus({ preventScroll: true });
    }
    wasBusy.current = busy;
  }, [busy]);

  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    submit(text);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return;
    event.preventDefault();
    submit(text);
  };

  const locked = busy || disabled;
  const placeholder = busy
    ? 'Genie is working on it…'
    : speech.listening
      ? voice.lang === 'hi-IN'
        ? 'सुन रहा हूँ… बोलिए'
        : 'Listening… say your order'
      : 'Ask for a dish, a craving or a budget';

  return (
    <div className="composer-wrap">
      <form className={`composer${busy ? ' composer-busy' : ''}${speech.listening ? ' composer-listening' : ''}`} onSubmit={onSubmit}>
        {speech.supported ? <VoiceButton listening={speech.listening} disabled={locked} lang={voice.lang} onToggle={toggleMic} /> : null}
        <label className="visually-hidden" htmlFor="composer-input">
          Message Genie
        </label>
        <textarea
          id="composer-input"
          ref={input}
          className="composer-input"
          rows={1}
          value={text}
          maxLength={MAX_LENGTH}
          placeholder={placeholder}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={onKeyDown}
          disabled={locked}
          enterKeyHint="send"
          autoComplete="off"
          aria-describedby="composer-hint"
        />
        <button type="submit" className="composer-send" disabled={locked || text.trim().length === 0} aria-label={busy ? 'Genie is working' : 'Send message'}>
          {busy ? <Spinner size={16} /> : <SendIcon size={18} />}
        </button>
      </form>
      <div className="composer-foot">
        <VoiceOptions settings={voice} onChange={onVoiceChange} canListen={speech.supported} canSpeak={canSpeak} />
        <p className="composer-hint" id="composer-hint">
          {busy ? (
            <span className="composer-working" role="status">
              Genie is working…
            </span>
          ) : (
            <>
              <kbd>Enter</kbd> to send · <kbd>Shift</kbd> + <kbd>Enter</kbd> for a new line
            </>
          )}
        </p>
      </div>
    </div>
  );
}
