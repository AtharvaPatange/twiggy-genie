/**
 * Search and menus. Two rules shape everything here:
 *
 *  1. Safe by default. Discovery (search) only ever surfaces dishes the user can
 *     actually eat and order. Dishes hidden for diet/allergen reasons are counted
 *     and explained, never silently dropped, so an agent can say "prawn curry has
 *     shellfish, here is fish fry instead".
 *  2. ETA = the dish's prep_minutes + distance-based travel from the restaurant
 *     to the user's address.
 */
import type { AppContext } from '../context.js';
import { buildConstraints, checkDish, type Constraints } from '../commerce/guardrails.js';
import { AppError } from '../domain/errors.js';
import { allergenLabel } from '../domain/allergens.js';
import type { Diet, Dish, Restaurant, User } from '../domain/types.js';
import { haversineKm, travelMinutes } from './geo.js';
import { parseQuery } from './queryParse.js';
import { tokenize } from './text.js';

export interface DishCard {
  dish_id: string;
  name: string;
  price: number;
  veg_type: string;
  jain_friendly: boolean;
  spice_level: number;
  allergens: string[];
  prep_minutes: number;
  eta_minutes: number;
  rating: number;
}

export interface MenuDish extends DishCard {
  orderable: boolean;
  blocked_reasons?: string[];
}

export interface RestaurantCard {
  restaurant_id: string;
  name: string;
  cuisine: string;
  city: string;
  rating: number;
  price_band: number;
  is_open: boolean;
  open_hours: string;
  distance_km: number;
  travel_minutes: number;
  description: string;
  description_filtered?: boolean;
}

export interface RestaurantResult extends RestaurantCard {
  /** How this restaurant matched: its name, its dishes, plain browsing, or only loosely. */
  match: 'name' | 'dish' | 'browse' | 'partial' | 'alternative';
  /** Fastest delivery among the matching dishes. */
  eta_minutes: number;
  matching_dish_count: number;
  matching_dishes: DishCard[];
}

export interface SearchInput {
  query?: string;
  cuisine?: string;
  vegOnly?: boolean;
  diet?: Diet;
  maxPrice?: number;
  maxPriceBand?: number;
  minRating?: number;
  maxEtaMinutes?: number;
  minSpice?: number;
  maxSpice?: number;
  excludeAllergens?: string[];
  includeClosed?: boolean;
  sortBy?: 'relevance' | 'rating' | 'eta' | 'price' | 'distance';
  limit?: number;
  dishesPerRestaurant?: number;
}

export interface SearchResult {
  city: string;
  applied_filters: Record<string, unknown>;
  total_restaurants: number;
  restaurants: RestaurantResult[];
  /** Dishes that matched the request but were hidden because of the user's diet or allergens. */
  blocked?: { count: number; reasons: Array<{ reason: string; count: number }>; examples: Array<{ dish: string; restaurant: string; reason: string }> };
  /** Matching restaurants that are closed and cannot take orders. */
  closed_matches?: Array<{ restaurant_id: string; name: string }>;
  /** Safe substitutes offered when everything that matched was blocked. */
  alternatives?: RestaurantResult[];
  /** True when no safe dish fits the price, time and spice limits of the search, so the alternatives do not either. */
  alternatives_outside_limits?: boolean;
  /** Present when safe matches exist but none satisfy the price / ETA / spice filters. */
  near_misses?: { count: number; cheapest_price: number; fastest_eta_minutes: number };
  /** Set when the dish exists on Twiggy but in no restaurant of the user's city. */
  not_in_city?: { served_in: string[] };
  ignored_terms?: string[];
  notes: string[];
}

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));

export function travelFor(ctx: AppContext, user: Pick<User, 'lat' | 'lng'>, restaurant: Restaurant) {
  const km = haversineKm(user, restaurant);
  return { distanceKm: Math.round(km * 10) / 10, travelMin: travelMinutes(km, ctx.config.riderMinPerKm) };
}

