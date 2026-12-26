import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { allergenLabel, dietLabel, inr, itemsFingerprint, timeOfDay } from '../format';
import type { ChatItem, OrderView, PublicUser, SystemItem, UserTranscriptItem } from '../types';
import { AssistantMessage } from './AssistantMessage';
import { AlertIcon, ArrowDownIcon, CheckIcon, GenieMark, ScooterIcon, ShieldIcon, Spinner } from './Icons';
import type { CardStatus, ConfirmationRules } from './PreviewCard';

const UserMessage = memo(function UserMessage({ item }: { item: UserTranscriptItem }) {
  return (
    <article className="message message-user" aria-label="You">
      <div className="bubble">{item.text}</div>
      <time className="message-time" dateTime={item.at}>
        {timeOfDay(item.at)}
      </time>
    </article>
  );
});

const SystemLine = memo(function SystemLine({ item }: { item: SystemItem }) {
  return (
    <div className={`system-line system-line-${item.tone}`} role="status">
      <span className="system-line-icon">
        {item.tone === 'success' ? <CheckIcon size={13} /> : item.tone === 'warning' ? <AlertIcon size={13} /> : <ScooterIcon size={13} />}
      </span>
      <span className="system-line-text">{item.text}</span>
      <time dateTime={item.at}>{timeOfDay(item.at)}</time>
    </div>
  );
});

interface EmptyProps {
  user: PublicUser;
  starters: string[];
  headline: string | null;
  disabled: boolean;
  onSend: (text: string) => void;
}

function EmptyState({ user, starters, headline, disabled, onSend }: EmptyProps) {
  const firstName = user.name.trim().split(/\s+/)[0] ?? '';
  return (
    <div className="empty">
      <GenieMark size={48} />
      <h2 className="empty-title">{firstName ? `Hi ${firstName}, what are you in the mood for?` : 'What are you in the mood for?'}</h2>
      <p className="empty-text">
        Tell me a dish, a craving or a budget, in English or Hinglish. I will find it, build your cart and show you the bill before anything is ordered.
      </p>
      {headline ? <p className="empty-weather">{headline}</p> : null}
      {starters.length > 0 ? (
        <div className="chip-row empty-starters" role="group" aria-label="Ideas to start with">
          {starters.map((starter) => (
            <button key={starter} type="button" className="chip chip-action chip-lg" disabled={disabled} onClick={() => onSend(starter)}>
              {starter}
            </button>
          ))}
        </div>
      ) : null}
      <p className="empty-rules">
        <ShieldIcon size={15} />
        <span>
          Ordering as <strong>{dietLabel(user.diet)}</strong>
          {user.allergens.length ? (
            <>
              , avoiding <strong>{user.allergens.map(allergenLabel).join(', ')}</strong>
            </>
          ) : null}
          {user.budget !== null ? (
            <>
              , budget <strong className="num">{inr(user.budget)}</strong>
            </>
          ) : null}
          , delivering in <strong>{user.city}</strong>.
        </span>
      </p>
    </div>
  );
}

interface Derived {
  latest: boolean;
  cardStatus: CardStatus;
  confirmExpiresAt?: string;
}

/** Works out, for every assistant message, whether its cards can still be answered. */
function derive(items: ChatItem[]): Map<string, Derived> {
  const out = new Map<string, Derived>();
  let lastAssistant = -1;
  items.forEach((item, index) => {
    if (item.kind === 'assistant') lastAssistant = index;
  });

  // Backwards: a preview is "placed" when an order follows it before the next preview.
  let orderFollows = false;
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i];
    if (!item || item.kind !== 'assistant') continue;
    const latest = i === lastAssistant;
    out.set(item.id, { latest, cardStatus: latest ? 'open' : orderFollows ? 'placed' : 'closed' });
    if (item.order) orderFollows = true;
    if (item.preview) orderFollows = false;
  }

  // Forwards: a second confirmation expires when the preview it belongs to does.
  let expiry: string | undefined;
  for (const item of items) {
    if (item.kind !== 'assistant') continue;
    if (item.preview) expiry = item.preview.expires_at;
    if (item.second_confirmation && expiry) {
      const entry = out.get(item.id);
      if (entry) entry.confirmExpiresAt = expiry;
    }
    if (item.order) expiry = undefined;
  }
  return out;
}

