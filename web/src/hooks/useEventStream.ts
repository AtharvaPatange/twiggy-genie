import { useEffect, useRef, useState } from 'react';
import { api } from '../api';
import type { CartView, GroupActivity, OrderView, PushEvent } from '../types';

export type StreamStatus = 'connecting' | 'live' | 'reconnecting';

interface Handlers {
  onCart: (cart: CartView) => void;
  onOrder: (order: OrderView) => void;
  /** A friend added a dish through the host's share link. */
  onGroup?: (added: GroupActivity) => void;
  /** The stream was refused because the session is gone. */
  onSessionLost: () => void;
}

function parse(event: MessageEvent<string>): PushEvent | null {
  try {
    const data: unknown = JSON.parse(event.data);
    return typeof data === 'object' && data !== null && 'type' in data ? (data as PushEvent) : null;
  } catch {
    return null;
  }
}

/**
 * Subscribes to GET /api/events (server push for cart and order changes).
 *
 * EventSource reconnects by itself after a network drop. It gives up for good
 * when the server answers with an error status, so in that case we check the
 * session and, if it is still valid, reconnect with a growing delay.
 */
export function useEventStream(handlers: Handlers): StreamStatus {
  const [status, setStatus] = useState<StreamStatus>('connecting');
  const latest = useRef(handlers);
  useEffect(() => {
    latest.current = handlers;
  });

  useEffect(() => {
    let source: EventSource | null = null;
    let timer: number | undefined;
    let attempts = 0;
    let stopped = false;

    const connect = () => {
      if (stopped) return;
      const es = new EventSource('/api/events');
      source = es;
      es.onopen = () => {
        attempts = 0;
        setStatus('live');
      };
      es.addEventListener('cart.updated', (e: MessageEvent<string>) => {
        const event = parse(e);
        if (event?.type === 'cart.updated' && event.cart) latest.current.onCart(event.cart);
      });
      es.addEventListener('order.updated', (e: MessageEvent<string>) => {
        const event = parse(e);
        if (event?.type === 'order.updated' && event.order) latest.current.onOrder(event.order);
      });
      es.addEventListener('group.updated', (e: MessageEvent<string>) => {
        const event = parse(e);
        if (event?.type === 'group.updated' && event.added) latest.current.onGroup?.(event.added);
      });
      es.onerror = () => {
        if (stopped) return;
        setStatus('reconnecting');
        if (es.readyState !== EventSource.CLOSED) return; // the browser is already retrying
        es.close();
        const delay = Math.min(15_000, 1000 * 2 ** attempts);
        attempts += 1;
        timer = window.setTimeout(() => {
          void (async () => {
            try {
              if ((await api.me()) === null) {
                latest.current.onSessionLost();
                return;
              }
            } catch {
              /* offline or server restarting: keep trying */
            }
            connect();
          })();
        }, delay);
      };
    };

    connect();
    return () => {
      stopped = true;
      window.clearTimeout(timer);
      source?.close();
    };
  }, []);

  return status;
}
