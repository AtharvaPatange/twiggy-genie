import type { Chat as ChatState } from '../hooks/useChat';
import type { OrderView, PublicUser } from '../types';
import { Composer } from './Composer';
import { BagIcon } from './Icons';
import { MessageList } from './MessageList';
import type { ConfirmationRules } from './PreviewCard';
import type { VoiceSettings } from './VoiceButton';

interface Props {
  chat: ChatState;
  user: PublicUser;
  cartKey: string | null;
  orders: ReadonlyMap<string, OrderView>;
  rules: ConfirmationRules;
  onSend: (text: string) => boolean;
  voice: VoiceSettings;
  onVoiceChange: (next: VoiceSettings) => void;
  canSpeak: boolean;
  onListenStart: () => void;
  /** On narrow screens the cart and tracker live in a sheet opened by a floating button. */
  railHidden: boolean;
  cartCount: number;
  activeOrders: number;
  onOpenSheet: () => void;
}

/** The main column: the conversation and the composer. */
export function Chat({
  chat, user, cartKey, orders, rules, onSend, voice, onVoiceChange, canSpeak, onListenStart, railHidden, cartCount, activeOrders, onOpenSheet,
}: Props) {
  const fabLabel = [
    cartCount > 0 ? `${cartCount} ${cartCount === 1 ? 'item' : 'items'} in your cart` : 'Your cart is empty',
    activeOrders > 0 ? `${activeOrders} ${activeOrders === 1 ? 'order' : 'orders'} on the way` : null,
  ]
    .filter(Boolean)
    .join(', ');

  return (
    <section className="chat" aria-label="Chat with Genie">
      <div className="chat-stage">
        <MessageList
          items={chat.items}
          starters={chat.starters}
          headline={chat.headline}
          loading={chat.loading}
          loadError={chat.loadError}
          busy={chat.busy}
          user={user}
          cartKey={cartKey}
          orders={orders}
          rules={rules}
          onSend={onSend}
          onOpenTracker={onOpenSheet}
          onRetry={chat.reload}
        />
        {railHidden ? (
          <button type="button" className="fab" onClick={onOpenSheet} aria-label={`Open cart and orders: ${fabLabel}`} aria-haspopup="dialog">
            <BagIcon size={22} />
            {cartCount > 0 ? <span className="fab-badge num">{cartCount > 99 ? '99+' : cartCount}</span> : null}
            {activeOrders > 0 ? <span className="fab-dot" aria-hidden="true" /> : null}
          </button>
        ) : null}
      </div>
      <Composer
        busy={chat.busy}
        disabled={chat.loading || chat.loadError !== null}
        onSend={onSend}
        voice={voice}
        onVoiceChange={onVoiceChange}
        canSpeak={canSpeak}
        onListenStart={onListenStart}
      />
    </section>
  );
}
