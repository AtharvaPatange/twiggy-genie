/**
 * Preview -> confirm -> place, and the order lifecycle.
 *
 * The confirmation id is the heart of the safety story: place_order cannot
 * succeed unless preview_order issued an id for *this user* and *this exact
 * cart*, it has not expired, and it has not been used. A model cannot talk its
 * way past that - the check is a database row, not a prompt.
 */
import { randomBytes, randomInt } from 'node:crypto';
import type { AppContext } from '../context.js';
import type { Queryable } from '../db/index.js';
import { AppError } from '../domain/errors.js';
import { normaliseAllergens } from '../domain/allergens.js';
import type { Diet, OrderStatus, RequestConstraints, User } from '../domain/types.js';
import { buildCartView, cartEta, cartFingerprint, cartTotals, loadCart, type CartItemView } from './cart.js';
import { endShareAfterOrder } from './share.js';
import { buildConstraints, checkBudget, checkDish, secondConfirmationReasons, type BudgetCheck, type SecondConfirmationReason } from './guardrails.js';

export interface PreviewView {
  confirmation_id: string;
  expires_at: string;
  expires_in_seconds: number;
  restaurant: { restaurant_id: string; name: string; cuisine: string; city: string; is_open: boolean };
  items: CartItemView[];
  item_count: number;
  subtotal: number;
  delivery_fee: number;
  total: number;
  eta_minutes: number;
  delivery_address: { address: string; city: string };
  budget: BudgetCheck;
  requires_second_confirmation: boolean;
  second_confirmation_reasons: string[];
  next_step: string;
}

export interface OrderView {
  order_id: string;
  status: OrderStatus;
  restaurant: { restaurant_id: string; name: string };
  items: Array<{ dish_id: string; name: string; quantity: number; unit_price: number; line_total: number; veg_type: string; allergens: string[] }>;
  subtotal: number;
  delivery_fee: number;
  total: number;
  placed_at: string;
  eta_minutes: number;
  estimated_delivery_at: string;
  /** Simulated minutes until delivery; 0 once delivered or cancelled. */
  minutes_remaining: number;
  delivery_address: { address: string; city: string };
  can_cancel: boolean;
  timeline: Array<{ status: OrderStatus; at: string; reached: boolean }>;
  cancelled_at?: string;
  cancel_reason?: string;
  /** How fast the simulator runs: 1 simulated minute lasts 60/speed real seconds. */
  simulation_speed: number;
}

interface OrderRow {
  id: string;
  user_id: string;
  restaurant_id: string;
  restaurant_name: string;
  status: OrderStatus;
  subtotal: number;
  delivery_fee: number;
  total: number;
  prep_minutes: number;
  travel_minutes: number;
  eta_minutes: number;
  delivery_address: string;
  delivery_city: string;
  placed_at: Date;
  accepted_at: Date;
  preparing_at: Date;
  out_for_delivery_at: Date;
  delivered_at: Date;
  cancelled_at: Date | null;
  cancel_reason: string | null;
}

interface OrderItemRow {
  order_id: string;
  dish_id: string;
  name: string;
  quantity: number;
  unit_price: number;
  veg_type: string;
  allergens: string[];
}

const CANCELLABLE: OrderStatus[] = ['PLACED', 'ACCEPTED', 'PREPARING'];
const ID_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';

function newOrderId(): string {
  let id = 'ORD-';
  for (let i = 0; i < 8; i++) id += ID_ALPHABET[randomInt(ID_ALPHABET.length)];
  return id;
}

const newConfirmationId = () => 'CNF-' + randomBytes(15).toString('base64url');
const newSecondId = () => 'CNF2-' + randomBytes(15).toString('base64url');

function toRequest(input: { maxTotal?: number; excludeAllergens?: string[]; vegOnly?: boolean; diet?: Diet }): RequestConstraints {
  return {
    ...(input.maxTotal !== undefined ? { maxTotal: input.maxTotal } : {}),
    ...(input.excludeAllergens?.length ? { excludeAllergens: normaliseAllergens(input.excludeAllergens) } : {}),
    ...(input.vegOnly ? { vegOnly: true } : {}),
    ...(input.diet ? { diet: input.diet } : {}),
  };
}