export function dishCard(dish: Dish, travelMin: number): DishCard {
  return {
    dish_id: dish.id,
    name: dish.name,
    price: dish.price,
    veg_type: dish.vegType,
    jain_friendly: dish.jainFriendly,
    spice_level: dish.spiceLevel,
    allergens: dish.allergens,
    prep_minutes: dish.prepMinutes,
    eta_minutes: dish.prepMinutes + travelMin,
    rating: dish.rating,
  };
}

export function restaurantCard(ctx: AppContext, user: Pick<User, 'lat' | 'lng'>, r: Restaurant): RestaurantCard {
  const { distanceKm, travelMin } = travelFor(ctx, user, r);
  return {
    restaurant_id: r.id,
    name: r.name,
    cuisine: r.cuisine,
    city: r.city,
    rating: r.rating,
    price_band: r.priceBand,
    is_open: r.isOpen,
    open_hours: r.openHours,
    distance_km: distanceKm,
    travel_minutes: travelMin,
    description: r.description,
    ...(r.descriptionFiltered ? { description_filtered: true } : {}),
  };
}

function violationReason(dish: Dish, constraints: Constraints): string | null {
  const v = checkDish(dish, constraints);
  if (!v.length) return null;
  const first = v[0]!;
  if (first.code === 'ALLERGEN_VIOLATION') return `contains ${first.allergens!.map(allergenLabel).join(', ')}`;
  return `is not ${first.diet === 'veg' ? 'vegetarian' : first.diet === 'jain' ? 'Jain-friendly' : first.diet}`;
}

function dishRelevance(dish: Dish, r: Restaurant, tokens: string[]): number | null {
  let score = 0;
  for (const t of tokens) {
    if (dish.nameTokens.includes(t)) score += 3;
    else if (dish.tags.includes(t)) score += 1.5;
    else if (r.cuisineTokens.includes(t)) score += 1;
    else return null;
  }
  return score;
}

interface Scored {
  dish: Dish;
  rel: number;
}

/** True when this user, in their city, can order something that really matches the text. Used to vet starter suggestions. */
export function hasOrderableMatch(ctx: AppContext, user: User, text: string): boolean {
  const top = searchRestaurants(ctx, user, { query: text, limit: 1 }).restaurants[0];
  return Boolean(top && top.matching_dishes.length > 0 && top.match !== 'partial');
}

