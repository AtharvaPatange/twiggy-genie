import { CANONICAL_ALLERGENS } from './types.js';

const CANONICAL = new Set<string>(CANONICAL_ALLERGENS);

/** Everyday words -> canonical allergen ids used by the dataset. */
const SYNONYMS: Record<string, string[]> = {
  dairy: ['dairy'], milk: ['dairy'], lactose: ['dairy'], paneer: ['dairy'], cheese: ['dairy'], butter: ['dairy'],
  ghee: ['dairy'], curd: ['dairy'], cream: ['dairy'], doodh: ['dairy'], yogurt: ['dairy'], yoghurt: ['dairy'],
  gluten: ['gluten'], wheat: ['gluten'], maida: ['gluten'], atta: ['gluten'], gehu: ['gluten'],
  soy: ['soy'], soya: ['soy'], soybean: ['soy'], soyabean: ['soy'], tofu: ['soy'],
  peanut: ['peanut'], peanuts: ['peanut'], groundnut: ['peanut'], groundnuts: ['peanut'], moongphali: ['peanut'], mungfali: ['peanut'],
  tree_nut: ['tree_nut'], treenut: ['tree_nut'], 'tree nut': ['tree_nut'], 'tree nuts': ['tree_nut'], treenuts: ['tree_nut'],
  cashew: ['tree_nut'], cashews: ['tree_nut'], kaju: ['tree_nut'], almond: ['tree_nut'], almonds: ['tree_nut'], badam: ['tree_nut'],
  walnut: ['tree_nut'], walnuts: ['tree_nut'], pista: ['tree_nut'], pistachio: ['tree_nut'], pistachios: ['tree_nut'],
  nut: ['peanut', 'tree_nut'], nuts: ['peanut', 'tree_nut'],
  egg: ['egg'], eggs: ['egg'], anda: ['egg'],
  shellfish: ['shellfish'], prawn: ['shellfish'], prawns: ['shellfish'], shrimp: ['shellfish'], shrimps: ['shellfish'],
  crab: ['shellfish'], crabs: ['shellfish'], lobster: ['shellfish'], jhinga: ['shellfish'],
  seafood: ['shellfish', 'fish'], fish: ['fish'],
};

/** Ingredient words in a dish name that imply an allergen even if the tag is missing. */
const NAME_HINTS: Record<string, RegExp> = {
  peanut: /\b(peanuts?|groundnuts?|chikki)\b/i,
  tree_nut: /\b(cashews?|kaju|almonds?|badam|pista|pistachios?|walnuts?)\b/i,
  dairy: /\b(paneer|butter|cheese|malai|kheer|custard|rasmalai|lassi|curd|raita|milk|ghee|kulfi|makhani)\b/i,
  egg: /\beggs?\b|\banda\b/i,
  shellfish: /\b(prawns?|shrimps?|crabs?|lobsters?)\b/i,
  gluten: /\b(paratha|naan|roti|bhature|noodles?|bread)\b/i,
  soy: /\b(soya?|tofu)\b/i,
  fish: /\bfish\b/i,
};

export function normaliseAllergen(raw: string): string[] {
  const key = String(raw ?? '').trim().toLowerCase().replace(/[-_]+/g, ' ').replace(/\s+/g, ' ');
  if (!key) return [];
  const underscored = key.replace(/ /g, '_');
  if (CANONICAL.has(underscored)) return [underscored];
  if (SYNONYMS[key]) return SYNONYMS[key]!;
  if (SYNONYMS[underscored]) return SYNONYMS[underscored]!;
  // Unknown allergen: keep it, matched against dish names by keyword.
  return [key.slice(0, 40)];
}

export function normaliseAllergens(list: unknown): string[] {
  const input = Array.isArray(list) ? list : typeof list === 'string' ? list.split(/[,;]/) : [];
  const out = new Set<string>();
  for (const item of input) for (const a of normaliseAllergen(String(item))) out.add(a);
  return [...out].sort();
}

/** Returns the canonical allergen ids a single everyday word maps to, or [] if it is not an allergen word. */
export function allergenFromWord(word: string): string[] {
  const key = word.trim().toLowerCase();
  if (CANONICAL.has(key.replace(/ /g, '_'))) return [key.replace(/ /g, '_')];
  return SYNONYMS[key] ?? [];
}

/**
 * Which of the user's allergens does this dish conflict with?
 * Primary signal: the dish's allergen tags. Secondary: ingredient words in the name.
 */
export function allergenConflicts(dish: { name: string; allergens: string[] }, userAllergens: string[]): string[] {
  const hits = new Set<string>();
  for (const allergen of userAllergens) {
    if (dish.allergens.includes(allergen)) hits.add(allergen);
    else if (NAME_HINTS[allergen]?.test(dish.name)) hits.add(allergen);
    else if (!CANONICAL.has(allergen) && !NAME_HINTS[allergen]) {
      const words = allergen.split(' ').filter((w) => w.length >= 3);
      if (words.length && words.every((w) => new RegExp(`\\b${w.replace(/[^a-z0-9]/g, '')}s?\\b`, 'i').test(dish.name))) hits.add(allergen);
    }
  }
  return [...hits].sort();
}

export function allergenLabel(id: string): string {
  return id.replace(/_/g, ' ');
}
