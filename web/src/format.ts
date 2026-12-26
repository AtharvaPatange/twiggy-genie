import type { CartItemView, OrderStatus, OrderView } from './types';

const rupees = new Intl.NumberFormat('en-IN', { maximumFractionDigits: 0 });

/** "₹1,250". Prices in Twiggy are whole rupees. */
export function inr(amount: number): string {
  return `₹${rupees.format(Math.round(amount))}`;
}

export function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

const DIET_LABELS: Record<string, string> = {
  veg: 'Vegetarian',
  jain: 'Jain',
  eggetarian: 'Eggetarian',
  nonveg: 'Non-veg',
  vegan: 'Vegan',
};

const DIET_HINTS: Record<string, string> = {
  veg: 'No meat, fish or egg',
  jain: 'Vegetarian, no root vegetables',
  eggetarian: 'Vegetarian plus egg',
  nonveg: 'Everything on the menu',
  vegan: 'No animal products',
};

export const dietLabel = (diet: string): string => DIET_LABELS[diet] ?? titleCase(diet);
export const dietHint = (diet: string): string => DIET_HINTS[diet] ?? '';

/** Which food mark (green / amber / red) best represents a diet in the header chip. */
export function dietMark(diet: string): 'veg' | 'egg' | 'nonveg' {
  return diet === 'nonveg' ? 'nonveg' : diet === 'eggetarian' ? 'egg' : 'veg';
}

export function titleCase(raw: string): string {
  const text = raw.replace(/[_-]+/g, ' ').trim();
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : raw;
}

/** "tree_nut" -> "Tree nut" */
export const allergenLabel = (id: string): string => titleCase(id);

const VEG_LABELS: Record<string, string> = { veg: 'Vegetarian', egg: 'Contains egg', nonveg: 'Non-vegetarian' };
export const vegTypeLabel = (vegType: string): string => VEG_LABELS[vegType] ?? titleCase(vegType);

// ------------------------------------------------------------------ orders
export const ORDER_STEPS: OrderStatus[] = ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED'];

const STATUS_LABELS: Record<OrderStatus, string> = {
  PLACED: 'Placed',
  ACCEPTED: 'Accepted',
  PREPARING: 'Preparing',
  OUT_FOR_DELIVERY: 'Out for delivery',
  DELIVERED: 'Delivered',
  CANCELLED: 'Cancelled',
};

const STATUS_SHORT: Record<OrderStatus, string> = {
  PLACED: 'Placed',
  ACCEPTED: 'Accepted',
  PREPARING: 'Preparing',
  OUT_FOR_DELIVERY: 'On the way',
  DELIVERED: 'Delivered',
  CANCELLED: 'Cancelled',
};

const STATUS_SENTENCE: Record<OrderStatus, string> = {
  PLACED: 'has been placed',
  ACCEPTED: 'was accepted by the restaurant',
  PREPARING: 'is now being prepared',
  OUT_FOR_DELIVERY: 'is now out for delivery',
  DELIVERED: 'has been delivered',
  CANCELLED: 'was cancelled',
};

export const statusLabel = (status: OrderStatus): string => STATUS_LABELS[status] ?? titleCase(status);
export const statusShort = (status: OrderStatus): string => STATUS_SHORT[status] ?? titleCase(status);
export const isActiveOrder = (order: OrderView): boolean => order.status !== 'DELIVERED' && order.status !== 'CANCELLED';

/**
 * Simulated minutes until delivery, kept ticking between server pushes.
 * The server sends `minutes_remaining` only when a status changes, so in
 * between we derive it from the delivery time and the simulator speed.
 */
export function minutesRemaining(order: OrderView, nowMs: number): number {
  if (!isActiveOrder(order)) return 0;
  const due = Date.parse(order.estimated_delivery_at);
  const speed = order.simulation_speed > 0 ? order.simulation_speed : 1;
  if (Number.isNaN(due)) return order.minutes_remaining;
  return Math.max(0, Math.ceil((due - nowMs) / (60_000 / speed)));
}

/** The line pushed into the chat when an order moves to a new status. */
export function orderStatusLine(order: OrderView, refundAmount?: number): string {
  const head = `Order ${order.order_id} from ${order.restaurant.name} ${STATUS_SENTENCE[order.status] ?? `is now ${statusLabel(order.status).toLowerCase()}`}`;
  if (order.status === 'CANCELLED') return `${head} · refund of ${inr(refundAmount ?? order.total)} initiated`;
  if (order.status === 'DELIVERED') return `${head} · enjoy your meal`;
  return order.minutes_remaining > 0 ? `${head} · ~${order.minutes_remaining} min` : head;
}

// -------------------------------------------------------------------- time
const clock = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
const dayAndClock = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
const dayOnly = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', year: 'numeric' });

export function timeOfDay(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : clock.format(d);
}

export function dateTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const today = new Date();
  const sameDay = d.getFullYear() === today.getFullYear() && d.getMonth() === today.getMonth() && d.getDate() === today.getDate();
  return sameDay ? clock.format(d) : dayAndClock.format(d);
}

export function dateOnly(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : dayOnly.format(d);
}

/** "4:07" for a countdown. */
export function mmss(totalSeconds: number): string {
  const s = Math.max(0, Math.floor(totalSeconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

export function durationMs(ms: number): string {
  return ms >= 1000 ? `${(ms / 1000).toFixed(ms >= 10_000 ? 0 : 1)} s` : `${Math.round(ms)} ms`;
}

// -------------------------------------------------------------------- cart
/** Identifies the exact contents of a cart or preview: restaurant, dishes, quantities and prices. */
export function itemsFingerprint(restaurantId: string | null | undefined, items: Pick<CartItemView, 'dish_id' | 'quantity' | 'unit_price'>[]): string {
  const lines = items.map((i) => `${i.dish_id}x${i.quantity}@${i.unit_price}`).sort();
  return `${restaurantId ?? '-'}|${lines.join(',')}`;
}

export function pretty(value: unknown): string {
  if (value === undefined) return '';
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    return String(value);
  }
}

/** Budget text in a form: blank means "no default budget". Returns undefined when the text is not a valid amount. */
export function parseBudget(text: string): number | null | undefined {
  const trimmed = text.trim();
  if (!trimmed) return null;
  if (!/^\d{1,7}$/.test(trimmed)) return undefined;
  const value = Number(trimmed);
  return value > 0 && value <= 1_000_000 ? value : undefined;
}

/**
 * Server messages about guardrails are written for the assistant ("the user's
 * allergen list"). When the same sentence is shown to the person themselves,
 * turn it around so it reads naturally.
 */
export function secondPerson(message: string): string {
  return message
    .replace(/\bThe user's\b/g, 'Your')
    .replace(/\bthe user's\b/g, 'your')
    .replace(/\bThe user has\b/g, 'You have')
    .replace(/\bthe user has\b/g, 'you have')
    .replace(/\bThe user\b/g, 'You')
    .replace(/\bthe user\b/g, 'you');
}
