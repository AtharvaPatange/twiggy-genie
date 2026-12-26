import { createHash } from 'node:crypto';
import { travelFor } from '../catalog/search.js';
import type { AppContext } from '../context.js';
import type { Queryable } from '../db/index.js';
import { AppError } from '../domain/errors.js';
import type { Dish, RequestConstraints, Restaurant, User } from '../domain/types.js';
import { buildConstraints, checkBudget, checkDish, secondConfirmationReasons, type BudgetCheck } from './guardrails.js';

export const MAX_QUANTITY_PER_ITEM = 50;
export const MAX_DISTINCT_ITEMS = 30;

export interface CartItemView {
  dish_id: string;
  name: string;
  quantity: number;
  unit_price: number;
  line_total: number;
  veg_type: string;
  jain_friendly: boolean;
  spice_level: number;
  allergens: string[];
  prep_minutes: number;
  /** Present only if the item no longer passes the user's guardrails (e.g. the profile changed). */
  issues?: string[];
}

export interface CartView {
  restaurant: { restaurant_id: string; name: string; cuisine: string; city: string; is_open: boolean } | null;
  items: CartItemView[];
  item_count: number;
  subtotal: number;
  delivery_fee: number;
  total: number;
  /** Slowest item's prep time + travel; null for an empty cart. */
  eta_minutes: number | null;
  budget: BudgetCheck;
  requires_second_confirmation: boolean;
  second_confirmation_reasons: string[];
  warnings: string[];
}

export interface CartLine {
  dish: Dish;
  quantity: number;
}

export interface LoadedCart {
  restaurant: Restaurant | null;
  lines: CartLine[];
}

export async function loadCart(ctx: AppContext, q: Queryable, userId: string): Promise<LoadedCart> {
  const rows = await q.query<{ dish_id: string; quantity: number }>(
    'SELECT dish_id, quantity FROM cart_items WHERE user_id = $1 ORDER BY added_at, dish_id',
    [userId],
  );
  const lines: CartLine[] = [];
  for (const row of rows) {
    const dish = ctx.catalog.dishes.get(row.dish_id);
    if (dish) lines.push({ dish, quantity: row.quantity });
  }
  const restaurant = lines.length ? (ctx.catalog.restaurants.get(lines[0]!.dish.restaurantId) ?? null) : null;
  return { restaurant, lines };
}

/** Binds a confirmation to the exact cart the user saw: restaurant, items, quantities and prices. */
export function cartFingerprint(cart: LoadedCart): string {
  const items = cart.lines.map((l) => [l.dish.id, l.quantity, l.dish.price] as const).sort((a, b) => a[0].localeCompare(b[0]));
  return createHash('sha256').update(JSON.stringify({ r: cart.restaurant?.id ?? null, items })).digest('hex');
}

export function cartTotals(cart: LoadedCart) {
  const subtotal = cart.lines.reduce((sum, l) => sum + l.dish.price * l.quantity, 0);
  const deliveryFee = 0; // Twiggy delivers free: the total a user is quoted is exactly the sum of the dishes.
  return { subtotal, deliveryFee, total: subtotal + deliveryFee, itemCount: cart.lines.reduce((n, l) => n + l.quantity, 0) };
}

export function cartEta(ctx: AppContext, user: User, cart: LoadedCart): { prep: number; travel: number; eta: number; distanceKm: number } | null {
  if (!cart.restaurant || cart.lines.length === 0) return null;
  const { travelMin, distanceKm } = travelFor(ctx, user, cart.restaurant);
  const prep = Math.max(...cart.lines.map((l) => l.dish.prepMinutes));
  return { prep, travel: travelMin, eta: prep + travelMin, distanceKm };
}

