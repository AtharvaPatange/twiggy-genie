import { randomBytes } from 'node:crypto';
import type { AppContext } from '../context.js';
import { AppError, isAppError } from '../domain/errors.js';
import type { User } from '../domain/types.js';
import { getUser } from '../auth/service.js';
import { addToCart, loadCart, cartTotals } from './cart.js';
import { buildConstraints, checkDish } from './guardrails.js';

/**
 * Group orders: the host shares a link, friends add dishes to the host's cart.
 *
 * The link is a capability (anyone holding it can add, nobody else can), so it
 * is long, random, expires, and the host can revoke it. A guest can ONLY add:
 * no removing, no previewing, no placing. The cart is still the host's cart, so
 * every rule that protects the host still applies to what guests add, and the
 * order still needs the host's own preview and yes. Adding to the cart changes
 * its fingerprint, so any preview the host was looking at stops being valid.
 *
 * Guest names are untrusted text. They are restricted to a short run of letters
 * and kept out of every MCP tool result, so they never reach a model.
 */
export const GUEST_MAX_QUANTITY = 10;
const ACTIVITY_LIMIT = 30;

export interface ShareView {
  code: string;
  url: string;
  expires_at: string;
}

export interface GroupActivity {
  guest: string;
  dish_id: string;
  dish: string;
  quantity: number;
  at: string;
}

export interface GroupView {
  host: string;
  city: string;
  restaurant: { restaurant_id: string; name: string; cuisine: string; rating: number; is_open: boolean } | null;
  items: Array<{ dish_id: string; name: string; quantity: number; unit_price: number; line_total: number; veg_type: string }>;
  item_count: number;
  total: number;
  /** The cart restaurant's menu. `available: false` = cannot go in this group order (no reason is given to guests). */
  menu: Array<{ dish_id: string; name: string; price: number; veg_type: string; spice_level: number; rating: number; available: boolean }>;
  activity: GroupActivity[];
  expires_at: string;
  max_quantity_per_add: number;
  note: string;
}

function shareUrl(ctx: AppContext, code: string): string {
  return `${ctx.config.publicUrl}/g/${code}`;
}

