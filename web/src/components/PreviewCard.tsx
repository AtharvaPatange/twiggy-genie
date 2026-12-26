import { inr, mmss, plural } from '../format';
import { useNow } from '../hooks/useNow';
import type { PreviewView } from '../types';
import { AlertIcon, CheckIcon, ClockIcon, PinIcon, ShieldIcon } from './Icons';
import { ItemLines } from './ItemLines';

/** Where a preview stands in the conversation. */
export type CardStatus =
  /** The latest assistant message: its buttons are live. */
  | 'open'
  /** A later message placed the order. */
  | 'placed'
  /** The conversation has moved on. */
  | 'closed';

export interface ConfirmationRules {
  /** Orders above this total always need a second confirmation. */
  highValueThreshold: number | null;
  /** The user's default budget, if any. */
  budget: number | null;
}

/** Turns a second-confirmation reason code into the words shown to the user. */
export function reasonText(reason: string, rules: ConfirmationRules): string {
  if (reason === 'HIGH_VALUE') {
    return rules.highValueThreshold !== null ? `it is above the ${inr(rules.highValueThreshold)} threshold for large orders` : 'it is a large order';
  }
  if (reason === 'OVER_BUDGET') {
    return rules.budget !== null ? `it is over your default budget of ${inr(rules.budget)}` : 'it is over your default budget';
  }
  return reason.replace(/_/g, ' ').toLowerCase();
}

export function reasonList(reasons: string[], rules: ConfirmationRules): string {
  return reasons.map((r) => reasonText(r, rules)).join(' and ');
}

interface Props {
  preview: PreviewView;
  status: CardStatus;
  /** A turn is streaming: nothing can be sent right now. */
  busy: boolean;
  /** True when the cart no longer matches what this preview shows (only checked for the open preview). */
  cartChanged: boolean;
  rules: ConfirmationRules;
  onSend: (text: string) => void;
}

/**
 * The order preview: everything the user is about to pay for, and the two
 * buttons that answer it. "Place order" does not call an order API: it sends
 * the words "Yes, place the order" through the chat, because the server only
 * places an order after an explicit yes message from the user.
 */
export function PreviewCard({ preview, status, busy, cartChanged, rules, onSend }: Props) {
  const open = status === 'open';
  const now = useNow(1000, open);
  const secondsLeft = Math.max(0, Math.floor((Date.parse(preview.expires_at) - now) / 1000));
  const expired = !(secondsLeft > 0);
  const canAnswer = open && !expired && !cartChanged && !busy;
  // The profile budget is the one a second confirmation refers to.
  const budgetRules: ConfirmationRules = preview.budget.source === 'profile' && preview.budget.limit !== null ? { ...rules, budget: preview.budget.limit } : rules;

  return (
    <section className={`card preview${open && !expired ? '' : ' card-muted'}`} aria-label={`Order preview from ${preview.restaurant.name}`}>
      <header className="card-head">
        <div>
          <p className="eyebrow">Order preview</p>
          <h3 className="card-title">{preview.restaurant.name}</h3>
          <p className="card-sub">
            {preview.restaurant.cuisine} · {plural(preview.item_count, 'item')}
          </p>
        </div>
        {status === 'placed' ? (
          <span className="badge badge-ok">
            <CheckIcon size={12} /> Order placed
          </span>
        ) : status === 'closed' ? (
          <span className="badge">No longer active</span>
        ) : expired ? (
          <span className="badge badge-warn">Expired</span>
        ) : (
          <span className={`badge badge-timer${secondsLeft <= 30 ? ' badge-warn' : ''}`} role="timer" aria-label={`Valid for ${mmss(secondsLeft)}`}>
            <ClockIcon size={12} />
            <span className="num">{mmss(secondsLeft)}</span>
          </span>
        )}
      </header>

      <ItemLines items={preview.items} />

      <dl className="totals">
        <div className="totals-row">
          <dt>Delivery</dt>
          <dd className="num">{preview.delivery_fee > 0 ? inr(preview.delivery_fee) : 'Free'}</dd>
        </div>
        <div className="totals-row totals-grand">
          <dt>Total</dt>
          <dd className="num">{inr(preview.total)}</dd>
        </div>
      </dl>

      <ul className="facts">
        <li>
          <ClockIcon size={15} />
          <span>
            Arrives in about <strong className="num">{preview.eta_minutes} min</strong>
          </span>
        </li>
        <li>
          <PinIcon size={15} />
          <span>
            {preview.delivery_address.address}, {preview.delivery_address.city}
          </span>
        </li>
        {preview.budget.limit !== null ? (
          <li className={preview.budget.within_budget ? '' : 'fact-warn'}>
            <ShieldIcon size={15} />
            <span>
              {preview.budget.within_budget
                ? `Within ${preview.budget.source === 'request' ? 'your limit for this order' : 'your budget'} of ${inr(preview.budget.limit)}`
                : `${inr(preview.budget.exceeded_by)} over ${preview.budget.source === 'request' ? 'your limit for this order' : 'your budget'} of ${inr(preview.budget.limit)}`}
            </span>
          </li>
        ) : null}
      </ul>

      {preview.requires_second_confirmation ? (
        <div className="notice notice-warn">
          <AlertIcon size={16} />
          <span>
            This order will need a second confirmation
            {preview.second_confirmation_reasons.length ? `: ${reasonList(preview.second_confirmation_reasons, budgetRules)}` : ''}. After your first yes,
            Genie will ask once more before placing it.
          </span>
        </div>
      ) : null}

      {open && expired ? (
        <div className="notice notice-info">
          <ClockIcon size={16} />
          <span>This preview has expired, so it can no longer be confirmed. Ask for a fresh one.</span>
        </div>
      ) : open && cartChanged ? (
        <div className="notice notice-info">
          <AlertIcon size={16} />
          <span>Your cart changed after this preview, so it no longer matches. Ask for a fresh one before ordering.</span>
        </div>
      ) : null}

      <footer className="card-actions">
        {open && (expired || cartChanged) ? (
          <button type="button" className="button button-primary" disabled={busy} onClick={() => onSend('Checkout')}>
            Refresh preview
          </button>
        ) : (
          <>
            <button type="button" className="button button-primary" disabled={!canAnswer} onClick={() => onSend('Yes, place the order')}>
              Place order · <span className="num">{inr(preview.total)}</span>
            </button>
            <button type="button" className="button button-ghost" disabled={!canAnswer} onClick={() => onSend('No, not now')}>
              Not now
            </button>
          </>
        )}
      </footer>
    </section>
  );
}
