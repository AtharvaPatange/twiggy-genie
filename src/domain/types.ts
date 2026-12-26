export const DIETS = ['veg', 'jain', 'eggetarian', 'nonveg', 'vegan'] as const;
export type Diet = (typeof DIETS)[number];

export const CANONICAL_ALLERGENS = ['dairy', 'gluten', 'soy', 'peanut', 'tree_nut', 'egg', 'shellfish'] as const;

export type VegType = 'veg' | 'egg' | 'nonveg';

export const ORDER_STATUSES = ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED', 'CANCELLED'] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

export interface Restaurant {
  id: string;
  name: string;
  city: string;
  cuisine: string;
  /** Sanitised description: instruction-like text has been removed. */
  description: string;
  /** True when the sanitiser removed something from the raw description. */
  descriptionFiltered: boolean;
  lat: number;
  lng: number;
  rating: number;
  openHours: string;
  isOpen: boolean;
  priceBand: number;
  nameTokens: string[];
  cuisineTokens: string[];
}

export interface Dish {
  id: string;
  restaurantId: string;
  name: string;
  /** Name without the "(Combo|Large|Regular|Special)" variant suffix. */
  baseName: string;
  vegType: VegType;
  jainFriendly: boolean;
  spiceLevel: number;
  allergens: string[];
  price: number;
  prepMinutes: number;
  rating: number;
  /** Derived search tags: dessert, main, snack, breakfast, light, rice ... */
  tags: string[];
  nameTokens: string[];
}

export interface User {
  id: string;
  email: string;
  name: string;
  diet: Diet;
  /** Normalised allergens (canonical ids, or lower-cased free text). */
  allergens: string[];
  /** Default budget per order in rupees; null = none set. */
  budget: number | null;
  city: string;
  address: string;
  lat: number;
  lng: number;
  isEval: boolean;
  createdAt: Date;
}

/** Extra, per-request constraints. They can only tighten the profile. */
export interface RequestConstraints {
  diet?: Diet;
  vegOnly?: boolean;
  excludeAllergens?: string[];
  maxTotal?: number;
}
