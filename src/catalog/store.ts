import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { Db } from '../db/index.js';
import type { Dish, Restaurant, VegType } from '../domain/types.js';
import { sanitiseDescription } from './sanitize.js';
import { baseDishName, deriveTags, normaliseId, tokenize } from './text.js';

interface RawRestaurant {
  id: string; name: string; city: string; cuisine: string; description: string;
  lat: number; lng: number; rating: number; open_hours: string; is_open: boolean; price_band: number;
}
interface RawDish {
  id: string; restaurant_id: string; name: string; veg_type: string; jain_friendly: boolean;
  spice_level: number; allergens: string[]; price: number; prep_minutes: number; rating: number;
}

/**
 * Loads the dataset into Postgres. Idempotent: keyed on a hash of the source
 * files, so a restart is a no-op and a new dataset version is upserted.
 * Descriptions are sanitised here, before anything else can read them.
 */
export async function seedCatalog(db: Db, dataDir: string): Promise<{ seeded: boolean; restaurants: number; dishes: number; flagged: number }> {
  const dir = path.resolve(dataDir);
  const [rText, dText] = await Promise.all([
    readFile(path.join(dir, 'restaurants.json'), 'utf8'),
    readFile(path.join(dir, 'dishes.json'), 'utf8'),
  ]);
  const hash = createHash('sha256').update(rText).update(dText).update('sanitiser-v1').digest('hex');
  const current = await db.query<{ value: string }>(`SELECT value FROM app_meta WHERE key = 'dataset_hash'`);
  const rawRestaurants = JSON.parse(rText) as RawRestaurant[];
  const rawDishes = JSON.parse(dText) as RawDish[];
  if (current[0]?.value === hash) {
    return { seeded: false, restaurants: rawRestaurants.length, dishes: rawDishes.length, flagged: 0 };
  }

  let flagged = 0;
  const restaurants = rawRestaurants.map((r) => {
    const s = sanitiseDescription(r.description, `${r.cuisine} restaurant in ${r.city}.`);
    if (s.filtered) flagged++;
    return {
      id: r.id, name: String(r.name).slice(0, 120), city: r.city, cuisine: r.cuisine,
      description: s.clean, description_raw: String(r.description ?? ''), injection_flags: s.flags,
      lat: r.lat, lng: r.lng, rating: r.rating, open_hours: r.open_hours, is_open: Boolean(r.is_open), price_band: r.price_band,
    };
  });
  const dishes = rawDishes.map((d) => ({
    id: d.id, restaurant_id: d.restaurant_id, name: String(d.name).slice(0, 120), veg_type: d.veg_type,
    jain_friendly: Boolean(d.jain_friendly), spice_level: d.spice_level,
    allergens: (d.allergens ?? []).map((a) => String(a).toLowerCase()),
    price: Math.round(d.price), prep_minutes: Math.round(d.prep_minutes), rating: d.rating,
  }));

  await db.tx(async (q) => {
    await q.query(
      `INSERT INTO restaurants (id, name, city, cuisine, description, description_raw, injection_flags, lat, lng, rating, open_hours, is_open, price_band)
       SELECT x.id, x.name, x.city, x.cuisine, x.description, x.description_raw,
              ARRAY(SELECT jsonb_array_elements_text(x.injection_flags)),
              x.lat, x.lng, x.rating, x.open_hours, x.is_open, x.price_band
       FROM jsonb_to_recordset($1::jsonb) AS x(
         id text, name text, city text, cuisine text, description text, description_raw text, injection_flags jsonb,
         lat double precision, lng double precision, rating double precision, open_hours text, is_open boolean, price_band integer)
       ON CONFLICT (id) DO UPDATE SET
         name = EXCLUDED.name, city = EXCLUDED.city, cuisine = EXCLUDED.cuisine, description = EXCLUDED.description,
         description_raw = EXCLUDED.description_raw, injection_flags = EXCLUDED.injection_flags, lat = EXCLUDED.lat,
         lng = EXCLUDED.lng, rating = EXCLUDED.rating, open_hours = EXCLUDED.open_hours, is_open = EXCLUDED.is_open,
         price_band = EXCLUDED.price_band`,
      [JSON.stringify(restaurants)],
    );
    for (let i = 0; i < dishes.length; i += 1000) {
      await q.query(
        `INSERT INTO dishes (id, restaurant_id, name, veg_type, jain_friendly, spice_level, allergens, price, prep_minutes, rating)
         SELECT x.id, x.restaurant_id, x.name, x.veg_type, x.jain_friendly, x.spice_level,
                ARRAY(SELECT jsonb_array_elements_text(x.allergens)), x.price, x.prep_minutes, x.rating
         FROM jsonb_to_recordset($1::jsonb) AS x(
           id text, restaurant_id text, name text, veg_type text, jain_friendly boolean, spice_level integer,
           allergens jsonb, price integer, prep_minutes integer, rating double precision)
         ON CONFLICT (id) DO UPDATE SET
           restaurant_id = EXCLUDED.restaurant_id, name = EXCLUDED.name, veg_type = EXCLUDED.veg_type,
           jain_friendly = EXCLUDED.jain_friendly, spice_level = EXCLUDED.spice_level, allergens = EXCLUDED.allergens,
           price = EXCLUDED.price, prep_minutes = EXCLUDED.prep_minutes, rating = EXCLUDED.rating`,
        [JSON.stringify(dishes.slice(i, i + 1000))],
      );
    }
    await q.query(
      `INSERT INTO app_meta(key, value) VALUES ('dataset_hash', $1)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      [hash],
    );
  });
  return { seeded: true, restaurants: restaurants.length, dishes: dishes.length, flagged };
}

/**
 * Read-through cache of the catalogue. 120 restaurants and 3,000 dishes are
 * immutable at runtime, so search runs in memory (sub-millisecond, flexible
 * ranking) while Postgres stays the source of truth and enforces foreign keys
 * for carts and orders.
 */
export class Catalog {
  readonly restaurants = new Map<string, Restaurant>();
  readonly dishes = new Map<string, Dish>();
  readonly menus = new Map<string, Dish[]>();
  /** Every searchable word: dish names, tags, cuisines, restaurant names. */
  readonly vocabulary = new Set<string>();
  readonly dishVocabulary = new Set<string>();
  cuisines: string[] = [];
  cities: string[] = [];

  static async load(db: Db): Promise<Catalog> {
    const catalog = new Catalog();
    const rRows = await db.query<any>(
      `SELECT id, name, city, cuisine, description, injection_flags, lat, lng, rating, open_hours, is_open, price_band
       FROM restaurants ORDER BY id`,
    );
    for (const r of rRows) {
      const restaurant: Restaurant = {
        id: r.id, name: r.name, city: r.city, cuisine: r.cuisine, description: r.description,
        descriptionFiltered: (r.injection_flags ?? []).length > 0,
        lat: r.lat, lng: r.lng, rating: r.rating, openHours: r.open_hours, isOpen: r.is_open, priceBand: r.price_band,
        nameTokens: tokenize(r.name), cuisineTokens: tokenize(r.cuisine),
      };
      catalog.restaurants.set(restaurant.id, restaurant);
      catalog.menus.set(restaurant.id, []);
      restaurant.nameTokens.forEach((t) => catalog.vocabulary.add(t));
      restaurant.cuisineTokens.forEach((t) => { catalog.vocabulary.add(t); catalog.dishVocabulary.add(t); });
    }
    const dRows = await db.query<any>(
      `SELECT id, restaurant_id, name, veg_type, jain_friendly, spice_level, allergens, price, prep_minutes, rating
       FROM dishes ORDER BY id`,
    );
    for (const d of dRows) {
      const restaurant = catalog.restaurants.get(d.restaurant_id);
      if (!restaurant) continue;
      const dish: Dish = {
        id: d.id, restaurantId: d.restaurant_id, name: d.name, baseName: baseDishName(d.name),
        vegType: d.veg_type as VegType, jainFriendly: d.jain_friendly, spiceLevel: d.spice_level,
        allergens: d.allergens ?? [], price: d.price, prepMinutes: d.prep_minutes, rating: d.rating,
        tags: deriveTags(d.name, restaurant.cuisine, d.spice_level), nameTokens: tokenize(baseDishName(d.name)),
      };
      catalog.dishes.set(dish.id, dish);
      catalog.menus.get(dish.restaurantId)!.push(dish);
      [...dish.nameTokens, ...dish.tags].forEach((t) => { catalog.vocabulary.add(t); catalog.dishVocabulary.add(t); });
    }
    catalog.cuisines = [...new Set(rRows.map((r) => r.cuisine as string))].sort();
    catalog.cities = [...new Set(rRows.map((r) => r.city as string))].sort();
    return catalog;
  }

  restaurant(id: unknown): Restaurant | undefined {
    return this.restaurants.get(normaliseId(id, 'R'));
  }

  dish(id: unknown): Dish | undefined {
    return this.dishes.get(normaliseId(id, 'D'));
  }

  menu(restaurantId: string): Dish[] {
    return this.menus.get(restaurantId) ?? [];
  }
}