/** Re-checks everything about a cart. Throws the first failure as a typed error. */
function assertCartOrderable(ctx: AppContext, user: User, cart: Awaited<ReturnType<typeof loadCart>>, request: RequestConstraints) {
  if (!cart.restaurant || cart.lines.length === 0) {
    throw new AppError('EMPTY_CART', 'The cart is empty.', { hint: 'Add dishes with add_to_cart before previewing an order.' });
  }
  if (!cart.restaurant.isOpen) {
    throw new AppError('RESTAURANT_CLOSED', `${cart.restaurant.name} is closed right now and cannot take orders.`, {
      hint: 'Tell the user, clear the cart and pick an open restaurant.',
    });
  }
  const constraints = buildConstraints(user, request);
  const offending = cart.lines.flatMap((l) => checkDish(l.dish, constraints).map((v) => ({ dish_id: l.dish.id, dish: l.dish.name, ...v })));
  if (offending.length) {
    throw new AppError(offending[0]!.code, offending.map((o) => o.message).join(' '), {
      hint: 'Remove these items (update_cart_item with quantity 0) and offer safe alternatives. No confirmation id was issued.',
      details: { items: offending.map((o) => ({ dish_id: o.dish_id, dish: o.dish, code: o.code })) },
    });
  }
  const { total } = cartTotals(cart);
  const budget = checkBudget(total, user.budget, request.maxTotal);
  if (budget.source === 'request' && !budget.within_budget) {
    throw new AppError('OVER_BUDGET', `The cart total is ₹${total}, which is ₹${budget.exceeded_by} over the ₹${budget.limit} limit for this order.`, {
      hint: 'Swap or remove items to get under the limit, then preview again. Raise max_total only if the user explicitly agrees to spend more. No confirmation id was issued.',
      details: { total, max_total: budget.limit, exceeded_by: budget.exceeded_by },
    });
  }
  return { total, budget };
}

export async function previewOrder(
  ctx: AppContext,
  user: User,
  input: { maxTotal?: number; excludeAllergens?: string[]; vegOnly?: boolean; diet?: Diet } = {},
): Promise<PreviewView> {
  const request = toRequest(input);
  return ctx.db.tx(async (q) => {
    const cart = await loadCart(ctx, q, user.id);
    const { total, budget } = assertCartOrderable(ctx, user, cart, request);
    const view = buildCartView(ctx, user, cart, request);
    const reasons = secondConfirmationReasons(total, budget, ctx.config.highValueThreshold);
    const eta = cartEta(ctx, user, cart)!;
    const now = ctx.now();
    const expiresAt = new Date(now.getTime() + ctx.config.confirmationTtlSeconds * 1000);
    const id = newConfirmationId();

    const steps = ['Show this summary (restaurant, items, total, ETA) to the user and wait for an explicit yes.', 'Only then call place_order with this confirmation_id.'];
    if (reasons.length) {
      steps.push(
        `This order needs TWO confirmations (${reasons.map((r) => (r === 'HIGH_VALUE' ? `total above ₹${ctx.config.highValueThreshold}` : `over the user's ₹${user.budget} budget`)).join(' and ')}): the first place_order call returns SECOND_CONFIRMATION_REQUIRED, and you must ask the user again before retrying.`,
      );
    }
    const preview: PreviewView = {
      confirmation_id: id,
      expires_at: expiresAt.toISOString(),
      expires_in_seconds: ctx.config.confirmationTtlSeconds,
      restaurant: view.restaurant!,
      items: view.items,
      item_count: view.item_count,
      subtotal: view.subtotal,
      delivery_fee: view.delivery_fee,
      total: view.total,
      eta_minutes: eta.eta,
      delivery_address: { address: user.address, city: user.city },
      budget,
      requires_second_confirmation: reasons.length > 0,
      second_confirmation_reasons: reasons,
      next_step: steps.join(' '),
    };

    // Only the newest preview is live: older unused ids for this user stop working.
    await q.query('UPDATE order_confirmations SET superseded_at = $2 WHERE user_id = $1 AND used_at IS NULL AND superseded_at IS NULL', [user.id, now]);
    await q.query(
      `INSERT INTO order_confirmations (id, user_id, cart_fingerprint, snapshot, total, second_reasons, created_at, expires_at)
       VALUES ($1, $2, $3, $4::jsonb, $5, $6::text[], $7, $8)`,
      [id, user.id, cartFingerprint(cart), JSON.stringify({ request, preview }), total, reasons, now, expiresAt],
    );
    return preview;
  });
}