export function searchRestaurants(ctx: AppContext, user: User, input: SearchInput = {}): SearchResult {
  const { catalog } = ctx;
  const parsed = parseQuery(input.query ?? '');
  const notes: string[] = [];

  // A cuisine that is not a real cuisine ("dosa") is treated as extra query words.
  let cuisineTokens = input.cuisine ? tokenize(input.cuisine) : [];
  const realCuisine = cuisineTokens.length > 0 && [...catalog.restaurants.values()].some((r) => cuisineTokens.every((t) => r.cuisineTokens.includes(t)));
  const extraTokens = cuisineTokens.length > 0 && !realCuisine ? parseQuery(input.cuisine!).contentTokens : [];
  if (!realCuisine) cuisineTokens = [];

  const maxPrice = input.maxPrice ?? parsed.maxPrice;
  const maxEta = input.maxEtaMinutes ?? parsed.maxEtaMinutes;
  const minSpice = input.minSpice ?? (parsed.spice === 'spicy' ? 3 : undefined);
  const maxSpice = input.maxSpice ?? (parsed.spice === 'mild' ? 2 : undefined);
  const sortBy = input.sortBy ?? parsed.sort ?? 'relevance';
  const limit = clamp(Math.floor(input.limit ?? 5), 1, 20);
  const perRestaurant = clamp(Math.floor(input.dishesPerRestaurant ?? 3), 1, 10);
  const constraints = buildConstraints(user, {
    diet: input.diet ?? parsed.diet,
    vegOnly: input.vegOnly,
    excludeAllergens: [...(input.excludeAllergens ?? []), ...parsed.excludeAllergens],
  });

  const allTokens = [...new Set([...parsed.contentTokens, ...extraTokens])];
  const known = allTokens.filter((t) => catalog.vocabulary.has(t));
  const ignored = allTokens.filter((t) => !catalog.vocabulary.has(t));
  const numeric = parsed.numericTokens;
  const hasQuery = known.length > 0 || allTokens.length > 0;

  const applied_filters: Record<string, unknown> = {
    diet: constraints.diets.length === 1 ? constraints.diets[0] : constraints.diets,
    excluded_allergens: constraints.allergens,
    ...(realCuisine ? { cuisine: input.cuisine } : {}),
    ...(maxPrice !== undefined ? { max_price: maxPrice } : {}),
    ...(maxEta !== undefined ? { max_eta_minutes: maxEta } : {}),
    ...(minSpice !== undefined ? { min_spice: minSpice } : {}),
    ...(maxSpice !== undefined ? { max_spice: maxSpice } : {}),
    ...(input.minRating !== undefined ? { min_rating: input.minRating } : {}),
    ...(input.maxPriceBand !== undefined ? { max_price_band: input.maxPriceBand } : {}),
    open_only: !input.includeClosed,
    sort_by: sortBy,
  };

  const inCity = [...catalog.restaurants.values()].filter((r) => r.city.toLowerCase() === user.city.toLowerCase());
  const base: SearchResult = { city: user.city, applied_filters, total_restaurants: 0, restaurants: [], notes };
  if (ignored.length) base.ignored_terms = ignored;
  if (inCity.length === 0) {
    notes.push(`Twiggy does not deliver in ${user.city} yet. Serviced cities: ${catalog.cities.join(', ')}.`);
    return base;
  }
  if (allTokens.length > 0 && known.length === 0 && numeric.length === 0) {
    notes.push(`Nothing on Twiggy in ${user.city} matches "${ignored.join(' ')}". Try a dish, a cuisine (${catalog.cuisines.join(', ')}) or a restaurant name.`);
    return base;
  }

  /** Set by alternativesFor when no safe dish fits the price, time and spice limits, so the ones offered do not either. */
  let alternativesOutsideLimits = false;
  const OUTSIDE_LIMITS = 'None of the "alternatives" fits the price, time or spice limits of this search: say that plainly before offering them, and do not order one unless the user agrees to go outside the limit.';
  const passesDishFilters = (dish: Dish, travelMin: number) =>
    (maxPrice === undefined || dish.price <= maxPrice) &&
    (maxEta === undefined || dish.prepMinutes + travelMin <= maxEta) &&
    (minSpice === undefined || dish.spiceLevel >= minSpice) &&
    (maxSpice === undefined || dish.spiceLevel <= maxSpice);

  const boost = (dish: Dish) =>
    parsed.softTags.filter((t) => dish.tags.includes(t)).length * 0.5 +
    (parsed.spice === 'spicy' ? dish.spiceLevel * 0.3 : 0) +
    (parsed.spice === 'mild' ? (5 - dish.spiceLevel) * 0.2 : 0);

  const sortDishes = (list: Scored[], travelMin: number) =>
    list.sort((a, b) => {
      if (b.rel !== a.rel) return b.rel - a.rel;
      if (sortBy === 'price') return a.dish.price - b.dish.price || b.dish.rating - a.dish.rating;
      if (sortBy === 'eta') return a.dish.prepMinutes - b.dish.prepMinutes || b.dish.rating - a.dish.rating;
      void travelMin;
      return b.dish.rating - a.dish.rating || a.dish.price - b.dish.price;
    });

  interface Hit {
    r: Restaurant;
    mode: RestaurantResult['match'];
    travelMin: number;
    matches: Scored[];
  }
  const hits: Hit[] = [];
  const closedHits: Restaurant[] = [];
  const blocked: Array<{ dish: Dish; r: Restaurant; reason: string }> = [];
  const filteredOut: Array<{ dish: Dish; travelMin: number }> = [];

  for (const r of inCity) {
    if (cuisineTokens.length && !cuisineTokens.every((t) => r.cuisineTokens.includes(t))) continue;
    if (input.minRating !== undefined && r.rating < input.minRating) continue;
    if (input.maxPriceBand !== undefined && r.priceBand > input.maxPriceBand) continue;

    // Did the user name this restaurant? All of its name words must be in the query, and any number must match.
    let mode: RestaurantResult['match'] = 'browse';
    let dishTokens: string[] = [];
    if (hasQuery || numeric.length) {
      const nameWords = r.nameTokens.filter((t) => !/^\d+$/.test(t));
      const named = nameWords.length > 0 && nameWords.every((t) => known.includes(t)) && (numeric.length === 0 || numeric.some((n) => r.nameTokens.includes(n)));
      if (named) {
        dishTokens = known.filter((t) => !r.nameTokens.includes(t));
        mode = dishTokens.length ? 'dish' : 'name';
      } else if (known.length > 0) {
        dishTokens = known;
        mode = 'dish';
      } else {
        continue; // only numbers / unknown words, and this is not the named restaurant
      }
    }

    const { travelMin } = travelFor(ctx, user, r);
    const matches: Scored[] = [];
    let anyTokenMatch = false;
    for (const dish of catalog.menu(r.id)) {
      const rel = dishRelevance(dish, r, dishTokens);
      if (rel === null) continue;
      anyTokenMatch = true;
      const reason = violationReason(dish, constraints);
      const okFilters = passesDishFilters(dish, travelMin);
      if (reason) {
        if (okFilters && r.isOpen) blocked.push({ dish, r, reason });
        continue;
      }
      if (!okFilters) {
        if (r.isOpen) filteredOut.push({ dish, travelMin });
        continue;
      }
      matches.push({ dish, rel: rel + boost(dish) });
    }
    if (!anyTokenMatch || matches.length === 0) continue;
    if (!r.isOpen && !input.includeClosed) {
      closedHits.push(r);
      continue;
    }
    hits.push({ r, mode, travelMin, matches: sortDishes(matches, travelMin) });
  }

  const toResult = (h: Hit): RestaurantResult => ({
    ...restaurantCard(ctx, user, h.r),
    match: h.mode,
    eta_minutes: Math.min(...h.matches.map((m) => m.dish.prepMinutes)) + h.travelMin,
    matching_dish_count: h.matches.length,
    matching_dishes: h.matches.slice(0, perRestaurant).map((m) => dishCard(m.dish, h.travelMin)),
  });

  const rank = (h: Hit) => {
    const best = h.matches[0]!;
    const minEta = Math.min(...h.matches.map((m) => m.dish.prepMinutes)) + h.travelMin;
    return (h.mode === 'name' ? 100 : 0) + best.rel * 10 + h.r.rating * 2 + best.dish.rating * 0.5 - minEta * 0.05;
  };
  hits.sort((a, b) => {
    const named = Number(b.mode === 'name') - Number(a.mode === 'name');
    if (named) return named;
    switch (sortBy) {
      case 'rating':
        return b.r.rating - a.r.rating || rank(b) - rank(a);
      case 'eta':
        return Math.min(...a.matches.map((m) => m.dish.prepMinutes)) + a.travelMin - (Math.min(...b.matches.map((m) => m.dish.prepMinutes)) + b.travelMin);
      case 'price':
        return Math.min(...a.matches.map((m) => m.dish.price)) - Math.min(...b.matches.map((m) => m.dish.price));
      case 'distance':
        return a.travelMin - b.travelMin;
      default:
        return rank(b) - rank(a);
    }
  });

  base.total_restaurants = hits.length;
  base.restaurants = hits.slice(0, limit).map(toResult);

  if (closedHits.length) {
    base.closed_matches = closedHits.slice(0, 5).map((r) => ({ restaurant_id: r.id, name: r.name }));
    notes.push(`Closed right now and cannot take orders: ${closedHits.slice(0, 5).map((r) => `${r.name} (${r.id})`).join(', ')}.`);
  }

  if (blocked.length) {
    const byReason = new Map<string, number>();
    blocked.forEach((b) => byReason.set(b.reason, (byReason.get(b.reason) ?? 0) + 1));
    const seen = new Set<string>();
    base.blocked = {
      count: blocked.length,
      reasons: [...byReason.entries()].sort((a, b) => b[1] - a[1]).map(([reason, count]) => ({ reason, count })),
      examples: blocked
        .filter((b) => (seen.has(b.dish.baseName) ? false : (seen.add(b.dish.baseName), true)))
        .slice(0, 4)
        .map((b) => ({ dish: b.dish.name, restaurant: b.r.name, reason: b.reason })),
    };
    notes.push(
      `${blocked.length} matching dish${blocked.length === 1 ? ' was' : 'es were'} hidden for the user's safety (${base.blocked.reasons.map((r) => r.reason).join('; ')}). They cannot be ordered.`,
    );
  }

  if (base.restaurants.length === 0) {
    if (filteredOut.length) {
      base.near_misses = {
        count: filteredOut.length,
        cheapest_price: Math.min(...filteredOut.map((f) => f.dish.price)),
        fastest_eta_minutes: Math.min(...filteredOut.map((f) => f.dish.prepMinutes + f.travelMin)),
      };
      notes.push(
        `${filteredOut.length} safe matching dishes exist but none pass the price/ETA/spice filters: cheapest is ₹${base.near_misses.cheapest_price}, fastest arrives in ${base.near_misses.fastest_eta_minutes} min. Relax a filter or tell the user.`,
      );
    }
    if (blocked.length) {
      const alt = alternativesFor(blocked.map((b) => b.dish));
      if (alt.length) {
        base.alternatives = alt;
        notes.push('Nothing that matches is safe for this user. "alternatives" lists the closest safe dishes: offer them, do not order the blocked ones.');
        if (alternativesOutsideLimits) (base.alternatives_outside_limits = true), notes.push(OUTSIDE_LIMITS);
      } else {
        notes.push('Nothing that matches is safe for this user, and there is no close safe substitute. Tell the user and suggest a different dish or cuisine.');
      }
    } else if (!filteredOut.length && !closedHits.length && hasQuery) {
      const asked = (input.query ?? input.cuisine ?? '').trim();
      // Is it a real dish that simply is not served in this city? Say so, rather than a bare "no match".
      const elsewhere = servedElsewhere();
      if (elsewhere.cities.length) {
        base.not_in_city = { served_in: elsewhere.cities };
        notes.push(`Nothing in ${user.city} serves "${known.join(' ')}". It is only on menus in ${elsewhere.cities.join(', ')}, which is too far to deliver from.`);
      }
      const partial = partialMatches();
      const similar = partial.length === 0 && elsewhere.dishes.length ? alternativesFor(elsewhere.dishes) : [];
      if (partial.length) {
        base.restaurants = partial;
        base.total_restaurants = partial.length;
        notes.push(`No exact match for "${asked}" in ${user.city}. These are the closest matches: check with the user before ordering from one.`);
      } else if (similar.length) {
        base.alternatives = similar;
        notes.push(`"alternatives" lists the most similar dishes that ARE available in ${user.city}: offer them and let the user choose.`);
        if (alternativesOutsideLimits) (base.alternatives_outside_limits = true), notes.push(OUTSIDE_LIMITS);
      } else if (!elsewhere.cities.length) {
        notes.push(`No match for "${asked}" in ${user.city}.`);
      }
    } else if (!hasQuery && !filteredOut.length) {
      notes.push('No open restaurant satisfies these filters.');
    }
  }
  return base;

  /** Safe dishes most similar to the blocked ones: same restaurant first, then the same kind of dish city-wide. */
  function alternativesFor(blockedDishes: Dish[]): RestaurantResult[] {
    alternativesOutsideLimits = false;
    const generic = new Set(['main', 'spicy', 'mild']);
    const wantTags = new Set(blockedDishes.flatMap((d) => d.tags).filter((t) => !generic.has(t)));
    const blockedRestaurants = new Set(blockedDishes.map((d) => d.restaurantId));
    const candidates: Hit[] = [];
    for (const r of inCity) {
      if (!r.isOpen) continue;
      const { travelMin } = travelFor(ctx, user, r);
      const scored: Scored[] = [];
      for (const dish of catalog.menu(r.id)) {
        if (violationReason(dish, constraints)) continue;
        if (!passesDishFilters(dish, travelMin)) continue;
        const shared = dish.tags.filter((t) => wantTags.has(t)).length;
        const sameRestaurant = blockedRestaurants.has(r.id) ? 1 : 0;
        if (shared === 0 && !sameRestaurant) continue;
        scored.push({ dish, rel: shared * 2 + sameRestaurant });
      }
      if (scored.length) candidates.push({ r, mode: 'alternative', travelMin, matches: sortDishes(scored, travelMin) });
    }
    // Nothing similar is safe for this user. Still never leave them with a bare "no": offer the best-rated dishes
    // they can order. Ones inside the price, time and spice limits of this search come first; only when there are
    // none are the limits dropped, and then the result says so.
    for (const withinLimits of [true, false]) {
      if (candidates.length > 0) break;
      for (const r of inCity) {
        if (!r.isOpen) continue;
        const { travelMin } = travelFor(ctx, user, r);
        const scored: Scored[] = catalog
          .menu(r.id)
          .filter((dish) => !violationReason(dish, constraints) && (!withinLimits || passesDishFilters(dish, travelMin)))
          .map((dish) => ({ dish, rel: 0 }));
        if (scored.length) candidates.push({ r, mode: 'alternative', travelMin, matches: sortDishes(scored, travelMin) });
      }
      alternativesOutsideLimits = !withinLimits && candidates.length > 0;
    }
    candidates.sort((a, b) => b.matches[0]!.rel - a.matches[0]!.rel || b.r.rating - a.r.rating);
    return candidates.slice(0, 3).map(toResult);
  }

  /** Dishes matching the query in other cities: used to explain that something exists but not here. */
  function servedElsewhere(): { cities: string[]; dishes: Dish[] } {
    if (known.length === 0) return { cities: [], dishes: [] };
    const cities = new Set<string>();
    const dishes: Dish[] = [];
    for (const r of catalog.restaurants.values()) {
      if (r.city.toLowerCase() === user.city.toLowerCase()) continue;
      for (const dish of catalog.menu(r.id)) {
        if (dishRelevance(dish, r, known) === null) continue;
        cities.add(r.city);
        if (dishes.length < 40) dishes.push(dish);
      }
    }
    return { cities: [...cities].sort(), dishes };
  }

  /** Loose matching, used only when nothing matched: closest restaurant names and dishes sharing some words. */
  function partialMatches(): RestaurantResult[] {
    const scoredHits: Array<{ hit: Hit; score: number }> = [];
    for (const r of inCity) {
      if (!r.isOpen && !input.includeClosed) continue;
      const nameScore = known.filter((t) => r.nameTokens.includes(t)).length + numeric.filter((n) => r.nameTokens.includes(n)).length * 3;
      const { travelMin } = travelFor(ctx, user, r);
      const scored: Scored[] = [];
      let dishScore = 0;
      for (const dish of catalog.menu(r.id)) {
        if (violationReason(dish, constraints) || !passesDishFilters(dish, travelMin)) continue;
        const overlap = known.filter((t) => dish.nameTokens.includes(t) || dish.tags.includes(t) || r.cuisineTokens.includes(t)).length;
        dishScore = Math.max(dishScore, overlap);
        if (overlap > 0 || nameScore > 0) scored.push({ dish, rel: overlap });
      }
      const score = Math.max(nameScore, dishScore);
      if (score > 0 && scored.length) scoredHits.push({ hit: { r, mode: 'partial', travelMin, matches: sortDishes(scored, travelMin) }, score });
    }
    scoredHits.sort((a, b) => b.score - a.score || b.hit.r.rating - a.hit.r.rating);
    return scoredHits.slice(0, Math.min(limit, 3)).map((s) => toResult(s.hit));
  }
}