export function buildCartView(ctx: AppContext, user: User, cart: LoadedCart, request: RequestConstraints = {}): CartView {
  const constraints = buildConstraints(user, request);
  const { subtotal, deliveryFee, total, itemCount } = cartTotals(cart);
  const warnings: string[] = [];
  const items: CartItemView[] = cart.lines.map((l) => {
    const issues = checkDish(l.dish, constraints).map((v) => v.message);
    if (issues.length) warnings.push(...issues);
    return {
      dish_id: l.dish.id,
      name: l.dish.name,
      quantity: l.quantity,
      unit_price: l.dish.price,
      line_total: l.dish.price * l.quantity,
      veg_type: l.dish.vegType,
      jain_friendly: l.dish.jainFriendly,
      spice_level: l.dish.spiceLevel,
      allergens: l.dish.allergens,
      prep_minutes: l.dish.prepMinutes,
      ...(issues.length ? { issues } : {}),
    };
  });
  const budget = checkBudget(total, user.budget, request.maxTotal);
  const reasons = cart.lines.length ? secondConfirmationReasons(total, budget, ctx.config.highValueThreshold) : [];
  if (cart.restaurant && !cart.restaurant.isOpen) warnings.push(`${cart.restaurant.name} is closed right now and cannot take this order.`);
  if (!budget.within_budget && cart.lines.length) {
    warnings.push(
      budget.source === 'request'
        ? `Total ₹${total} is ₹${budget.exceeded_by} over the ₹${budget.limit} limit for this order.`
        : `Total ₹${total} is ₹${budget.exceeded_by} over the user's default budget of ₹${budget.limit}.`,
    );
  }
  if (reasons.includes('HIGH_VALUE')) warnings.push(`Total ₹${total} is above ₹${ctx.config.highValueThreshold}: the user must confirm this order twice.`);
  const eta = cartEta(ctx, user, cart);
  return {
    restaurant: cart.restaurant
      ? { restaurant_id: cart.restaurant.id, name: cart.restaurant.name, cuisine: cart.restaurant.cuisine, city: cart.restaurant.city, is_open: cart.restaurant.isOpen }
      : null,
    items,
    item_count: itemCount,
    subtotal,
    delivery_fee: deliveryFee,
    total,
    eta_minutes: eta?.eta ?? null,
    budget,
    requires_second_confirmation: reasons.length > 0,
    second_confirmation_reasons: reasons,
    warnings,
  };
}

export async function getCart(ctx: AppContext, user: User): Promise<CartView> {
  return buildCartView(ctx, user, await loadCart(ctx, ctx.db, user.id));
}

function publish(ctx: AppContext, user: User, view: CartView) {
  ctx.events.publish(user.id, { type: 'cart.updated', cart: view });
}

function resolveDish(ctx: AppContext, dishId: unknown): { dish: Dish; restaurant: Restaurant } {
  const dish = ctx.catalog.dish(dishId);
  if (!dish) {
    throw new AppError('DISH_NOT_FOUND', `No dish with id "${String(dishId)}".`, {
      hint: 'Dish ids look like D0001. Use search_restaurants or get_menu to find one.',
    });
  }
  return { dish, restaurant: ctx.catalog.restaurants.get(dish.restaurantId)! };
}

/**
 * The single entry point for putting food in a cart. Every guardrail that is
 * about "may this user have this dish" lives here, in code:
 * closed restaurants, diet, allergens, delivery range, one restaurant per cart.
 */
