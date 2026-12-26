import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, errorMessage, setUnauthorizedHandler } from './api';
import { AuthScreen } from './components/AuthScreen';
import { CartPanel } from './components/CartPanel';
import { Chat } from './components/Chat';
import { Header } from './components/Header';
import { AlertIcon, GenieMark, Spinner } from './components/Icons';
import { Modal } from './components/Modal';
import { OrderTracker } from './components/OrderTracker';
import type { ConfirmationRules } from './components/PreviewCard';
import { ProfileDrawer } from './components/ProfileDrawer';
import { useToast } from './components/Toasts';
import type { VoiceSettings } from './components/VoiceButton';
import { isActiveOrder, itemsFingerprint, orderStatusLine } from './format';
import { useChat } from './hooks/useChat';
import { useEventStream } from './hooks/useEventStream';
import { useMediaQuery } from './hooks/useMediaQuery';
import { isVoiceLanguage, useSpeaker, type VoiceLanguage } from './hooks/useSpeech';
import { isBoolean, useStoredState } from './hooks/useStoredState';
import type { CartView, GroupActivity, Meta, OrderStatus, OrderView, PublicUser, SystemItem } from './types';

// ---------------------------------------------------------------- order state
const STATUS_RANK: Record<OrderStatus, number> = { PLACED: 0, ACCEPTED: 1, PREPARING: 2, OUT_FOR_DELIVERY: 3, DELIVERED: 4, CANCELLED: 5 };

function upsertOrder(list: OrderView[], order: OrderView): OrderView[] {
  const next = list.some((o) => o.order_id === order.order_id) ? list.map((o) => (o.order_id === order.order_id ? order : o)) : [...list, order];
  return next.sort((a, b) => Date.parse(b.placed_at) - Date.parse(a.placed_at));
}

/** Where an order update came from; decides whether it is announced in the chat. */
type OrderSource = 'load' | 'chat' | 'push' | 'cancel';

const lineTone = (status: OrderStatus): SystemItem['tone'] => (status === 'DELIVERED' ? 'success' : status === 'CANCELLED' ? 'warning' : 'info');

// ------------------------------------------------------------------ workspace
interface WorkspaceProps {
  user: PublicUser;
  meta: Meta | null;
  onUserChange: (user: PublicUser) => void;
  onSignedOut: (notice?: string) => void;
}