function schedule(ctx: AppContext, placedAt: Date, prep: number, travel: number) {
  const msPerSimMinute = 60_000 / ctx.config.simSpeed;
  const at = (minutes: number) => new Date(placedAt.getTime() + minutes * msPerSimMinute);
  return {
    accepted: at(Math.min(1, prep / 3)),
    preparing: at(Math.min(2, (prep * 2) / 3)),
    outForDelivery: at(prep),
    delivered: at(prep + travel),
  };
}

export function deriveStatus(row: Pick<OrderRow, 'accepted_at' | 'preparing_at' | 'out_for_delivery_at' | 'delivered_at' | 'cancelled_at'>, now: Date): OrderStatus {
  if (row.cancelled_at) return 'CANCELLED';
  const t = now.getTime();
  if (t >= new Date(row.delivered_at).getTime()) return 'DELIVERED';
  if (t >= new Date(row.out_for_delivery_at).getTime()) return 'OUT_FOR_DELIVERY';
  if (t >= new Date(row.preparing_at).getTime()) return 'PREPARING';
  if (t >= new Date(row.accepted_at).getTime()) return 'ACCEPTED';
  return 'PLACED';
}

function orderView(ctx: AppContext, row: OrderRow, items: OrderItemRow[]): OrderView {
  const now = ctx.now();
  const status = deriveStatus(row, now);
  const iso = (d: Date) => new Date(d).toISOString();
  const steps: Array<[OrderStatus, Date]> = [
    ['PLACED', row.placed_at],
    ['ACCEPTED', row.accepted_at],
    ['PREPARING', row.preparing_at],
    ['OUT_FOR_DELIVERY', row.out_for_delivery_at],
    ['DELIVERED', row.delivered_at],
  ];
  const cancelledAt = row.cancelled_at ? new Date(row.cancelled_at).getTime() : null;
  const timeline = steps
    .filter(([, at]) => cancelledAt === null || new Date(at).getTime() <= cancelledAt)
    .map(([s, at]) => ({ status: s, at: iso(at), reached: new Date(at).getTime() <= now.getTime() }));
  if (row.cancelled_at) timeline.push({ status: 'CANCELLED', at: iso(row.cancelled_at), reached: true });
  const msPerSimMinute = 60_000 / ctx.config.simSpeed;
  const remaining = status === 'DELIVERED' || status === 'CANCELLED' ? 0 : Math.max(0, Math.ceil((new Date(row.delivered_at).getTime() - now.getTime()) / msPerSimMinute));
  return {
    order_id: row.id,
    status,
    restaurant: { restaurant_id: row.restaurant_id, name: row.restaurant_name },
    items: items.map((i) => ({
      dish_id: i.dish_id, name: i.name, quantity: i.quantity, unit_price: i.unit_price,
      line_total: i.unit_price * i.quantity, veg_type: i.veg_type, allergens: i.allergens ?? [],
    })),
    subtotal: row.subtotal,
    delivery_fee: row.delivery_fee,
    total: row.total,
    placed_at: iso(row.placed_at),
    eta_minutes: row.eta_minutes,
    estimated_delivery_at: iso(row.delivered_at),
    minutes_remaining: remaining,
    delivery_address: { address: row.delivery_address, city: row.delivery_city },
    can_cancel: CANCELLABLE.includes(status),
    timeline,
    ...(row.cancelled_at ? { cancelled_at: iso(row.cancelled_at), cancel_reason: row.cancel_reason ?? '' } : {}),
    simulation_speed: ctx.config.simSpeed,
  };
}

type PlaceOutcome = { kind: 'placed'; order: OrderView } | { kind: 'second'; error: AppError };