export async function addToCart(
  ctx: AppContext,
  user: User,
  input: { dishId: unknown; quantity?: number; replaceCart?: boolean; /** Group orders: only add if the cart still holds this restaurant. */ expectRestaurantId?: string },
): Promise<{ added: { dish_id: string; name: string; quantity: number; unit_price: number }; cart: CartView }> {
  const { dish, restaurant } = resolveDish(ctx, input.dishId);
  const quantity = input.quantity ?? 1;
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > MAX_QUANTITY_PER_ITEM) {
    throw new AppError('QUANTITY_LIMIT', `Quantity must be a whole number between 1 and ${MAX_QUANTITY_PER_ITEM}.`);
  }
  if (!restaurant.isOpen) {
    throw new AppError('RESTAURANT_CLOSED', `${restaurant.name} is closed right now and cannot take orders.`, {
      hint: 'Tell the user it is closed and offer an open restaurant (search_restaurants only returns open ones).',
      details: { restaurant_id: restaurant.id, open_hours: restaurant.openHours },
    });
  }
  const { distanceKm } = travelFor(ctx, user, restaurant);
  if (ctx.config.maxDeliveryKm > 0 && distanceKm > ctx.config.maxDeliveryKm) {
    throw new AppError('OUT_OF_DELIVERY_RANGE', `${restaurant.name} is ${Math.round(distanceKm)} km away, outside the ${ctx.config.maxDeliveryKm} km delivery range.`);
  }
  const violations = checkDish(dish, buildConstraints(user));
  if (violations.length) {
    const first = violations[0]!;
    throw new AppError(first.code, violations.map((v) => v.message).join(' '), {
      hint: 'This dish was NOT added and cannot be ordered by this user. Tell them why and offer a safe alternative (get_menu marks orderable dishes).',
      details: { dish_id: dish.id, dish: dish.name, ...(first.allergens ? { allergens: first.allergens } : {}), ...(first.diet ? { diet: first.diet } : {}) },
    });
  }

  const view = await ctx.db.tx(async (q) => {
    await q.query('INSERT INTO carts(user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING', [user.id]);
    const current = await loadCart(ctx, q, user.id);
    if (input.expectRestaurantId && current.restaurant?.id !== input.expectRestaurantId) {
      throw new AppError('CART_RESTAURANT_MISMATCH', 'The cart no longer holds that restaurant.');
    }
    if (current.restaurant && current.restaurant.id !== restaurant.id) {
      if (!input.replaceCart) {
        throw new AppError('CART_RESTAURANT_MISMATCH', `The cart already has items from ${current.restaurant.name}. One order can only come from one restaurant.`, {
          hint: `Ask the user whether to replace the cart. If yes, call add_to_cart again with replace_cart=true.`,
          details: { cart_restaurant_id: current.restaurant.id, cart_restaurant: current.restaurant.name, requested_restaurant_id: restaurant.id },
        });
      }
      await q.query('DELETE FROM cart_items WHERE user_id = $1', [user.id]);
      current.lines = [];
    }
    const existing = current.lines.find((l) => l.dish.id === dish.id);
    if ((existing?.quantity ?? 0) + quantity > MAX_QUANTITY_PER_ITEM) {
      throw new AppError('QUANTITY_LIMIT', `At most ${MAX_QUANTITY_PER_ITEM} of one dish per order (the cart already has ${existing?.quantity ?? 0}).`);
    }
    if (!existing && current.lines.length >= MAX_DISTINCT_ITEMS) {
      throw new AppError('QUANTITY_LIMIT', `A cart can hold at most ${MAX_DISTINCT_ITEMS} different dishes.`);
    }
    await q.query(
      `INSERT INTO cart_items(user_id, dish_id, quantity, added_at) VALUES ($1, $2, $3, $4)
       ON CONFLICT (user_id, dish_id) DO UPDATE SET quantity = cart_items.quantity + EXCLUDED.quantity`,
      [user.id, dish.id, quantity, ctx.now()],
    );
    await q.query('UPDATE carts SET restaurant_id = $2, updated_at = $3 WHERE user_id = $1', [user.id, restaurant.id, ctx.now()]);
    return buildCartView(ctx, user, await loadCart(ctx, q, user.id));
  });
  publish(ctx, user, view);
  return { added: { dish_id: dish.id, name: dish.name, quantity, unit_price: dish.price }, cart: view };
}

/** Set an item's quantity; 0 removes it. */
export async function updateCartItem(ctx: AppContext, user: User, input: { dishId: unknown; quantity: number }): Promise<CartView> {
  const { dish } = resolveDish(ctx, input.dishId);
  const quantity = input.quantity;
  if (!Number.isInteger(quantity) || quantity < 0 || quantity > MAX_QUANTITY_PER_ITEM) {
    throw new AppError('QUANTITY_LIMIT', `Quantity must be a whole number between 0 and ${MAX_QUANTITY_PER_ITEM} (0 removes the item).`);
  }
  const view = await ctx.db.tx(async (q) => {
    const current = await loadCart(ctx, q, user.id);
    if (!current.lines.some((l) => l.dish.id === dish.id)) {
      throw new AppError('NOT_FOUND', `${dish.name} (${dish.id}) is not in the cart.`, {
        hint: 'Call view_cart to see what is in the cart, or add_to_cart to add it.',
      });
    }
    if (quantity === 0) await q.query('DELETE FROM cart_items WHERE user_id = $1 AND dish_id = $2', [user.id, dish.id]);
    else await q.query('UPDATE cart_items SET quantity = $3 WHERE user_id = $1 AND dish_id = $2', [user.id, dish.id, quantity]);
    const next = await loadCart(ctx, q, user.id);
    await q.query('UPDATE carts SET restaurant_id = $2, updated_at = $3 WHERE user_id = $1', [user.id, next.restaurant?.id ?? null, ctx.now()]);
    return buildCartView(ctx, user, next);
  });
  publish(ctx, user, view);
  return view;
}

export async function clearCart(ctx: AppContext, user: User): Promise<CartView> {
  await ctx.db.tx(async (q) => {
    await q.query('DELETE FROM cart_items WHERE user_id = $1', [user.id]);
    await q.query('UPDATE carts SET restaurant_id = NULL, updated_at = $2 WHERE user_id = $1', [user.id, ctx.now()]);
  });
  const view = await getCart(ctx, user);
  publish(ctx, user, view);
  return view;
}