interface Props {
  items: ChatItem[];
  starters: string[];
  headline: string | null;
  loading: boolean;
  loadError: string | null;
  busy: boolean;
  user: PublicUser;
  /** Fingerprint of the current cart, or null while it is loading. */
  cartKey: string | null;
  /** Live orders by id, so order cards in the conversation keep up with the tracker. */
  orders: ReadonlyMap<string, OrderView>;
  rules: ConfirmationRules;
  onSend: (text: string) => void;
  onOpenTracker: () => void;
  onRetry: () => void;
}

export function MessageList({ items, starters, headline, loading, loadError, busy, user, cartKey, orders, rules, onSend, onOpenTracker, onRetry }: Props) {
  const scroller = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  /** True while the view should follow new content. Scrolling up releases it; reaching the bottom re-arms it. */
  const follow = useRef(true);
  const userCount = useRef(0);
  const [detached, setDetached] = useState(false);

  const derived = useMemo(() => derive(items), [items]);

  const toBottom = useCallback((smooth: boolean) => {
    const el = scroller.current;
    if (!el) return;
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    el.scrollTo({ top: el.scrollHeight, behavior: smooth && !reduce ? 'smooth' : 'auto' });
  }, []);

  const onScroll = () => {
    const el = scroller.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    const atBottom = distance < 80;
    follow.current = atBottom;
    setDetached(!atBottom);
  };

  // New content: follow it, unless the user has scrolled up to read. Sending a message always jumps to the end.
  useLayoutEffect(() => {
    const users = items.reduce((n, i) => n + (i.kind === 'user' ? 1 : 0), 0);
    if (users > userCount.current) follow.current = true;
    userCount.current = users;
    if (follow.current) toBottom(false);
  }, [items, loading, toBottom]);

  // Height can change without a new item (a step expands, a card updates): keep following then too.
  useEffect(() => {
    const node = content.current;
    if (!node || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      if (follow.current) toBottom(false);
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [toBottom]);

  const showEmpty = !loading && !loadError && items.length === 0;

  return (
    <div className="messages-wrap">
      <div className="messages" ref={scroller} onScroll={onScroll} tabIndex={-1}>
        <div className="messages-inner" ref={content} role="log" aria-label="Conversation with Genie" aria-live="off">
          {loading && items.length === 0 ? (
            <div className="messages-status" role="status">
              <Spinner size={18} />
              <span>Loading your conversation…</span>
            </div>
          ) : null}

          {loadError && items.length === 0 ? (
            <div className="messages-status messages-status-error" role="alert">
              <AlertIcon size={18} />
              <span>{loadError}</span>
              <button type="button" className="button button-ghost button-sm" onClick={onRetry}>
                Try again
              </button>
            </div>
          ) : null}

          {showEmpty ? <EmptyState user={user} starters={starters} headline={headline} disabled={busy} onSend={onSend} /> : null}

          {items.map((item) => {
            if (item.kind === 'user') return <UserMessage key={item.id} item={item} />;
            if (item.kind === 'system') return <SystemLine key={item.id} item={item} />;
            const info = derived.get(item.id);
            const latest = info?.latest ?? false;
            const cartChanged =
              latest && item.preview !== undefined && cartKey !== null && itemsFingerprint(item.preview.restaurant.restaurant_id, item.preview.items) !== cartKey;
            return (
              <AssistantMessage
                key={item.id}
                item={item}
                latest={latest}
                busy={busy}
                cardStatus={info?.cardStatus ?? 'closed'}
                confirmExpiresAt={info?.confirmExpiresAt}
                cartChanged={cartChanged}
                liveOrder={item.order ? orders.get(item.order.order_id) : undefined}
                rules={rules}
                onSend={onSend}
                onOpenTracker={onOpenTracker}
              />
            );
          })}
        </div>
      </div>
      {detached ? (
        <button type="button" className="jump" onClick={() => toBottom(true)}>
          <ArrowDownIcon size={15} />
          <span>Latest</span>
        </button>
      ) : null}
    </div>
  );
}