/** Everything a signed-in user sees: the chat, the live cart, the order tracker and the profile drawer. */
function Workspace({ user, meta, onUserChange, onSignedOut }: WorkspaceProps) {
  const toast = useToast();
  const railVisible = useMediaQuery('(min-width: 1024px)');

  const [cart, setCart] = useState<CartView | null>(null);
  const [orders, setOrders] = useState<OrderView[]>([]);
  const [ordersLoading, setOrdersLoading] = useState(true);
  const [watched, setWatched] = useState<ReadonlySet<string>>(() => new Set());
  const [sheetOpen, setSheetOpen] = useState(false);
  const [profileOpen, setProfileOpen] = useState(false);
  const [groupAdd, setGroupAdd] = useState<GroupActivity | null>(null);

  // ---- voice preferences (bonus) ------------------------------------------------
  const [lang, setLang] = useStoredState<VoiceLanguage>('genie.voice.lang', 'en-IN', isVoiceLanguage);
  const [autoSend, setAutoSend] = useStoredState<boolean>('genie.voice.autoSend', false, isBoolean);
  const [readAloud, setReadAloud] = useStoredState<boolean>('genie.voice.readAloud', false, isBoolean);
  const voice = useMemo<VoiceSettings>(() => ({ lang, autoSend, readAloud }), [lang, autoSend, readAloud]);
  const speaker = useSpeaker();
  const { speak, cancel: stopSpeaking } = speaker;
  const onVoiceChange = useCallback(
    (next: VoiceSettings) => {
      setLang(next.lang);
      setAutoSend(next.autoSend);
      setReadAloud(next.readAloud);
      if (!next.readAloud) stopSpeaking();
    },
    [setLang, setAutoSend, setReadAloud, stopSpeaking],
  );

  // ---- orders: one entry point for every source of truth --------------------------
  /** Last status seen per order: a pushed update is announced in the chat only when it changes this. */
  const knownStatus = useRef(new Map<string, OrderStatus>());
  const ordersLoaded = useRef(false);
  const chatBusy = useRef(false);

  const chat = useChat({
    onCart: setCart,
    onOrder: (order) => applyOrder(order, 'chat'),
    onReply: (text) => {
      if (readAloud) speak(text, lang);
    },
  });
  const { addSystemLine, send: sendMessage, reset: resetChat } = chat;
  useEffect(() => {
    chatBusy.current = chat.busy;
  }, [chat.busy]);

  const applyOrder = useCallback(
    (order: OrderView, source: OrderSource, refundAmount?: number) => {
      const id = order.order_id;
      const previous = knownStatus.current.get(id);
      if (previous !== undefined && STATUS_RANK[order.status] < STATUS_RANK[previous]) return; // an out-of-date copy
      knownStatus.current.set(id, order.status);
      setOrders((list) => upsertOrder(list, order));
      if (isActiveOrder(order)) setWatched((set) => (set.has(id) ? set : new Set(set).add(id)));

      const changed = previous !== undefined && previous !== order.status;
      // An order this page has never seen, pushed while no chat turn is running, was placed somewhere else (e.g. an MCP client).
      const placedElsewhere = previous === undefined && source === 'push' && order.status === 'PLACED' && ordersLoaded.current && !chatBusy.current;
      if (changed || placedElsewhere) {
        addSystemLine(`${id}:${order.status}`, orderStatusLine(order, refundAmount), lineTone(order.status));
      }
    },
    [addSystemLine],
  );

  const stream = useEventStream({
    onCart: setCart,
    onOrder: (order) => applyOrder(order, 'push'),
    onGroup: (added) => {
      setGroupAdd(added);
      toast.info(`${added.guest} added ${added.quantity} × ${added.dish} to your cart`);
    },
    onSessionLost: () => onSignedOut('Your session has ended. Please sign in again.'),
  });

  // ---- first load ---------------------------------------------------------------
  useEffect(() => {
    const controller = new AbortController();
    api
      .cart(controller.signal)
      .then((fetched) => setCart((current) => current ?? fetched))
      .catch((err: unknown) => {
        if (!controller.signal.aborted) toast.error(errorMessage(err));
      });
    api
      .orders(5, controller.signal)
      .then((list) => {
        for (const order of [...list].reverse()) applyOrder(order, 'load');
        ordersLoaded.current = true;
        setOrdersLoading(false);
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        ordersLoaded.current = true;
        setOrdersLoading(false);
        toast.error(errorMessage(err));
      });
    return () => controller.abort();
  }, [applyOrder, toast]);

  useEffect(() => {
    if (railVisible) setSheetOpen(false);
  }, [railVisible]);

  // ---- derived --------------------------------------------------------------------
  const ordersById = useMemo(() => new Map(orders.map((o) => [o.order_id, o])), [orders]);
  const tracked = useMemo(() => orders.filter((o) => isActiveOrder(o) || watched.has(o.order_id)).slice(0, 2), [orders, watched]);
  const recent = useMemo(() => orders.filter((o) => !tracked.includes(o)).slice(0, 3), [orders, tracked]);
  const activeOrders = useMemo(() => orders.filter(isActiveOrder).length, [orders]);
  const cartKey = useMemo(() => (cart ? itemsFingerprint(cart.restaurant?.restaurant_id, cart.items) : null), [cart]);
  const threshold = meta?.rules.second_confirmation_above ?? null;
  const rules = useMemo<ConfirmationRules>(() => ({ highValueThreshold: threshold, budget: user.budget }), [threshold, user.budget]);

  // ---- actions --------------------------------------------------------------------
  const send = useCallback(
    (text: string): boolean => {
      stopSpeaking();
      return sendMessage(text);
    },
    [sendMessage, stopSpeaking],
  );

  const checkout = useCallback(() => {
    if (send('Checkout')) setSheetOpen(false);
  }, [send]);

  const openSheet = useCallback(() => setSheetOpen(true), []);
  const openProfile = useCallback(() => setProfileOpen(true), []);

  const onProfileSaved = useCallback(
    (nextUser: PublicUser, nextCart: CartView) => {
      onUserChange(nextUser);
      setCart(nextCart);
    },
    [onUserChange],
  );

  const signOut = useCallback(async () => {
    stopSpeaking();
    await api.logout();
    onSignedOut();
  }, [onSignedOut, stopSpeaking]);

  const rail = (
    <>
      <CartPanel cart={cart} chatBusy={chat.busy} onCartChange={setCart} onCheckout={checkout} groupAdd={groupAdd} />
      <OrderTracker tracked={tracked} recent={recent} loading={ordersLoading} stream={stream} onCancelled={(result) => applyOrder(result.order, 'cancel', result.refund.amount)} />
    </>
  );

  return (
    <div className="app">
      <a className="skip-link" href="#composer-input">
        Skip to the message box
      </a>
      <Header user={user} meta={meta} onOpenProfile={openProfile} />
      <main className="main">
        <Chat
          chat={chat}
          user={user}
          cartKey={cartKey}
          orders={ordersById}
          rules={rules}
          onSend={send}
          voice={voice}
          onVoiceChange={onVoiceChange}
          canSpeak={speaker.supported}
          onListenStart={stopSpeaking}
          railHidden={!railVisible}
          cartCount={cart?.item_count ?? 0}
          activeOrders={activeOrders}
          onOpenSheet={openSheet}
        />
        {railVisible ? (
          <aside className="rail" aria-label="Cart and orders">
            {rail}
          </aside>
        ) : null}
      </main>

      {railVisible ? null : (
        <Modal open={sheetOpen} onClose={() => setSheetOpen(false)} title="Cart and orders" variant="sheet">
          <div className="sheet-content">{rail}</div>
        </Modal>
      )}

      <ProfileDrawer
        open={profileOpen}
        onClose={() => setProfileOpen(false)}
        user={user}
        meta={meta}
        chatBusy={chat.busy}
        onProfileSaved={onProfileSaved}
        onNewConversation={resetChat}
        onSignOut={signOut}
      />
    </div>
  );
}

