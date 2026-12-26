/**
 * Typed client for the Twiggy REST API. Every call is same-origin and carries
 * the httpOnly session cookie; nothing here ever sees or stores a credential.
 */
import type {
  ApiErrorBody, CancelResult, CartView, ChatHistory, DemoInput, GenieEvent, GroupView, IssuedToken, Meta, OrderView, ProfilePatch, PublicUser, ShareLink, ShareState, SignupInput,
  TokenInfo,
} from './types';

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly hint?: string;
  readonly details?: Record<string, unknown>;

  constructor(status: number, code: string, message: string, extra: { hint?: string; details?: Record<string, unknown> } = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.hint = extra.hint;
    this.details = extra.details;
  }

  /** One readable line per validation problem, when the server sent them. */
  get problems(): string[] {
    const list = this.details?.problems;
    return Array.isArray(list) ? list.filter((p): p is string => typeof p === 'string') : [];
  }
}

/** Turns anything thrown into a sentence fit to show a person. */
export function errorMessage(err: unknown): string {
  if (err instanceof ApiError) return err.message;
  if (err instanceof Error && err.message) return err.message;
  return 'Something went wrong. Please try again.';
}

// ------------------------------------------------------- session expiry hook
let onUnauthorized: (() => void) | null = null;

/** Registers what happens when the server says the session is gone (the app drops back to the sign-in screen). */
export function setUnauthorizedHandler(handler: (() => void) | null): void {
  onUnauthorized = handler;
}

// ------------------------------------------------------------- server clock
// Countdown timers compare a server timestamp with "now". If this device's
// clock is off, the HTTP Date header lets us correct for it (1 s resolution).
let clockOffsetMs = 0;

function syncClock(res: Response): void {
  const header = res.headers.get('date');
  if (!header) return;
  const server = Date.parse(header);
  if (Number.isNaN(server)) return;
  const offset = server + 500 - Date.now();
  clockOffsetMs = Math.abs(offset) > 2500 ? offset : 0;
}

/** The current time by the server's clock, in ms since the epoch. */
export function serverNow(): number {
  return Date.now() + clockOffsetMs;
}

// ------------------------------------------------------------------ plumbing
interface RequestOptions {
  body?: unknown;
  signal?: AbortSignal;
  /** Auth endpoints answer 401 for a wrong password: that must not be treated as an expired session. */
  expect401?: boolean;
}

async function toApiError(res: Response): Promise<ApiError> {
  let body: Partial<ApiErrorBody> | null = null;
  try {
    body = (await res.json()) as Partial<ApiErrorBody>;
  } catch {
    body = null;
  }
  const e = body?.error;
  if (e && typeof e.message === 'string') {
    return new ApiError(res.status, typeof e.code === 'string' ? e.code : 'ERROR', e.message, { hint: e.hint, details: e.details });
  }
  const fallback =
    res.status === 401 ? 'Your session has ended. Please sign in again.'
    : res.status === 429 ? 'Too many requests. Give it a moment and try again.'
    : res.status >= 500 ? 'The server had a problem. Please try again.'
    : `The request failed (${res.status}).`;
  return new ApiError(res.status, res.status === 401 ? 'UNAUTHENTICATED' : 'ERROR', fallback);
}

async function send(method: string, path: string, opts: RequestOptions = {}): Promise<Response> {
  let res: Response;
  try {
    res = await fetch(`/api${path}`, {
      method,
      credentials: 'same-origin',
      headers: opts.body !== undefined ? { 'Content-Type': 'application/json', Accept: 'application/json' } : { Accept: 'application/json' },
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      signal: opts.signal,
    });
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') throw err;
    throw new ApiError(0, 'NETWORK', 'Cannot reach Twiggy right now. Check your connection and try again.');
  }
  syncClock(res);
  return res;
}

async function request<T>(method: string, path: string, opts: RequestOptions = {}): Promise<T> {
  const res = await send(method, path, opts);
  if (!res.ok) {
    const error = await toApiError(res);
    if (res.status === 401 && !opts.expect401) onUnauthorized?.();
    throw error;
  }
  return (await res.json()) as T;
}

const enc = encodeURIComponent;

