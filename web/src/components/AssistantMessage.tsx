import { memo } from 'react';
import { timeOfDay } from '../format';
import type { AssistantItem, OrderView } from '../types';
import { ClarifyCard } from './ClarifyCard';
import { GuardrailNotices } from './GuardrailNotices';
import { AlertIcon, GenieMark } from './Icons';
import { OrderCard } from './OrderCard';
import { PreviewCard, type CardStatus, type ConfirmationRules } from './PreviewCard';
import { RichText } from './RichText';
import { SecondConfirmCard } from './SecondConfirmCard';
import { ToolSteps } from './ToolSteps';

interface Props {
  item: AssistantItem;
  /** This is the newest assistant message: its buttons and quick replies are the ones that count. */
  latest: boolean;
  /** A turn is streaming somewhere in the conversation. */
  busy: boolean;
  /** Whether the preview / second confirmation in this message can still be answered. */
  cardStatus: CardStatus;
  /** Expiry of the confirmation a second-confirmation card belongs to. */
  confirmExpiresAt?: string;
  /** Only meaningful for the latest message: the cart no longer matches its preview. */
  cartChanged: boolean;
  /** The live version of this message's order, when the app knows a newer one. */
  liveOrder?: OrderView;
  rules: ConfirmationRules;
  onSend: (text: string) => void;
  onOpenTracker: () => void;
}

/**
 * One assistant turn: the reply text, the tool calls behind it and whatever
 * the turn produced (a preview, a question, an order, blocked actions).
 * Persisted history and the message being streamed render through this same
 * component.
 */
export const AssistantMessage = memo(function AssistantMessage({
  item, latest, busy, cardStatus, confirmExpiresAt, cartChanged, liveOrder, rules, onSend, onOpenTracker,
}: Props) {
  const streaming = item.streaming === true;
  const text = item.text;
  const hasText = text.trim().length > 0;
  const waiting = streaming && !hasText && item.tools.length === 0 && !item.clarify;
  const answerable = latest && !busy && !streaming;
  // Preview, question and second-confirmation cards carry their own buttons, so the same replies are not repeated as chips.
  const hasCard = Boolean(item.preview || item.second_confirmation || item.clarify);
  const quickReplies = answerable && !hasCard && !item.failed ? (item.suggestions ?? []) : [];
  const order = item.order ? (liveOrder ?? item.order) : undefined;

  return (
    <article className={`message message-assistant${item.failed ? ' message-failed' : ''}`} aria-label="Genie">
      <div className="message-avatar" aria-hidden="true">
        <GenieMark size={28} />
      </div>
      <div className="message-body">
        <div className="message-meta">
          <span className="message-author">Genie</span>
          {streaming ? <span className="message-working">working…</span> : <time dateTime={item.at}>{timeOfDay(item.at)}</time>}
        </div>

        <ToolSteps steps={item.tools} running={streaming} />

        <div className="message-text" aria-live={streaming ? 'polite' : undefined} aria-busy={streaming || undefined}>
          {waiting ? (
            <p className="rich-p thinking" role="status">
              <span className="thinking-dots" aria-hidden="true">
                <span />
                <span />
                <span />
              </span>
              <span className="visually-hidden">Genie is thinking</span>
            </p>
          ) : item.failed ? (
            <div className="message-error">
              <AlertIcon size={16} />
              <div>
                <RichText text={text} />
              </div>
            </div>
          ) : (
            <RichText text={text} caret={streaming && hasText} />
          )}
        </div>

        {item.guardrails?.length ? <GuardrailNotices guardrails={item.guardrails} /> : null}

        {item.clarify ? (
          <ClarifyCard clarify={item.clarify} enabled={answerable} hideQuestion={text.trim() === item.clarify.question.trim()} onSend={onSend} />
        ) : null}

        {item.preview ? (
          <PreviewCard preview={item.preview} status={cardStatus} busy={busy} cartChanged={latest && cartChanged} rules={rules} onSend={onSend} />
        ) : null}

        {item.second_confirmation ? (
          <SecondConfirmCard confirmation={item.second_confirmation} status={cardStatus} busy={busy} expiresAt={confirmExpiresAt} rules={rules} onSend={onSend} />
        ) : null}

        {order ? <OrderCard order={order} onOpenTracker={onOpenTracker} /> : null}

        {quickReplies.length > 0 ? (
          <div className="chip-row quick-replies" role="group" aria-label="Suggested replies">
            {quickReplies.map((reply) => (
              <button key={reply} type="button" className="chip chip-action" onClick={() => onSend(reply)}>
                {reply}
              </button>
            ))}
          </div>
        ) : null}

        {!streaming && item.notice ? <p className="message-usage message-notice">{item.notice}</p> : null}

        {!streaming && item.usage && item.usage.llm_calls > 0 && item.usage.input_tokens + item.usage.output_tokens > 0 ? (
          <p className="message-usage num">
            {item.model ? `${item.model} · ` : ''}
            {item.usage.input_tokens + item.usage.output_tokens} tokens · {(item.usage.latency_ms / 1000).toFixed(1)} s
            {(item.usage.rate_limit_wait_ms ?? 0) >= 1000 ? ` (${Math.round((item.usage.rate_limit_wait_ms ?? 0) / 1000)} s of it waiting for the model's rate limit)` : ''}
          </p>
        ) : null}
      </div>
    </article>
  );
});