export async function placeOrder(
  ctx: AppContext,
  user: User,
  input: { confirmationId?: string; secondConfirmationId?: string },
): Promise<OrderView> {
  const confirmationId = String(input.confirmationId ?? '').trim();
  if (!confirmationId) {
    throw new AppError('CONFIRMATION_REQUIRED', 'place_order needs the confirmation_id returned by preview_order.', {
      hint: 'Call preview_order, show the summary to the user, wait for their yes, then call place_order with that confirmation_id.',
    });
  }
  const outcome = await ctx.db.tx<PlaceOutcome>(async (q) => {
    const rows = await q.query<any>('SELECT * FROM order_confirmations WHERE id = $1 AND user_id = $2 FOR UPDATE', [confirmationId, user.id]);
    const conf = rows[0];
    const now = ctx.now();
    if (!conf) {
      throw new AppError('INVALID_CONFIRMATION', 'That confirmation_id is not valid for this user.', {
        hint: 'Confirmation ids only come from preview_order. Call preview_order and show the result to the user first.',
      });
    }
    if (conf.used_at) {
      throw new AppError('CONFIRMATION_ALREADY_USED', `That confirmation_id was already used to place order ${conf.order_id}.`, {
        hint: 'Each confirmation id places exactly one order. Use track_order to see it.',
        details: { order_id: conf.order_id },
      });
    }
    if (conf.superseded_at) {
      throw new AppError('INVALID_CONFIRMATION', 'That confirmation_id was replaced by a newer preview.', {
        hint: 'Use the confirmation_id from the most recent preview_order call.',
      });
    }
    if (new Date(conf.expires_at).getTime() <= now.getTime()) {
      throw new AppError('CONFIRMATION_EXPIRED', 'That confirmation_id has expired.', {
        hint: 'Call preview_order again, show the user the fresh summary and get a new yes.',
      });
    }
    const cart = await loadCart(ctx, q, user.id);
    if (cartFingerprint(cart) !== conf.cart_fingerprint) {
      throw new AppError('CART_CHANGED', 'The cart changed after the preview, so the confirmation no longer matches it.', {
        hint: 'Call preview_order again and show the user the updated summary before placing the order.',
      });
    }
    const request = (conf.snapshot?.request ?? {}) as RequestConstraints;
    const { total, budget } = assertCartOrderable(ctx, user, cart, request);
    const reasons = [...new Set<SecondConfirmationReason>([...(conf.second_reasons ?? []), ...secondConfirmationReasons(total, budget, ctx.config.highValueThreshold)])];

    if (reasons.length > 0) {
      const supplied = String(input.secondConfirmationId ?? '').trim();
      if (!supplied) {
        const secondId: string = conf.second_id ?? newSecondId();
        if (!conf.second_id) {
          await q.query('UPDATE order_confirmations SET second_id = $2, second_issued_at = $3 WHERE id = $1', [confirmationId, secondId, now]);
        }
        const why = reasons
          .map((r) => (r === 'HIGH_VALUE' ? `it is above ₹${ctx.config.highValueThreshold}` : `it is over the user's default budget of ₹${user.budget}`))
          .join(' and ');
        return {
          kind: 'second',
          error: new AppError('SECOND_CONFIRMATION_REQUIRED', `The order has NOT been placed. The total is ₹${total} and ${why}, so the user must confirm a second time.`, {
            hint: `Ask the user again, quoting the ₹${total} total. Only after they say yes again, call place_order with the same confirmation_id and second_confirmation_id "${secondId}".`,
            details: { second_confirmation_id: secondId, total, reasons, high_value_threshold: ctx.config.highValueThreshold },
          }),
        };
      }
      if (!conf.second_id || supplied !== conf.second_id) {
        throw new AppError('INVALID_SECOND_CONFIRMATION', 'That second_confirmation_id is not valid for this order.', {
          hint: 'Call place_order with only confirmation_id to receive the second_confirmation_id, ask the user again, then retry with both.',
        });
      }
    }

    const eta = cartEta(ctx, user, cart)!;
    const totals = cartTotals(cart);
    const times = schedule(ctx, now, eta.prep, eta.travel);
    const orderId = newOrderId();
    await q.query(
      `INSERT INTO orders (id, user_id, restaurant_id, restaurant_name, status, subtotal, delivery_fee, total, prep_minutes, travel_minutes,
                           eta_minutes, distance_km, delivery_address, delivery_city, confirmation_id, placed_at, accepted_at, preparing_at,
                           out_for_delivery_at, delivered_at)
       VALUES ($1,$2,$3,$4,'PLACED',$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)`,
      [orderId, user.id, cart.restaurant!.id, cart.restaurant!.name, totals.subtotal, totals.deliveryFee, totals.total, eta.prep, eta.travel,
        eta.eta, eta.distanceKm, user.address, user.city, confirmationId, now, times.accepted, times.preparing, times.outForDelivery, times.delivered],
    );
    for (const line of cart.lines) {
      await q.query(
        `INSERT INTO order_items (order_id, dish_id, name, quantity, unit_price, veg_type, allergens) VALUES ($1,$2,$3,$4,$5,$6,$7::text[])`,
        [orderId, line.dish.id, line.dish.name, line.quantity, line.dish.price, line.dish.vegType, line.dish.allergens],
      );
    }
    await q.query('UPDATE order_confirmations SET used_at = $2, order_id = $3 WHERE id = $1', [confirmationId, now, orderId]);
    await q.query('DELETE FROM cart_items WHERE user_id = $1', [user.id]);
    await q.query('UPDATE carts SET restaurant_id = NULL, updated_at = $2 WHERE user_id = $1', [user.id, now]);
    await endShareAfterOrder(q, user.id); // a group order ends when the host places it
    const found = await fetchOrder(q, user.id, orderId);
    return { kind: 'placed', order: orderView(ctx, found!.row, found!.items) };
  });

  if (outcome.kind === 'second') throw outcome.error;
  ctx.events.publish(user.id, { type: 'order.updated', order: outcome.order });
  ctx.events.publish(user.id, { type: 'cart.updated', cart: buildCartView(ctx, user, { restaurant: null, lines: [] }) });
  return outcome.order;
}

