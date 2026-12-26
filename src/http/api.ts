/**
 * The Twiggy Commerce REST API. Thin by design: validate input, call the
 * domain layer, shape the response. The same domain functions back the MCP
 * tools, so both surfaces enforce identical rules.
 */
import { Router } from 'express';
import { z } from 'zod';
import { openCuisines, type Genie } from '../agent/genie.js';
import { mealTime, starterSuggestions, weatherHeadline } from '../agent/prompts.js';
import {
  createEvalUser, createUser, issueToken, listTokens, login, profilePatchSchema, publicUser, revokeToken, signupSchema, updateProfile,
} from '../auth/service.js';
import { CITIES } from '../catalog/geo.js';
import { getMenu, hasOrderableMatch, restaurantCard, searchRestaurants } from '../catalog/search.js';
import { addToCart, clearCart, getCart, updateCartItem } from '../commerce/cart.js';
import { cancelOrder, favourites, listOrders, placeOrder, previewOrder, trackOrder } from '../commerce/orders.js';
import { getShare, groupView, guestAdd, startShare, stopShare } from '../commerce/share.js';
import type { User } from '../domain/types.js';
import type { AppContext } from '../context.js';
import { AppError } from '../domain/errors.js';
import { CANONICAL_ALLERGENS, DIETS } from '../domain/types.js';
import { authOf, clearSessionCookie, limiter, openSse, parseInput, requireUser, resolveAuth, setSessionCookie } from './middleware.js';

const flag = z.preprocess((v) => (v === 'true' || v === '1' ? true : v === 'false' || v === '0' ? false : v), z.boolean());
const list = z.preprocess((v) => (typeof v === 'string' ? v.split(',').map((s) => s.trim()).filter(Boolean) : v), z.array(z.string().max(60)).max(20));
const num = z.coerce.number();

const searchQuery = z.object({
  query: z.string().max(200).optional(),
  q: z.string().max(200).optional(),
  cuisine: z.string().max(40).optional(),
  veg: flag.optional(),
  veg_only: flag.optional(),
  max_price: num.positive().optional(),
  max_price_band: num.int().min(1).max(4).optional(),
  min_rating: num.min(0).max(5).optional(),
  max_eta: num.positive().optional(),
  max_eta_minutes: num.positive().optional(),
  min_spice: num.int().min(0).max(5).optional(),
  max_spice: num.int().min(0).max(5).optional(),
  exclude_allergens: list.optional(),
  include_closed: flag.optional(),
  sort: z.enum(['relevance', 'rating', 'eta', 'price', 'distance']).optional(),
  limit: num.int().min(1).max(20).optional(),
});

const menuQuery = z.object({
  query: z.string().max(120).optional(),
  veg_only: flag.optional(),
  max_price: num.positive().optional(),
  min_spice: num.int().min(0).max(5).optional(),
  max_spice: num.int().min(0).max(5).optional(),
  only_orderable: flag.optional(),
  sort: z.enum(['menu', 'rating', 'price', 'eta', 'spice']).optional(),
});

const addItemBody = z.object({
  dish_id: z.string().min(1).max(40),
  quantity: z.number().int().min(1).max(50).optional(),
  replace_cart: z.boolean().optional(),
});

const previewBody = z.object({
  max_total: z.number().positive().optional(),
  exclude_allergens: z.array(z.string().max(60)).max(20).optional(),
  veg_only: z.boolean().optional(),
  diet: z.enum(['veg', 'jain', 'eggetarian', 'vegan']).optional(),
});

const placeBody = z.object({
  confirmation_id: z.string().max(120).optional(),
  second_confirmation_id: z.string().max(120).optional(),
});