// ----------------------------------------------------------------- endpoints
export const api = {
  meta: (signal?: AbortSignal) => request<Meta>('GET', '/meta', { signal }),

  /** Resolves to null when nobody is signed in. */
  async me(signal?: AbortSignal): Promise<PublicUser | null> {
    try {
      return (await request<{ user: PublicUser }>('GET', '/me', { signal, expect401: true })).user;
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return null;
      throw err;
    }
  },

  signup: async (input: SignupInput) => (await request<{ user: PublicUser }>('POST', '/auth/signup', { body: input, expect401: true })).user,
  login: async (email: string, password: string) => (await request<{ user: PublicUser }>('POST', '/auth/login', { body: { email, password }, expect401: true })).user,
  demo: async (input: DemoInput) => (await request<{ user: PublicUser }>('POST', '/auth/demo', { body: input, expect401: true })).user,
  logout: () => request<{ ok: boolean }>('POST', '/auth/logout', { body: {}, expect401: true }),

  updateProfile: (patch: ProfilePatch) => request<{ user: PublicUser; cart: CartView }>('PATCH', '/me', { body: patch }),

  listTokens: async (signal?: AbortSignal) => (await request<{ tokens: TokenInfo[] }>('GET', '/tokens', { signal })).tokens,
  createToken: (label: string) => request<IssuedToken>('POST', '/tokens', { body: { label } }),
  revokeToken: (id: string) => request<{ ok: boolean }>('DELETE', `/tokens/${enc(id)}`),

  cart: (signal?: AbortSignal) => request<CartView>('GET', '/cart', { signal }),
  setCartQuantity: (dishId: string, quantity: number) => request<CartView>('PATCH', `/cart/items/${enc(dishId)}`, { body: { quantity } }),
  removeCartItem: (dishId: string) => request<CartView>('DELETE', `/cart/items/${enc(dishId)}`),
  clearCart: () => request<CartView>('DELETE', '/cart'),

  // Group orders. The host manages the link; the /group calls are public (the code in the link is the credential).
  share: (signal?: AbortSignal) => request<ShareState>('GET', '/cart/share', { signal }),
  startShare: async () => (await request<{ share: ShareLink }>('POST', '/cart/share', { body: {} })).share,
  stopShare: () => request<{ share: null }>('DELETE', '/cart/share'),
  group: (code: string, signal?: AbortSignal) => request<GroupView>('GET', `/group/${enc(code)}`, { signal, expect401: true }),
  groupAdd: (code: string, input: { name: string; dish_id: string; quantity: number }) =>
    request<GroupView>('POST', `/group/${enc(code)}/items`, { body: input, expect401: true }),

  orders: async (limit = 5, signal?: AbortSignal) => (await request<{ orders: OrderView[] }>('GET', `/orders?limit=${limit}`, { signal })).orders,
  cancelOrder: (orderId: string, reason?: string) =>
    request<CancelResult>('POST', `/orders/${enc(orderId)}/cancel`, { body: reason ? { reason } : {} }),

  chatHistory: (signal?: AbortSignal) => request<ChatHistory>('GET', '/chat/history', { signal }),
  chatReset: () => request<{ ok: boolean }>('POST', '/chat/reset', { body: {} }),
};

// ---------------------------------------------------------------- chat stream
function isGenieEvent(value: unknown): value is GenieEvent {
  return typeof value === 'object' && value !== null && typeof (value as { type?: unknown }).type === 'string';
}

/** Parses one SSE frame ("event: x\ndata: {...}"). Comment lines (heartbeats) start with ":". */
function parseFrame(frame: string): GenieEvent | null {
  const data: string[] = [];
  for (const line of frame.split(/\r?\n/)) {
    if (!line || line.startsWith(':')) continue;
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'data') data.push(value);
  }
  if (data.length === 0) return null;
  try {
    const parsed: unknown = JSON.parse(data.join('\n'));
    return isGenieEvent(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Sends one chat message and reads Genie's reply as it streams.
 *
 * The endpoint is a POST, so EventSource cannot be used: the body is read with
 * a stream reader and split into SSE frames here. Resolves once the stream
 * closes; `finished` says whether a terminal `done` or `error` event was seen.
 * Rejects with ApiError when the server answers with JSON instead of a stream
 * (not signed in, rate limited, invalid message).
 */
export async function streamChat(message: string, onEvent: (event: GenieEvent) => void, signal?: AbortSignal): Promise<{ finished: boolean }> {
  let res: Response;
  try {
    res = await fetch('/api/chat', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      body: JSON.stringify({ message }),
      signal,
    });
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') throw err;
    throw new ApiError(0, 'NETWORK', 'Cannot reach Genie right now. Check your connection and try again.');
  }
  syncClock(res);

  const contentType = res.headers.get('content-type') ?? '';
  if (!res.ok || !contentType.includes('text/event-stream') || !res.body) {
    const error = await toApiError(res);
    if (res.status === 401) onUnauthorized?.();
    throw error;
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let finished = false;

  const drain = (flush: boolean) => {
    for (;;) {
      const match = /\r?\n\r?\n/.exec(buffer);
      if (!match) break;
      const frame = buffer.slice(0, match.index);
      buffer = buffer.slice(match.index + match[0].length);
      const event = parseFrame(frame);
      if (!event) continue;
      if (event.type === 'done' || event.type === 'error') finished = true;
      onEvent(event);
    }
    if (flush && buffer.trim()) {
      const event = parseFrame(buffer);
      buffer = '';
      if (event) {
        if (event.type === 'done' || event.type === 'error') finished = true;
        onEvent(event);
      }
    }
  };

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      drain(false);
    }
    buffer += decoder.decode();
    drain(true);
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') throw err;
    // A dropped connection mid-stream: report it as an unfinished turn rather than throwing away what arrived.
    return { finished };
  } finally {
    reader.releaseLock();
  }
  return { finished };
}