async function fetchOrder(q: Queryable, userId: string, orderId: string): Promise<{ row: OrderRow; items: OrderItemRow[] } | null> {
  // Scoped by user_id: another user's order id behaves exactly like one that does not exist.
  const rows = await q.query<OrderRow>('SELECT * FROM orders WHERE id = $1 AND user_id = $2', [orderId, userId]);
  if (!rows[0]) return null;
  const items = await q.query<OrderItemRow>('SELECT * FROM order_items WHERE order_id = $1 ORDER BY dish_id', [orderId]);
  return { row: rows[0], items };
}

async function persistStatus(ctx: AppContext, q: Queryable, row: OrderRow): Promise<boolean> {
  const derived = deriveStatus(row, ctx.now());
  if (derived === row.status) return false;
  await q.query('UPDATE orders SET status = $2 WHERE id = $1 AND status = $3', [row.id, derived, row.status]);
  row.status = derived;
  return true;
}

function normaliseOrderId(raw: unknown): string {
  return String(raw ?? '').trim().toUpperCase();
}

export async function trackOrder(ctx: AppContext, user: User, orderId?: unknown): Promise<OrderView> {
  let id = normaliseOrderId(orderId);
  if (!id) {
    const latest = await ctx.db.query<{ id: string }>('SELECT id FROM orders WHERE user_id = $1 ORDER BY placed_at DESC LIMIT 1', [user.id]);
    if (!latest[0]) throw new AppError('ORDER_NOT_FOUND', 'This user has not placed any orders yet.');
    id = latest[0].id;
  }
  const found = await fetchOrder(ctx.db, user.id, id);
  if (!found) {
    throw new AppError('ORDER_NOT_FOUND', `No order "${id}" for this user.`, { hint: 'Order ids look like ORD-XXXXXXXX and come from place_order. Omit order_id to track the latest order.' });
  }
  await persistStatus(ctx, ctx.db, found.row);
  return orderView(ctx, found.row, found.items);
}

export async function cancelOrder(ctx: AppContext, user: User, orderId: unknown, reason?: string): Promise<{ order: OrderView; refund: { amount: number; status: string } }> {
  const id = normaliseOrderId(orderId);
  if (!id) throw new AppError('VALIDATION_ERROR', 'order_id is required.');
  const order = await ctx.db.tx(async (q) => {
    const rows = await q.query<OrderRow>('SELECT * FROM orders WHERE id = $1 AND user_id = $2 FOR UPDATE', [id, user.id]);
    const row = rows[0];
    if (!row) throw new AppError('ORDER_NOT_FOUND', `No order "${id}" for this user.`);
    const status = deriveStatus(row, ctx.now());
    if (!CANCELLABLE.includes(status)) {
      const why =
        status === 'CANCELLED' ? 'it is already cancelled' : status === 'DELIVERED' ? 'it has already been delivered' : 'it is already out for delivery';
      throw new AppError('NOT_CANCELLABLE', `Order ${id} cannot be cancelled: ${why}.`, {
        hint: 'Orders can be cancelled until the rider picks them up (PLACED, ACCEPTED or PREPARING).',
        details: { status },
      });
    }
    const now = ctx.now();
    const cleanReason = String(reason ?? '').replace(/\s+/g, ' ').trim().slice(0, 200);
    await q.query(`UPDATE orders SET status = 'CANCELLED', cancelled_at = $2, cancel_reason = $3 WHERE id = $1`, [id, now, cleanReason]);
    const found = await fetchOrder(q, user.id, id);
    return orderView(ctx, found!.row, found!.items);
  });
  ctx.events.publish(user.id, { type: 'order.updated', order });
  return { order, refund: { amount: order.total, status: 'REFUND_INITIATED' } };
}

