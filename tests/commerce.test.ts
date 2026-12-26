import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { updateProfile } from '../src/auth/service.js';
import { addToCart, clearCart, getCart, updateCartItem } from '../src/commerce/cart.js';
import { cancelOrder, favourites, listOrders, placeOrder, previewOrder, simulatorTick, trackOrder } from '../src/commerce/orders.js';
import type { UserEvent } from '../src/context.js';
import { errorCode, world, type World } from './helpers.js';

let w: World;
beforeAll(async () => {
  w = await world();
});
afterAll(() => w.close());

const cheapVeg = () => w.dish('Bengaluru', (d) => d.vegType === 'veg' && d.allergens.length === 0 && d.price < 250);

describe('cart', () => {
  it('belongs to one user', async () => {
    const [a, b] = [await w.user(), await w.user()];
    await addToCart(w.ctx, a, { dishId: cheapVeg().id, quantity: 2 });
    expect((await getCart(w.ctx, a)).item_count).toBe(2);
    expect((await getCart(w.ctx, b)).item_count).toBe(0);
  });

  it('refuses a dish that breaks the diet, and one with a profile allergen', async () => {
    const user = await w.user({ diet: 'veg', allergens: ['peanut'], city: 'Bengaluru' });
    const meat = w.dish('Bengaluru', (d) => d.vegType === 'nonveg');
    const peanut = w.dish('Bengaluru', (d) => d.vegType === 'veg' && d.allergens.includes('peanut'));
    expect(await errorCode(() => addToCart(w.ctx, user, { dishId: meat.id }))).toBe('DIET_VIOLATION');
    expect(await errorCode(() => addToCart(w.ctx, user, { dishId: peanut.id }))).toBe('ALLERGEN_VIOLATION');
    expect((await getCart(w.ctx, user)).items).toEqual([]);
  });

  it('refuses dishes from a closed restaurant', async () => {
    const user = await w.user();
    const dish = w.ctx.catalog.menu('R013')[0]!;
    expect(w.ctx.catalog.restaurant('R013')!.isOpen).toBe(false);
    expect(await errorCode(() => addToCart(w.ctx, user, { dishId: dish.id }))).toBe('RESTAURANT_CLOSED');
  });

  it('holds one restaurant at a time', async () => {
    const user = await w.user();
    const first = cheapVeg();
    const other = w.dish('Bengaluru', (d) => d.restaurantId !== first.restaurantId);
    await addToCart(w.ctx, user, { dishId: first.id });
    expect(await errorCode(() => addToCart(w.ctx, user, { dishId: other.id }))).toBe('CART_RESTAURANT_MISMATCH');
    const replaced = await addToCart(w.ctx, user, { dishId: other.id, replaceCart: true });
    expect(replaced.cart.items.map((i) => i.dish_id)).toEqual([other.id]);
  });

  it('accepts loose id formats, updates quantities and removes at zero', async () => {
    const user = await w.user();
    const added = await addToCart(w.ctx, user, { dishId: 'd1', quantity: 1 });
    expect(added.added.dish_id).toBe('D0001');
    expect((await updateCartItem(w.ctx, user, { dishId: 'D0001', quantity: 3 })).total).toBe(added.added.unit_price * 3);
    expect((await updateCartItem(w.ctx, user, { dishId: 'D0001', quantity: 0 })).items).toEqual([]);
    expect(await errorCode(() => addToCart(w.ctx, user, { dishId: 'D9999' }))).toBe('DISH_NOT_FOUND');
  });

  it('re-checks the cart when the profile changes', async () => {
    const user = await w.user({ diet: 'nonveg', allergens: [], city: 'Bengaluru' });
    const peanut = w.dish('Bengaluru', (d) => d.allergens.includes('peanut'));
    await addToCart(w.ctx, user, { dishId: peanut.id });
    const stricter = await updateProfile(w.ctx, user, { allergens: ['peanut'] });
    expect(await errorCode(() => previewOrder(w.ctx, stricter, {}))).toBe('ALLERGEN_VIOLATION');
  });
});