// ------------------------------------------------------------------------ app
type Session =
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'out'; notice: string | null }
  | { status: 'in'; user: PublicUser };

export function App() {
  const [meta, setMeta] = useState<Meta | null>(null);
  const [session, setSession] = useState<Session>({ status: 'loading' });
  const [attempt, setAttempt] = useState(0);

  // Who am I, and what does this server offer? Both are needed before anything can be drawn.
  useEffect(() => {
    const controller = new AbortController();
    setSession({ status: 'loading' });
    Promise.all([api.meta(controller.signal), api.me(controller.signal)])
      .then(([loadedMeta, user]) => {
        setMeta(loadedMeta);
        setSession(user ? { status: 'in', user } : { status: 'out', notice: null });
      })
      .catch((err: unknown) => {
        if (!controller.signal.aborted) setSession({ status: 'error', message: errorMessage(err) });
      });
    return () => controller.abort();
  }, [attempt]);

  const signedOut = useCallback((notice?: string) => setSession({ status: 'out', notice: notice ?? null }), []);

  // Any API call that comes back 401 while signed in means the session is gone: return to the sign-in screen.
  useEffect(() => {
    setUnauthorizedHandler(() =>
      setSession((current) => (current.status === 'in' ? { status: 'out', notice: 'Your session has ended. Please sign in again.' } : current)),
    );
    return () => setUnauthorizedHandler(null);
  }, []);

  const onAuthenticated = useCallback((user: PublicUser) => setSession({ status: 'in', user }), []);
  const onUserChange = useCallback((user: PublicUser) => setSession({ status: 'in', user }), []);

  if (session.status === 'loading') {
    return (
      <div className="splash" role="status">
        <GenieMark size={44} />
        <Spinner size={18} />
        <span className="visually-hidden">Loading Genie</span>
      </div>
    );
  }

  if (session.status === 'error') {
    return (
      <div className="splash" role="alert">
        <GenieMark size={44} />
        <p className="splash-text">
          <AlertIcon size={16} /> {session.message}
        </p>
        <button type="button" className="button button-primary" onClick={() => setAttempt((n) => n + 1)}>
          Try again
        </button>
      </div>
    );
  }

  if (session.status === 'out') {
    return <AuthScreen meta={meta} notice={session.notice} onAuthenticated={onAuthenticated} />;
  }

  return <Workspace key={session.user.id} user={session.user} meta={meta} onUserChange={onUserChange} onSignedOut={signedOut} />;
}