export async function listOrders(ctx: AppContext, user: User, limit = 10): Promise<OrderView[]> {
  const rows = await ctx.db.query<OrderRow>('SELECT * FROM orders WHERE user_id = $1 ORDER BY placed_at DESC LIMIT $2', [user.id, Math.min(50, Math.max(1, Math.floor(limit)))]);
  if (!rows.length) return [];
  const items = await ctx.db.query<OrderItemRow>('SELECT * FROM order_items WHERE order_id = ANY($1::text[]) ORDER BY dish_id', [rows.map((r) => r.id)]);
  const views: OrderView[] = [];
  for (const row of rows) {
    await persistStatus(ctx, ctx.db, row);
    views.push(orderView(ctx, row, items.filter((i) => i.order_id === row.id)));
  }
  return views;
}

export interface Favourite {
  dish_id: string;
  name: string;
  restaurant_id: string;
  restaurant: string;
  times_ordered: number;
  last_ordered_at: string;
  /** False if the dish can no longer be ordered (restaurant closed, or it now conflicts with the profile). */
  orderable_now: boolean;
}

/** Preference memory: what this user actually orders, computed from their order history. */
export async function favourites(ctx: AppContext, user: User, limit = 5): Promise<Favourite[]> {
  const rows = await ctx.db.query<any>(
    `SELECT oi.dish_id, oi.name, o.restaurant_id, o.restaurant_name, COUNT(*)::int AS times, MAX(o.placed_at) AS last_at
     FROM order_items oi JOIN orders o ON o.id = oi.order_id
     WHERE o.user_id = $1 AND o.status <> 'CANCELLED'
     GROUP BY oi.dish_id, oi.name, o.restaurant_id, o.restaurant_name
     ORDER BY times DESC, last_at DESC LIMIT $2`,
    [user.id, limit],
  );
  const constraints = buildConstraints(user);
  return rows.map((r) => {
    const dish = ctx.catalog.dishes.get(r.dish_id);
    const restaurant = ctx.catalog.restaurants.get(r.restaurant_id);
    return {
      dish_id: r.dish_id,
      name: r.name,
      restaurant_id: r.restaurant_id,
      restaurant: r.restaurant_name,
      times_ordered: r.times,
      last_ordered_at: new Date(r.last_at).toISOString(),
      orderable_now: Boolean(dish && restaurant?.isOpen && checkDish(dish, constraints).length === 0),
    };
  });
}

/**
 * The order-status simulator. Each order carries its own schedule, so status is
 * a pure function of time (correct after a restart, correct on any replica).
 * The ticker's only jobs are to persist transitions and push them to clients.
 */
export async function simulatorTick(ctx: AppContext): Promise<number> {
  const rows = await ctx.db.query<OrderRow>(`SELECT * FROM orders WHERE status NOT IN ('DELIVERED','CANCELLED') ORDER BY placed_at LIMIT 500`);
  let changed = 0;
  for (const row of rows) {
    if (!(await persistStatus(ctx, ctx.db, row))) continue;
    changed++;
    const items = await ctx.db.query<OrderItemRow>('SELECT * FROM order_items WHERE order_id = $1 ORDER BY dish_id', [row.id]);
    ctx.events.publish(row.user_id, { type: 'order.updated', order: orderView(ctx, row, items) });
  }
  return changed;
}

export function startSimulator(ctx: AppContext, intervalMs = 1000): () => void {
  let running = false;
  const timer = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      await simulatorTick(ctx);
    } catch (err) {
      console.error('[simulator]', (err as Error).message);
    } finally {
      running = false;
    }
  }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
