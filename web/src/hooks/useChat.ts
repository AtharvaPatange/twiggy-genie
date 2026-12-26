import { useCallback, useEffect, useRef, useState } from 'react';
import { api, errorMessage, streamChat } from '../api';
import type { AssistantItem, CartView, ChatItem, GenieEvent, OrderView, SystemItem, ToolStep } from '../types';

interface Callbacks {
  /** Genie changed the cart during a turn. */
  onCart: (cart: CartView) => void;
  /** Genie placed an order during a turn. */
  onOrder: (order: OrderView) => void;
  /** A turn finished normally; `text` is the full reply (used by "read replies aloud"). */
  onReply?: (text: string) => void;
}

export interface Chat {
  items: ChatItem[];
  /** Time-of-day starter prompts for an empty conversation. */
  starters: string[];
  /** One line about the weather in the user's city, shown above the starters; null when unknown. */
  headline: string | null;
  /** History is being fetched. */
  loading: boolean;
  loadError: string | null;
  /** A turn is streaming: the composer and every reply button are disabled. */
  busy: boolean;
  /** Sends a message. Returns false if it was ignored (empty, or a turn is already running). */
  send: (text: string) => boolean;
  /** Starts a new conversation on the server and clears the transcript. */
  reset: () => Promise<void>;
  reload: () => void;
  /** Adds an app-generated line (e.g. a pushed order status). `key` makes it idempotent. */
  addSystemLine: (key: string, text: string, tone?: SystemItem['tone']) => void;
}

let sequence = 0;
const nextId = (prefix: string) => `${prefix}-${Date.now().toString(36)}-${(sequence += 1)}`;

/** Marks steps that never got a result as stopped, so nothing spins forever after a failed turn. */
function settleTools(tools: ToolStep[]): ToolStep[] {
  return tools.some((t) => t.running) ? tools.map((t) => (t.running ? { ...t, running: false, ok: false, summary: 'Interrupted before it finished' } : t)) : tools;
}

/**
 * Folds one stream event into the live assistant message. The result has the
 * same shape as a persisted transcript item, so history and live rendering
 * share every component.
 */
function reduce(item: AssistantItem, event: GenieEvent): AssistantItem {
  switch (event.type) {
    case 'turn.start':
      return { ...item, provider: event.provider, model: event.model };
    case 'text.delta':
      return { ...item, text: item.text + event.text };
    case 'tool.start':
      return {
        ...item,
        tools: [...item.tools, { id: event.id, name: event.name, label: event.label, args: event.args, ok: true, ms: 0, summary: '', running: true }],
      };
    case 'tool.result': {
      const done: ToolStep = {
        id: event.id, name: event.name, label: event.name, args: {}, ok: event.ok, ms: event.ms, summary: event.summary,
        ...(event.code ? { code: event.code } : {}), result: event.result, running: false,
      };
      const known = item.tools.some((t) => t.id === event.id);
      return {
        ...item,
        tools: known ? item.tools.map((t) => (t.id === event.id ? { ...done, label: t.label, args: t.args } : t)) : [...item.tools, done],
      };
    }
    case 'preview':
      return { ...item, preview: event.preview };
    case 'second_confirmation':
      return { ...item, second_confirmation: { total: event.total, reasons: event.reasons, message: event.message } };
    case 'clarify':
      return { ...item, clarify: { question: event.question, options: event.options } };
    case 'order':
      return { ...item, order: event.order };
    case 'guardrail':
      return item.guardrails?.some((g) => g.code === event.code && g.message === event.message)
        ? item
        : { ...item, guardrails: [...(item.guardrails ?? []), { code: event.code, message: event.message }] };
    case 'done': {
      const streamed = item.text.trim();
      return {
        ...item,
        // The server stores the streamed text; when nothing was streamed the question card (if any) carries the reply.
        text: streamed || (item.clarify ? '' : event.text),
        suggestions: event.suggestions,
        usage: event.usage,
        // The model that actually answered: a fallback may have taken over from the one named at the start.
        ...(event.provider ? { provider: event.provider } : {}),
        ...(event.model ? { model: event.model } : {}),
        ...(event.notice ? { notice: event.notice } : {}),
        tools: settleTools(item.tools),
        streaming: false,
      };
    }
    case 'error':
      return fail(item, event.message);
    case 'cart':
      return item;
    default:
      return item;
  }
}

