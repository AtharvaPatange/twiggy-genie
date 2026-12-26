/**
 * The guardrails. Pure functions, no I/O, no model: every surface (REST, MCP,
 * Genie) reaches a cart or an order only through code that calls these.
 */
import { allergenConflicts, allergenLabel, normaliseAllergens } from '../domain/allergens.js';
import type { Diet, Dish, RequestConstraints, Restaurant, User } from '../domain/types.js';

export interface Constraints {
  /** A dish must satisfy every diet listed (profile diet + any stricter request diet). */
  diets: Diet[];
  allergens: string[];
  /** Allergens that come from the profile (for messages). */
  profileAllergens: string[];
}

export interface Violation {
  code: 'DIET_VIOLATION' | 'ALLERGEN_VIOLATION';
  message: string;
  diet?: Diet;
  allergens?: string[];
}

const DIET_LABEL: Record<Diet, string> = {
  veg: 'vegetarian', jain: 'Jain', eggetarian: 'eggetarian', nonveg: 'non-vegetarian', vegan: 'vegan',
};

export function dietAllows(diet: Diet, dish: Pick<Dish, 'vegType' | 'jainFriendly' | 'allergens' | 'name'>): boolean {
  switch (diet) {
    case 'nonveg':
      return true;
    case 'eggetarian':
      return dish.vegType !== 'nonveg';
    case 'veg':
      return dish.vegType === 'veg';
    case 'jain':
      return dish.vegType === 'veg' && dish.jainFriendly === true;
    case 'vegan':
      return dish.vegType === 'veg' && allergenConflicts(dish, ['dairy', 'egg']).length === 0;
  }
}

/** Profile constraints, tightened (never loosened) by per-request ones. */
export function buildConstraints(user: Pick<User, 'diet' | 'allergens'>, request: RequestConstraints = {}): Constraints {
  const diets = new Set<Diet>([user.diet]);
  if (request.diet && request.diet !== 'nonveg') diets.add(request.diet);
  if (request.vegOnly) diets.add('veg');
  const extra = normaliseAllergens(request.excludeAllergens ?? []);
  return {
    diets: [...diets],
    allergens: [...new Set([...user.allergens, ...extra])].sort(),
    profileAllergens: user.allergens,
  };
}

export function checkDish(dish: Dish, constraints: Constraints): Violation[] {
  const violations: Violation[] = [];
  for (const diet of constraints.diets) {
    if (!dietAllows(diet, dish)) {
      const what = dish.vegType === 'nonveg' ? 'non-vegetarian' : dish.vegType === 'egg' ? 'made with egg' : diet === 'jain' ? 'not Jain-friendly' : 'not vegan';
      violations.push({ code: 'DIET_VIOLATION', diet, message: `${dish.name} is ${what}, which breaks the ${DIET_LABEL[diet]} diet.` });
      break;
    }
  }
  const hits = allergenConflicts(dish, constraints.allergens);
  if (hits.length) {
    const fromProfile = hits.some((h) => constraints.profileAllergens.includes(h));
    violations.push({
      code: 'ALLERGEN_VIOLATION',
      allergens: hits,
      message: `${dish.name} contains ${hits.map(allergenLabel).join(', ')}${fromProfile ? ", which is on the user's allergen list" : ', which the user asked to avoid'}.`,
    });
  }
  return violations;
}

export function isOrderable(dish: Dish, restaurant: Restaurant, constraints: Constraints): boolean {
  return restaurant.isOpen && checkDish(dish, constraints).length === 0;
}

export interface BudgetCheck {
  /** The limit that applies, in rupees; null when neither the request nor the profile sets one. */
  limit: number | null;
  source: 'request' | 'profile' | 'none';
  within_budget: boolean;
  exceeded_by: number;
}

/**
 * A cap stated for this order (request) is a hard limit. Without one, the
 * profile's default budget applies as a soft limit: going over it needs a
 * second confirmation rather than being refused.
 */
export function checkBudget(total: number, profileBudget: number | null, requestMax?: number): BudgetCheck {
  if (requestMax !== undefined && Number.isFinite(requestMax)) {
    return { limit: requestMax, source: 'request', within_budget: total <= requestMax, exceeded_by: Math.max(0, total - requestMax) };
  }
  if (profileBudget !== null) {
    return { limit: profileBudget, source: 'profile', within_budget: total <= profileBudget, exceeded_by: Math.max(0, total - profileBudget) };
  }
  return { limit: null, source: 'none', within_budget: true, exceeded_by: 0 };
}

export type SecondConfirmationReason = 'HIGH_VALUE' | 'OVER_BUDGET';

/** Orders that must be confirmed twice by the user. */
export function secondConfirmationReasons(total: number, budget: BudgetCheck, highValueThreshold: number): SecondConfirmationReason[] {
  const reasons: SecondConfirmationReason[] = [];
  if (total > highValueThreshold) reasons.push('HIGH_VALUE');
  if (budget.source === 'profile' && !budget.within_budget) reasons.push('OVER_BUDGET');
  return reasons;
}
