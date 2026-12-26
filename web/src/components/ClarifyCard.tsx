import type { Clarification } from '../types';

interface Props {
  clarify: Clarification;
  /** False once the question is no longer the latest message, or while a turn is running. */
  enabled: boolean;
  /** The reply text already says the question: show only the options. */
  hideQuestion: boolean;
  onSend: (text: string) => void;
}

/** A question Genie needs answered before it can go on, with one-tap answers. */
export function ClarifyCard({ clarify, enabled, hideQuestion, onSend }: Props) {
  return (
    <section className="clarify" aria-label="Genie has a question">
      {hideQuestion ? null : <p className="clarify-question">{clarify.question}</p>}
      {clarify.options.length > 0 ? (
        <div className="chip-row" role="group" aria-label="Answers">
          {clarify.options.map((option) => (
            <button key={option} type="button" className="chip chip-action" disabled={!enabled} onClick={() => onSend(option)}>
              {option}
            </button>
          ))}
        </div>
      ) : null}
      {enabled ? <p className="clarify-hint">Tap an answer, or type your own.</p> : null}
    </section>
  );
}
