import { inr, mmss } from '../format';
import { useNow } from '../hooks/useNow';
import type { SecondConfirmation } from '../types';
import { AlertIcon, CheckIcon, ClockIcon } from './Icons';
import { reasonList, type CardStatus, type ConfirmationRules } from './PreviewCard';

interface Props {
  confirmation: SecondConfirmation;
  status: CardStatus;
  busy: boolean;
  /** When the confirmation this belongs to stops being valid (from the preview that started it). */
  expiresAt?: string;
  rules: ConfirmationRules;
  onSend: (text: string) => void;
}

/**
 * The second "are you sure?" for large or over-budget orders. It looks
 * different from the preview on purpose: nothing has been placed yet, and the
 * user has to say yes again, in a new message, before anything is.
 */
export function SecondConfirmCard({ confirmation, status, busy, expiresAt, rules, onSend }: Props) {
  const open = status === 'open';
  const now = useNow(1000, open && expiresAt !== undefined);
  const secondsLeft = expiresAt ? Math.max(0, Math.floor((Date.parse(expiresAt) - now) / 1000)) : null;
  const expired = secondsLeft !== null && !(secondsLeft > 0);
  const canAnswer = open && !expired && !busy;
  const why = confirmation.reasons.length ? reasonList(confirmation.reasons, rules) : null;

  return (
    <section className={`card confirm2${open && !expired ? '' : ' card-muted'}`} aria-label="Second confirmation needed">
      <header className="confirm2-head">
        <span className="confirm2-icon">
          <AlertIcon size={18} />
        </span>
        <div>
          <p className="eyebrow">Second confirmation</p>
          <h3 className="card-title">
            Confirm once more: <span className="num">{inr(confirmation.total)}</span>
          </h3>
        </div>
        {status === 'placed' ? (
          <span className="badge badge-ok">
            <CheckIcon size={12} /> Confirmed
          </span>
        ) : status === 'closed' ? (
          <span className="badge">No longer active</span>
        ) : expired ? (
          <span className="badge badge-warn">Expired</span>
        ) : secondsLeft !== null ? (
          <span className="badge badge-timer" role="timer" aria-label={`Valid for ${mmss(secondsLeft)}`}>
            <ClockIcon size={12} />
            <span className="num">{mmss(secondsLeft)}</span>
          </span>
        ) : null}
      </header>
      <p className="confirm2-text">
        <strong>Nothing has been placed yet.</strong> This order needs a second yes{why ? ` because ${why}` : ''}.
      </p>
      {open && expired ? <p className="confirm2-text">The confirmation window has closed. Ask Genie to check out again.</p> : null}
      <footer className="card-actions">
        {open && expired ? (
          <button type="button" className="button button-primary" disabled={busy} onClick={() => onSend('Checkout')}>
            Refresh preview
          </button>
        ) : (
          <>
            <button type="button" className="button button-warn" disabled={!canAnswer} onClick={() => onSend('Yes, go ahead')}>
              Yes, go ahead
            </button>
            <button type="button" className="button button-ghost" disabled={!canAnswer} onClick={() => onSend('No, cancel it')}>
              No, cancel it
            </button>
          </>
        )}
      </footer>
    </section>
  );
}