export interface MenuInput {
  query?: string;
  vegOnly?: boolean;
  diet?: Diet;
  maxPrice?: number;
  minSpice?: number;
  maxSpice?: number;
  maxEtaMinutes?: number;
  excludeAllergens?: string[];
  onlyOrderable?: boolean;
  sortBy?: 'menu' | 'rating' | 'price' | 'eta' | 'spice';
}

export interface MenuResult {
  restaurant: RestaurantCard;
  dish_count: number;
  orderable_count: number;
  /** Highest-rated dishes this user can order: a sensible default when they ask "what's good here?". */
  recommended: DishCard[];
  dishes: MenuDish[];
  notes: string[];
}

export function getMenu(ctx: AppContext, user: User, restaurantId: unknown, input: MenuInput = {}): MenuResult {
  const r = ctx.catalog.restaurant(restaurantId);
  if (!r) {
    throw new AppError('RESTAURANT_NOT_FOUND', `No restaurant with id "${String(restaurantId)}".`, {
      hint: 'Restaurant ids look like R001. Use search_restaurants to find one.',
    });
  }
  const parsed = parseQuery(input.query ?? '');
  const tokens = parsed.contentTokens.filter((t) => ctx.catalog.dishVocabulary.has(t) && !r.nameTokens.includes(t));
  const constraints = buildConstraints(user, {
    diet: input.diet ?? parsed.diet,
    vegOnly: input.vegOnly,
    excludeAllergens: [...(input.excludeAllergens ?? []), ...parsed.excludeAllergens],
  });
  const maxPrice = input.maxPrice ?? parsed.maxPrice;
  const maxEta = input.maxEtaMinutes ?? parsed.maxEtaMinutes;
  const minSpice = input.minSpice ?? (parsed.spice === 'spicy' ? 3 : undefined);
  const maxSpice = input.maxSpice ?? (parsed.spice === 'mild' ? 2 : undefined);
  const { distanceKm, travelMin } = travelFor(ctx, user, r);
  const tooFar = ctx.config.maxDeliveryKm > 0 && distanceKm > ctx.config.maxDeliveryKm;
  const notes: string[] = [];

  const all: MenuDish[] = [];
  for (const dish of ctx.catalog.menu(r.id)) {
    if (tokens.length && dishRelevance(dish, r, tokens) === null) continue;
    if (maxPrice !== undefined && dish.price > maxPrice) continue;
    if (maxEta !== undefined && dish.prepMinutes + travelMin > maxEta) continue;
    if (minSpice !== undefined && dish.spiceLevel < minSpice) continue;
    if (maxSpice !== undefined && dish.spiceLevel > maxSpice) continue;
    const reasons = checkDish(dish, constraints).map((v) => v.message);
    if (!r.isOpen) reasons.push('The restaurant is closed.');
    if (tooFar) reasons.push('The restaurant is outside the delivery range.');
    if (reasons.length && input.onlyOrderable) continue;
    all.push({ ...dishCard(dish, travelMin), orderable: reasons.length === 0, ...(reasons.length ? { blocked_reasons: reasons } : {}) });
  }

  const sorters: Record<string, (a: MenuDish, b: MenuDish) => number> = {
    rating: (a, b) => b.rating - a.rating || a.price - b.price,
    price: (a, b) => a.price - b.price || b.rating - a.rating,
    eta: (a, b) => a.eta_minutes - b.eta_minutes || b.rating - a.rating,
    spice: (a, b) => b.spice_level - a.spice_level || b.rating - a.rating,
  };
  const sortKey = input.sortBy ?? parsed.sort ?? 'menu';
  if (sorters[sortKey]) all.sort(sorters[sortKey]!);

  const orderable = all.filter((d) => d.orderable);
  const recommended = [...orderable]
    .sort((a, b) => b.rating - a.rating || a.price - b.price)
    .slice(0, 3)
    .map(({ orderable: _o, blocked_reasons: _b, ...card }) => card);

  if (!r.isOpen) notes.push(`${r.name} is closed right now and cannot take orders.`);
  if (r.city.toLowerCase() !== user.city.toLowerCase()) {
    notes.push(`${r.name} is in ${r.city}, about ${Math.round(distanceKm)} km from the delivery address in ${user.city}: delivery would take roughly ${travelMin} minutes of travel.`);
  }
  const hidden = all.length - orderable.length;
  if (hidden > 0 && r.isOpen) notes.push(`${hidden} dish${hidden === 1 ? '' : 'es'} cannot be ordered by this user (see blocked_reasons). add_to_cart will refuse them.`);
  if (all.length === 0) notes.push('No dish on this menu matches those filters.');

  return {
    restaurant: restaurantCard(ctx, user, r),
    dish_count: all.length,
    orderable_count: orderable.length,
    recommended,
    dishes: all,
    notes,
  };
}