export function apiRouter(ctx: AppContext, genie: Genie): Router {
  const r = Router();
  const auth = requireUser(ctx);
  const MIN = 60_000;

  const authLimiter = limiter({ windowMs: 15 * MIN, limit: 40, message: 'Too many sign-in attempts. Try again in a few minutes.' });
  const evalLimiter = limiter({ windowMs: MIN, limit: 300 });
  const apiLimiter = limiter({ windowMs: MIN, limit: 600, byUser: true });
  const chatLimiter = limiter({ windowMs: MIN, limit: 30, byUser: true, message: 'Genie is getting a lot of messages. Give it a moment.' });
  const groupLimiter = limiter({ windowMs: MIN, limit: 90 });

  /** Starter ideas for the empty chat: by hour, by what is open in the user's city, and by the weather when known. */
  const ideasFor = async (user: User, waitMs: number) => {
    const weather = await ctx.weather.get(user.city, waitMs);
    return {
      meal_time: mealTime(ctx.now()),
      weather: weather ? { temp_c: weather.temp_c, condition: weather.condition, summary: weather.summary } : null,
      headline: weatherHeadline(weather),
      suggestions: starterSuggestions(ctx.now(), user.diet, openCuisines(ctx, user.city), weather, (text) => hasOrderableMatch(ctx, user, text)),
    };
  };

  // ------------------------------------------------------------------ meta
  r.get('/meta', (_req, res) => {
    res.json({
      name: 'Twiggy',
      cities: CITIES,
      cuisines: ctx.catalog.cuisines,
      diets: DIETS.filter((d) => d !== 'vegan'),
      allergens: CANONICAL_ALLERGENS,
      restaurants: ctx.catalog.restaurants.size,
      dishes: ctx.catalog.dishes.size,
      rules: {
        second_confirmation_above: ctx.config.highValueThreshold,
        confirmation_valid_seconds: ctx.config.confirmationTtlSeconds,
        delivery_fee: 0,
        simulation_speed: ctx.config.simSpeed,
      },
      genie: { provider: ctx.config.llm.provider, model: ctx.config.llm.model, offline: ctx.config.llm.provider === 'offline' },
      mcp_url: `${ctx.config.publicUrl}/mcp`,
    });
  });

  // ------------------------------------------------------------------ auth
  r.post('/auth/signup', authLimiter, async (req, res) => {
    const input = parseInput(signupSchema, req.body);
    const user = await createUser(ctx, input);
    const session = await issueToken(ctx, user.id, 'session', 'web', ctx.config.sessionTtlDays * 86_400_000);
    setSessionCookie(ctx, res, session.token);
    res.status(201).json({ user: publicUser(user) });
  });

  r.post('/auth/login', authLimiter, async (req, res) => {
    const input = parseInput(z.object({ email: z.string().max(254), password: z.string().max(200) }), req.body);
    const user = await login(ctx, input.email, input.password);
    const session = await issueToken(ctx, user.id, 'session', 'web', ctx.config.sessionTtlDays * 86_400_000);
    setSessionCookie(ctx, res, session.token);
    res.json({ user: publicUser(user) });
  });

  r.post('/auth/logout', async (req, res) => {
    const found = await resolveAuth(ctx, req);
    if (found && found.kind === 'session') await revokeToken(ctx, found.user.id, found.tokenId);
    clearSessionCookie(ctx, res);
    res.json({ ok: true });
  });

  /**
   * One-click demo account for the web app: a throwaway user with the chosen
   * profile and a normal session cookie. No password is ever set for it.
   */
  r.post('/auth/demo', authLimiter, async (req, res) => {
    const body = typeof req.body === 'object' && req.body !== null ? (req.body as Record<string, unknown>) : {};
    const user = await createEvalUser(ctx, { budget: 500, ...body, name: typeof body.name === 'string' && body.name.trim() ? body.name : 'Guest' });
    const session = await issueToken(ctx, user.id, 'session', 'web demo', ctx.config.sessionTtlDays * 86_400_000);
    setSessionCookie(ctx, res, session.token);
    res.status(201).json({ user: publicUser(user) });
  });

  /**
   * Contract endpoint used by automated tests: creates a fresh, isolated user
   * with the given profile and returns a bearer token for the API and /mcp.
   */
  r.post('/eval/token', evalLimiter, async (req, res) => {
    const user = await createEvalUser(ctx, req.body);
    const issued = await issueToken(ctx, user.id, 'eval', 'eval', ctx.config.evalTokenTtlHours * 3_600_000);
    res.status(201).json({
      token: issued.token,
      token_type: 'Bearer',
      expires_at: issued.expires_at,
      user: publicUser(user),
      mcp_url: `${ctx.config.publicUrl}/mcp`,
    });
  });

  // --------------------------------------------------------------- profile
  r.get('/me', auth, (_req, res) => {
    res.json({ user: publicUser(authOf(res).user) });
  });

  r.patch('/me', auth, apiLimiter, async (req, res) => {
    const patch = parseInput(profilePatchSchema, req.body);
    const user = await updateProfile(ctx, authOf(res).user, patch);
    // The cart may now hold dishes the new profile forbids; the view flags them and preview/place will refuse.
    res.json({ user: publicUser(user), cart: await getCart(ctx, user) });
  });

  r.get('/tokens', auth, async (_req, res) => {
    res.json({ tokens: await listTokens(ctx, authOf(res).user.id) });
  });

  r.post('/tokens', auth, apiLimiter, async (req, res) => {
    const { label } = parseInput(z.object({ label: z.string().trim().min(1).max(80).default('MCP client') }), req.body);
    const issued = await issueToken(ctx, authOf(res).user.id, 'mcp', label, null);
    res.status(201).json({ id: issued.id, token: issued.token, label, mcp_url: `${ctx.config.publicUrl}/mcp`, note: 'Copy this token now. It is shown once and stored only as a hash.' });
  });

  r.delete('/tokens/:id', auth, async (req, res) => {
    const ok = await revokeToken(ctx, authOf(res).user.id, String(req.params.id));
    if (!ok) throw new AppError('NOT_FOUND', 'No such token.');
    res.json({ ok: true });
  });

  // --------------------------------------------------------------- catalog
  r.get('/restaurants', auth, apiLimiter, (req, res) => {
    const q = parseInput(searchQuery, req.query);
    res.json(
      searchRestaurants(ctx, authOf(res).user, {
        query: q.query ?? q.q, cuisine: q.cuisine, vegOnly: q.veg_only ?? q.veg, maxPrice: q.max_price, maxPriceBand: q.max_price_band,
        minRating: q.min_rating, maxEtaMinutes: q.max_eta_minutes ?? q.max_eta, minSpice: q.min_spice, maxSpice: q.max_spice,
        excludeAllergens: q.exclude_allergens, includeClosed: q.include_closed, sortBy: q.sort, limit: q.limit,
      }),
    );
  });

  r.get('/restaurants/:id', auth, apiLimiter, (req, res) => {
    const restaurant = ctx.catalog.restaurant(req.params.id);
    if (!restaurant) throw new AppError('RESTAURANT_NOT_FOUND', `No restaurant with id "${String(req.params.id)}".`);
    res.json({ restaurant: restaurantCard(ctx, authOf(res).user, restaurant) });
  });

  r.get('/restaurants/:id/menu', auth, apiLimiter, (req, res) => {
    const q = parseInput(menuQuery, req.query);
    res.json(
      getMenu(ctx, authOf(res).user, req.params.id, {
        query: q.query, vegOnly: q.veg_only, maxPrice: q.max_price, minSpice: q.min_spice, maxSpice: q.max_spice, onlyOrderable: q.only_orderable, sortBy: q.sort,
      }),
    );
  });

  // ------------------------------------------------------------------ cart
  r.get('/cart', auth, async (_req, res) => {
    res.json(await getCart(ctx, authOf(res).user));
  });

  r.post('/cart/items', auth, apiLimiter, async (req, res) => {
    const body = parseInput(addItemBody, req.body);
    res.status(201).json(await addToCart(ctx, authOf(res).user, { dishId: body.dish_id, quantity: body.quantity, replaceCart: body.replace_cart }));
  });

  r.patch('/cart/items/:dishId', auth, apiLimiter, async (req, res) => {
    const body = parseInput(z.object({ quantity: z.number().int().min(0).max(50) }), req.body);
    res.json(await updateCartItem(ctx, authOf(res).user, { dishId: req.params.dishId, quantity: body.quantity }));
  });

  r.delete('/cart/items/:dishId', auth, apiLimiter, async (req, res) => {
    res.json(await updateCartItem(ctx, authOf(res).user, { dishId: req.params.dishId, quantity: 0 }));
  });

  r.delete('/cart', auth, apiLimiter, async (_req, res) => {
    res.json(await clearCart(ctx, authOf(res).user));
  });

  // ---------------------------------------------- group orders (share link)
  r.get('/cart/share', auth, async (_req, res) => {
    res.json(await getShare(ctx, authOf(res).user));
  });

  r.post('/cart/share', auth, apiLimiter, async (_req, res) => {
    res.status(201).json({ share: await startShare(ctx, authOf(res).user) });
  });

  r.delete('/cart/share', auth, apiLimiter, async (_req, res) => {
    await stopShare(ctx, authOf(res).user);
    res.json({ share: null });
  });

  // Public on purpose: the code in the link is the credential. Guests can look and add, nothing else.
  r.get('/group/:code', groupLimiter, async (req, res) => {
    res.json(await groupView(ctx, req.params.code));
  });

  r.post('/group/:code/items', groupLimiter, async (req, res) => {
    const body = parseInput(z.object({ name: z.string().max(80), dish_id: z.string().max(20), quantity: z.number().int().min(1).max(10).optional() }), req.body);
    res.status(201).json(await guestAdd(ctx, req.params.code, { name: body.name, dishId: body.dish_id, quantity: body.quantity }));
  });

  // ---------------------------------------------------------------- orders
  r.post('/orders/preview', auth, apiLimiter, async (req, res) => {
    const body = parseInput(previewBody, req.body);
    res.status(201).json(await previewOrder(ctx, authOf(res).user, { maxTotal: body.max_total, excludeAllergens: body.exclude_allergens, vegOnly: body.veg_only, diet: body.diet }));
  });

  r.post('/orders', auth, apiLimiter, async (req, res) => {
    const body = parseInput(placeBody, req.body);
    const order = await placeOrder(ctx, authOf(res).user, { confirmationId: body.confirmation_id, secondConfirmationId: body.second_confirmation_id });
    res.status(201).json(order);
  });

  r.get('/orders', auth, async (req, res) => {
    const { limit } = parseInput(z.object({ limit: num.int().min(1).max(50).optional() }), req.query);
    res.json({ orders: await listOrders(ctx, authOf(res).user, limit ?? 10) });
  });

  r.get('/orders/:id', auth, async (req, res) => {
    res.json(await trackOrder(ctx, authOf(res).user, req.params.id));
  });

  r.post('/orders/:id/cancel', auth, apiLimiter, async (req, res) => {
    const body = parseInput(z.object({ reason: z.string().max(200).optional() }), req.body);
    res.json(await cancelOrder(ctx, authOf(res).user, req.params.id, body.reason));
  });

  r.get('/favourites', auth, async (_req, res) => {
    res.json({ favourites: await favourites(ctx, authOf(res).user) });
  });

  // ------------------------------------------------- live updates (SSE push)
  r.get('/events', auth, async (req, res) => {
    const { user } = authOf(res);
    const sse = openSse(req, res);
    const unsubscribe = ctx.events.subscribe(user.id, (event) => sse.send(event.type, event));
    res.on('close', unsubscribe);
    sse.send('cart.updated', { type: 'cart.updated', cart: await getCart(ctx, user) });
    for (const order of (await listOrders(ctx, user, 3)).filter((o) => o.status !== 'DELIVERED' && o.status !== 'CANCELLED').reverse()) {
      sse.send('order.updated', { type: 'order.updated', order });
    }
  });

  // ------------------------------------------------------------ Genie chat
  r.get('/chat/history', auth, async (_req, res) => {
    const { user } = authOf(res);
    const [items, ideas] = await Promise.all([genie.history(user), ideasFor(user, 1200)]);
    res.json({ items, suggestions: ideas.suggestions, headline: ideas.headline, weather: ideas.weather });
  });

  r.get('/suggestions', auth, async (_req, res) => {
    res.json(await ideasFor(authOf(res).user, 1500));
  });

  r.post('/chat/reset', auth, async (_req, res) => {
    await genie.reset(authOf(res).user);
    res.json({ ok: true });
  });

  r.post('/chat', auth, chatLimiter, async (req, res) => {
    const { message } = parseInput(z.object({ message: z.string().trim().min(1, 'Say something first.').max(2000) }), req.body);
    const { user } = authOf(res);
    const sse = openSse(req, res);
    const abort = new AbortController();
    res.on('close', () => abort.abort());
    try {
      await genie.runTurn(user, message, (event) => sse.send(event.type, event), { signal: abort.signal });
    } catch (err) {
      const e = err instanceof AppError ? err.toJSON() : { code: 'INTERNAL', message: 'Genie hit an unexpected problem. Please try again.' };
      if (!(err instanceof AppError)) console.error('[chat]', err);
      sse.send('error', { type: 'error', ...e });
    } finally {
      sse.close();
    }
  });

  r.use((_req, _res) => {
    throw new AppError('NOT_FOUND', 'No such API endpoint.');
  });

  return r;
}