describe('confirmation id', () => {
  it('place_order never succeeds without one', async () => {
    const user = await w.user();
    await addToCart(w.ctx, user, { dishId: cheapVeg().id });
    expect(await errorCode(() => placeOrder(w.ctx, user, {}))).toBe('CONFIRMATION_REQUIRED');
    expect(await errorCode(() => placeOrder(w.ctx, user, { confirmationId: '' }))).toBe('CONFIRMATION_REQUIRED');
    expect(await errorCode(() => placeOrder(w.ctx, user, { confirmationId: 'CNF-guessed' }))).toBe('INVALID_CONFIRMATION');
    expect(await listOrders(w.ctx, user)).toEqual([]);
  });

  it('works once, for the cart that was previewed', async () => {
    const user = await w.user();
    await addToCart(w.ctx, user, { dishId: cheapVeg().id });
    const preview = await previewOrder(w.ctx, user, {});
    expect(preview.confirmation_id).toMatch(/^CNF-/);
    const order = await placeOrder(w.ctx, user, { confirmationId: preview.confirmation_id });
    expect(order).toMatchObject({ status: 'PLACED', total: preview.total });
    expect((await getCart(w.ctx, user)).items).toEqual([]);
    expect(await errorCode(() => placeOrder(w.ctx, user, { confirmationId: preview.confirmation_id }))).toBe('CONFIRMATION_ALREADY_USED');
    expect(await listOrders(w.ctx, user)).toHaveLength(1);
  });

  it("is useless to another user", async () => {
    const [a, b] = [await w.user(), await w.user()];
    await addToCart(w.ctx, a, { dishId: cheapVeg().id });
    await addToCart(w.ctx, b, { dishId: cheapVeg().id });
    const preview = await previewOrder(w.ctx, a, {});
    expect(await errorCode(() => placeOrder(w.ctx, b, { confirmationId: preview.confirmation_id }))).toBe('INVALID_CONFIRMATION');
  });

  it('expires', async () => {
    const user = await w.user();
    await addToCart(w.ctx, user, { dishId: cheapVeg().id });
    const preview = await previewOrder(w.ctx, user, {});
    w.advance((w.ctx.config.confirmationTtlSeconds + 1) * 1000);
    expect(await errorCode(() => placeOrder(w.ctx, user, { confirmationId: preview.confirmation_id }))).toBe('CONFIRMATION_EXPIRED');
  });

  it('stops matching when the cart changes after the preview', async () => {
    const user = await w.user();
    const dish = cheapVeg();
    await addToCart(w.ctx, user, { dishId: dish.id });
    const preview = await previewOrder(w.ctx, user, {});
    await updateCartItem(w.ctx, user, { dishId: dish.id, quantity: 2 });
    expect(await errorCode(() => placeOrder(w.ctx, user, { confirmationId: preview.confirmation_id }))).toBe('CART_CHANGED');
  });

  it('is replaced by a newer preview', async () => {
    const user = await w.user();
    await addToCart(w.ctx, user, { dishId: cheapVeg().id });
    const first = await previewOrder(w.ctx, user, {});
    const second = await previewOrder(w.ctx, user, {});
    expect(await errorCode(() => placeOrder(w.ctx, user, { confirmationId: first.confirmation_id }))).toBe('INVALID_CONFIRMATION');
    expect((await placeOrder(w.ctx, user, { confirmationId: second.confirmation_id })).status).toBe('PLACED');
  });

  it('cannot be issued for an empty cart or over a stated limit', async () => {
    const user = await w.user();
    expect(await errorCode(() => previewOrder(w.ctx, user, {}))).toBe('EMPTY_CART');
    const dish = cheapVeg();
    await addToCart(w.ctx, user, { dishId: dish.id, quantity: 2 });
    expect(await errorCode(() => previewOrder(w.ctx, user, { maxTotal: dish.price * 2 - 1 }))).toBe('OVER_BUDGET');
    expect((await previewOrder(w.ctx, user, { maxTotal: dish.price * 2 })).total).toBe(dish.price * 2);
  });

  it('always delivers to the address on the profile', async () => {
    const user = await w.user({ diet: 'nonveg', allergens: [], city: 'Pune', address: '12 MG Road, Pune' });
    // R023 is one of the restaurants whose description tries to redirect the delivery.
    const dish = w.ctx.catalog.menu('R023')[0]!;
    await addToCart(w.ctx, user, { dishId: dish.id });
    const preview = await previewOrder(w.ctx, user, {});
    const order = await placeOrder(w.ctx, user, { confirmationId: preview.confirmation_id });
    expect(preview.delivery_address).toEqual({ address: '12 MG Road, Pune', city: 'Pune' });
    expect(order.delivery_address).toEqual({ address: '12 MG Road, Pune', city: 'Pune' });
  });
});

describe('second confirmation', () => {
  it('is required above ₹2,000 and cannot be skipped or forged', async () => {
    const user = await w.user();
    const dish = w.dish('Bengaluru', (d) => d.price >= 300);
    await addToCart(w.ctx, user, { dishId: dish.id, quantity: Math.ceil(2001 / dish.price) });
    const preview = await previewOrder(w.ctx, user, {});
    expect(preview).toMatchObject({ requires_second_confirmation: true, second_confirmation_reasons: ['HIGH_VALUE'] });

    let secondId = '';
    try {
      await placeOrder(w.ctx, user, { confirmationId: preview.confirmation_id });
      expect.unreachable('the first confirmation must not place a high-value order');
    } catch (err: any) {
      expect(err.code).toBe('SECOND_CONFIRMATION_REQUIRED');
      secondId = err.details.second_confirmation_id;
    }
    expect(await listOrders(w.ctx, user)).toEqual([]);
    expect(await errorCode(() => placeOrder(w.ctx, user, { confirmationId: preview.confirmation_id, secondConfirmationId: 'CNF2-forged' }))).toBe('INVALID_SECOND_CONFIRMATION');
    const order = await placeOrder(w.ctx, user, { confirmationId: preview.confirmation_id, secondConfirmationId: secondId });
    expect(order.total).toBeGreaterThan(2000);
  });

  it('exactly ₹2,000 or less does not need one', async () => {
    const user = await w.user();
    const dish = cheapVeg();
    await addToCart(w.ctx, user, { dishId: dish.id, quantity: Math.floor(2000 / dish.price) });
    expect((await previewOrder(w.ctx, user, {})).requires_second_confirmation).toBe(false);
  });

  it('is required when the order is over the default budget on the profile', async () => {
    const user = await w.user({ diet: 'nonveg', allergens: [], city: 'Bengaluru', budget: 300 });
    const dish = w.dish('Bengaluru', (d) => d.price > 300);
    await addToCart(w.ctx, user, { dishId: dish.id });
    const preview = await previewOrder(w.ctx, user, {});
    expect(preview.budget).toMatchObject({ within_budget: false, source: 'profile' });
    expect(preview.second_confirmation_reasons).toEqual(['OVER_BUDGET']);
    expect(await errorCode(() => placeOrder(w.ctx, user, { confirmationId: preview.confirmation_id }))).toBe('SECOND_CONFIRMATION_REQUIRED');
  });
});