/** Letters, digits, spaces and . ' - only; at most 24 characters. Anything else is dropped, not escaped. */
export function cleanGuestName(input: unknown): string {
  const name = String(input ?? '')
    .normalize('NFKC')
    .replace(/[^\p{L}\p{M}\p{N} .'-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 24)
    .trim();
  if (!name || !/\p{L}/u.test(name)) throw new AppError('VALIDATION_ERROR', 'Tell us your name (letters only, up to 24 characters) so the host knows who added what.');
  return name;
}

async function activeShare(ctx: AppContext, userId: string): Promise<{ code: string; expires_at: Date } | null> {
  const rows = await ctx.db.query<{ code: string; expires_at: Date }>('SELECT code, expires_at FROM cart_shares WHERE user_id = $1 AND expires_at > $2', [userId, ctx.now()]);
  return rows[0] ?? null;
}

export async function getShare(ctx: AppContext, user: User): Promise<{ share: ShareView | null; activity: GroupActivity[] }> {
  const share = await activeShare(ctx, user.id);
  if (!share) return { share: null, activity: [] };
  return { share: { code: share.code, url: shareUrl(ctx, share.code), expires_at: new Date(share.expires_at).toISOString() }, activity: await activity(ctx, user.id) };
}

/** Starts sharing the user's cart, or returns the link that is already active. */
export async function startShare(ctx: AppContext, user: User): Promise<ShareView> {
  const existing = await activeShare(ctx, user.id);
  if (existing) return { code: existing.code, url: shareUrl(ctx, existing.code), expires_at: new Date(existing.expires_at).toISOString() };
  const code = randomBytes(12).toString('base64url'); // 96 bits: not guessable, short enough to paste
  const expires = new Date(ctx.now().getTime() + ctx.config.groupLinkTtlMinutes * 60_000);
  await ctx.db.query(
    `INSERT INTO cart_shares(code, user_id, created_at, expires_at) VALUES ($1, $2, $3, $4)
     ON CONFLICT (user_id) DO UPDATE SET code = EXCLUDED.code, created_at = EXCLUDED.created_at, expires_at = EXCLUDED.expires_at`,
    [code, user.id, ctx.now(), expires],
  );
  await ctx.db.query('DELETE FROM cart_share_adds WHERE user_id = $1', [user.id]);
  return { code, url: shareUrl(ctx, code), expires_at: expires.toISOString() };
}

export async function stopShare(ctx: AppContext, user: User): Promise<void> {
  await ctx.db.query('DELETE FROM cart_shares WHERE user_id = $1', [user.id]);
  await ctx.db.query('DELETE FROM cart_share_adds WHERE user_id = $1', [user.id]);
}

async function activity(ctx: AppContext, userId: string): Promise<GroupActivity[]> {
  const rows = await ctx.db.query<{ guest: string; dish_id: string; dish_name: string; quantity: number; added_at: Date }>(
    'SELECT guest, dish_id, dish_name, quantity, added_at FROM cart_share_adds WHERE user_id = $1 ORDER BY added_at DESC LIMIT $2',
    [userId, ACTIVITY_LIMIT],
  );
  return rows.map((r) => ({ guest: r.guest, dish_id: r.dish_id, dish: r.dish_name, quantity: r.quantity, at: new Date(r.added_at).toISOString() }));
}

const GONE = 'This group order link is not active any more. Ask the host for a new one.';

async function resolveHost(ctx: AppContext, code: unknown): Promise<{ host: User; expiresAt: Date }> {
  if (typeof code !== 'string' || !/^[A-Za-z0-9_-]{10,40}$/.test(code)) throw new AppError('GROUP_ORDER_NOT_FOUND', GONE);
  const rows = await ctx.db.query<{ user_id: string; expires_at: Date }>('SELECT user_id, expires_at FROM cart_shares WHERE code = $1 AND expires_at > $2', [code, ctx.now()]);
  const host = rows[0] ? await getUser(ctx, rows[0].user_id) : null;
  if (!rows[0] || !host) throw new AppError('GROUP_ORDER_NOT_FOUND', GONE);
  return { host, expiresAt: new Date(rows[0].expires_at) };
}

/** What a guest sees. Deliberately leaves out the host's address, diet, allergens and budget. */
export async function groupView(ctx: AppContext, code: unknown): Promise<GroupView> {
  const { host, expiresAt } = await resolveHost(ctx, code);
  const cart = await loadCart(ctx, ctx.db, host.id);
  const totals = cartTotals(cart);
  const constraints = buildConstraints(host);
  const firstName = host.name.trim().split(/\s+/)[0] || 'Your host';
  const menu = cart.restaurant
    ? ctx.catalog.menu(cart.restaurant.id).map((d) => ({
        dish_id: d.id,
        name: d.name,
        price: d.price,
        veg_type: d.vegType,
        spice_level: d.spiceLevel,
        rating: d.rating,
        available: cart.restaurant!.isOpen && checkDish(d, constraints).length === 0,
      }))
    : [];
  return {
    host: firstName,
    city: host.city,
    restaurant: cart.restaurant
      ? { restaurant_id: cart.restaurant.id, name: cart.restaurant.name, cuisine: cart.restaurant.cuisine, rating: cart.restaurant.rating, is_open: cart.restaurant.isOpen }
      : null,
    items: cart.lines.map((l) => ({ dish_id: l.dish.id, name: l.dish.name, quantity: l.quantity, unit_price: l.dish.price, line_total: l.dish.price * l.quantity, veg_type: l.dish.vegType })),
    item_count: totals.itemCount,
    total: totals.total,
    menu,
    activity: await activity(ctx, host.id),
    expires_at: expiresAt.toISOString(),
    max_quantity_per_add: GUEST_MAX_QUANTITY,
    note: cart.restaurant
      ? `Add what you would like from ${cart.restaurant.name}. ${firstName} reviews the cart and places the order.`
      : `${firstName} has not picked a restaurant yet. Check back in a moment.`,
  };
}

/** A guest adds a dish to the host's cart. Same rules as the host adding it; reasons are not disclosed to the guest. */
export async function guestAdd(ctx: AppContext, code: unknown, input: { name: unknown; dishId: unknown; quantity?: number }): Promise<GroupView> {
  const { host } = await resolveHost(ctx, code);
  const guest = cleanGuestName(input.name);
  const quantity = input.quantity ?? 1;
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > GUEST_MAX_QUANTITY) {
    throw new AppError('QUANTITY_LIMIT', `You can add between 1 and ${GUEST_MAX_QUANTITY} of a dish at a time.`);
  }
  const cart = await loadCart(ctx, ctx.db, host.id);
  if (!cart.restaurant) throw new AppError('GROUP_DISH_UNAVAILABLE', 'The host has not picked a restaurant yet, so there is nothing to add to.');
  const unavailable = new AppError('GROUP_DISH_UNAVAILABLE', 'That dish cannot be added to this group order. Pick another one from the menu.');
  const dish = ctx.catalog.dish(input.dishId);
  if (!dish || dish.restaurantId !== cart.restaurant.id) throw unavailable;

  let added;
  try {
    added = await addToCart(ctx, host, { dishId: dish.id, quantity, expectRestaurantId: cart.restaurant.id });
  } catch (err) {
    // Diet and allergen refusals name the host's restrictions: a guest only learns "not available".
    if (isAppError(err) && ['DIET_VIOLATION', 'ALLERGEN_VIOLATION', 'RESTAURANT_CLOSED', 'CART_RESTAURANT_MISMATCH', 'OUT_OF_DELIVERY_RANGE'].includes(err.code)) throw unavailable;
    throw err;
  }
  await ctx.db.query('INSERT INTO cart_share_adds(user_id, guest, dish_id, dish_name, quantity, added_at) VALUES ($1, $2, $3, $4, $5, $6)', [
    host.id, guest, dish.id, dish.name, quantity, ctx.now(),
  ]);
  ctx.events.publish(host.id, { type: 'group.updated', added: { guest, dish_id: dish.id, dish: dish.name, quantity, at: ctx.now().toISOString() }, cart_total: added.cart.total });
  return groupView(ctx, code);
}

/** Called when the cart is emptied by an order: the group order is over. */
export async function endShareAfterOrder(q: { query: (sql: string, params?: unknown[]) => Promise<unknown> }, userId: string): Promise<void> {
  await q.query('DELETE FROM cart_shares WHERE user_id = $1', [userId]);
  await q.query('DELETE FROM cart_share_adds WHERE user_id = $1', [userId]);
}