function fail(item: AssistantItem, message: string): AssistantItem {
  const streamed = item.text.trim();
  return { ...item, text: streamed ? `${streamed}\n\n(${message})` : message, tools: settleTools(item.tools), streaming: false, failed: true };
}

export function useChat(callbacks: Callbacks): Chat {
  const [items, setItems] = useState<ChatItem[]>([]);
  const [starters, setStarters] = useState<string[]>([]);
  const [headline, setHeadline] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [reloadToken, setReloadToken] = useState(0);

  const busyRef = useRef(false);
  const abortRef = useRef<AbortController | null>(null);
  const systemKeys = useRef(new Set<string>());
  const latest = useRef(callbacks);
  useEffect(() => {
    latest.current = callbacks;
  });

  // ---- history -------------------------------------------------------------
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    api
      .chatHistory(controller.signal)
      .then((history) => {
        // Lines the app added while history was loading (pushed order updates) stay at the end.
        setItems((prev) => [...history.items, ...prev.filter((i) => i.kind === 'system')]);
        setStarters(history.suggestions);
        setHeadline(history.headline ?? null);
        setLoadError(null);
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        setLoadError(errorMessage(err));
        setLoading(false);
      });
    return () => controller.abort();
  }, [reloadToken]);

  useEffect(() => () => abortRef.current?.abort(), []);

  const reload = useCallback(() => setReloadToken((n) => n + 1), []);

  // ---- sending ---------------------------------------------------------------
  const send = useCallback((raw: string): boolean => {
    const text = raw.trim();
    if (!text || busyRef.current) return false;
    busyRef.current = true;
    setBusy(true);

    const at = new Date().toISOString();
    const liveId = nextId('live');
    const live: AssistantItem = { kind: 'assistant', id: liveId, text: '', at, tools: [], streaming: true };
    setItems((prev) => [...prev, { kind: 'user', id: nextId('user'), text, at }, live]);

    const patch = (fn: (item: AssistantItem) => AssistantItem) =>
      setItems((prev) => prev.map((i) => (i.kind === 'assistant' && i.id === liveId ? fn(i) : i)));

    // Text arrives word by word: collect deltas and paint them once per frame.
    let pendingText = '';
    let frame = 0;
    const flush = () => {
      if (frame) window.cancelAnimationFrame(frame);
      frame = 0;
      if (!pendingText) return;
      const text = pendingText;
      pendingText = '';
      patch((item) => reduce(item, { type: 'text.delta', text }));
    };

    const onEvent = (event: GenieEvent) => {
      if (event.type === 'text.delta') {
        pendingText += event.text;
        if (!frame) frame = window.requestAnimationFrame(flush);
        return;
      }
      flush();
      if (event.type === 'cart') {
        latest.current.onCart(event.cart);
        return;
      }
      if (event.type === 'order') latest.current.onOrder(event.order);
      patch((item) => reduce(item, event));
      if (event.type === 'done') latest.current.onReply?.(event.text);
    };

    const controller = new AbortController();
    abortRef.current = controller;
    void (async () => {
      try {
        const { finished } = await streamChat(text, onEvent, controller.signal);
        flush();
        if (!finished) patch((item) => fail(item, 'The connection dropped before Genie finished. Check your cart, then try again.'));
      } catch (err) {
        if (controller.signal.aborted) return;
        flush();
        patch((item) => fail(item, errorMessage(err)));
      } finally {
        if (abortRef.current === controller) {
          abortRef.current = null;
          busyRef.current = false;
          setBusy(false);
        }
      }
    })();
    return true;
  }, []);

  const reset = useCallback(async () => {
    if (busyRef.current) return;
    await api.chatReset();
    setItems([]);
    reload();
  }, [reload]);

  const addSystemLine = useCallback((key: string, text: string, tone: SystemItem['tone'] = 'info') => {
    if (systemKeys.current.has(key)) return;
    systemKeys.current.add(key);
    setItems((prev) => [...prev, { kind: 'system', id: `system-${key}`, text, at: new Date().toISOString(), tone }]);
  }, []);

  return { items, starters, headline, loading, loadError, busy, send, reset, reload, addSystemLine };
}