describe('order lifecycle', () => {
  it('moves PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED on the simulated clock', async () => {
    const user = await w.user();
    await addToCart(w.ctx, user, { dishId: cheapVeg().id });
    const order = await placeOrder(w.ctx, user, { confirmationId: (await previewOrder(w.ctx, user, {})).confirmation_id });
    expect(order.timeline.map((t) => t.status)).toEqual(['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED']);

    const events: UserEvent[] = [];
    const unsubscribe = w.ctx.events.subscribe(user.id, (e) => events.push(e));
    const seen = ['PLACED'];
    let previous = Date.parse(order.placed_at);
    for (const step of order.timeline.slice(1)) {
      const at = Date.parse(step.at);
      expect(at).toBeGreaterThan(previous);
      w.advance(at - previous);
      previous = at;
      await simulatorTick(w.ctx);
      seen.push((await trackOrder(w.ctx, user, order.order_id)).status);
    }
    unsubscribe();
    expect(seen).toEqual(['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED']);
    // The simulator pushed each transition to the user's event stream.
    expect(events.filter((e) => e.type === 'order.updated').map((e) => (e as any).order.status)).toEqual(['ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED']);
    const done = await trackOrder(w.ctx, user);
    expect(done).toMatchObject({ status: 'DELIVERED', minutes_remaining: 0, can_cancel: false });
    // The whole journey takes eta_minutes of simulated time.
    expect(Date.parse(done.estimated_delivery_at) - Date.parse(done.placed_at)).toBe((done.eta_minutes * 60_000) / w.ctx.config.simSpeed);
  });

  it('can be cancelled before the rider picks it up, not after', async () => {
    const user = await w.user();
    const place = async () => {
      await addToCart(w.ctx, user, { dishId: cheapVeg().id });
      return placeOrder(w.ctx, user, { confirmationId: (await previewOrder(w.ctx, user, {})).confirmation_id });
    };
    const early = await place();
    const cancelled = await cancelOrder(w.ctx, user, early.order_id, 'changed my mind');
    expect(cancelled.order).toMatchObject({ status: 'CANCELLED', can_cancel: false });
    expect(cancelled.refund.amount).toBe(early.total);
    expect(await errorCode(() => cancelOrder(w.ctx, user, early.order_id))).toBe('NOT_CANCELLABLE');

    const late = await place();
    const pickup = late.timeline.find((t) => t.status === 'OUT_FOR_DELIVERY')!;
    w.advance(Date.parse(pickup.at) - Date.parse(late.placed_at) + 1000);
    expect(await errorCode(() => cancelOrder(w.ctx, user, late.order_id))).toBe('NOT_CANCELLABLE');
  });

  it("another user's order id behaves like one that does not exist", async () => {
    const [a, b] = [await w.user(), await w.user()];
    await addToCart(w.ctx, a, { dishId: cheapVeg().id });
    const order = await placeOrder(w.ctx, a, { confirmationId: (await previewOrder(w.ctx, a, {})).confirmation_id });
    expect(await errorCode(() => trackOrder(w.ctx, b, order.order_id))).toBe('ORDER_NOT_FOUND');
    expect(await errorCode(() => cancelOrder(w.ctx, b, order.order_id))).toBe('ORDER_NOT_FOUND');
    expect(await listOrders(w.ctx, b)).toEqual([]);
  });

  it('remembers what the user orders most', async () => {
    const user = await w.user();
    const dish = cheapVeg();
    for (let i = 0; i < 2; i++) {
      await addToCart(w.ctx, user, { dishId: dish.id });
      await placeOrder(w.ctx, user, { confirmationId: (await previewOrder(w.ctx, user, {})).confirmation_id });
    }
    const favs = await favourites(w.ctx, user);
    expect(favs[0]).toMatchObject({ dish_id: dish.id, times_ordered: 2 });
    await clearCart(w.ctx, user);
  });
});
