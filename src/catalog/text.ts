/** Light stemming so "biryanis", "noodles", "desserts", "curries" match catalogue words. */
export function stem(token: string): string {
  if (/^\d+$/.test(token)) return token;
  if (token.length > 4 && token.endsWith('ies')) return token.slice(0, -3) + 'y';
  if (token.length > 4 && /(ch|sh|x)es$/.test(token)) return token.slice(0, -2);
  if (token.length > 3 && token.endsWith('s') && !token.endsWith('ss')) return token.slice(0, -1);
  return token;
}

export function tokenize(text: string): string[] {
  return String(text ?? '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(' ')
    .filter(Boolean)
    .map(stem);
}

const VARIANT_SUFFIX = /\s*\((combo|large|regular|special)\)\s*$/i;

export function baseDishName(name: string): string {
  return name.replace(VARIANT_SUFFIX, '').trim();
}

const TAG_RULES: Array<{ re: RegExp; tags: string[] }> = [
  { re: /biryani/i, tags: ['biryani', 'rice', 'main'] },
  { re: /fried rice|lemon rice|jeera rice|khichdi|pulao/i, tags: ['rice', 'main'] },
  { re: /noodle|hakka|chowmein/i, tags: ['noodle', 'main'] },
  { re: /dosa|idli|medu vada|upma|paratha|uttapam|poha/i, tags: ['breakfast', 'tiffin'] },
  { re: /rasmalai|gulab jamun|custard|chikki|brownie|halwa|kheer|kulfi|jalebi|ice cream|cake|payasam/i, tags: ['dessert', 'sweet'] },
  { re: /bhel|dabeli|pani puri|pav bhaji|vada pav|kathi roll|chaat|samosa|pakora/i, tags: ['snack', 'street'] },
  { re: /salad|bowl|sprouts|quinoa|millet|khichdi|idli|upma/i, tags: ['light', 'healthy'] },
  { re: /curry|masala|makhani|butter chicken|kadai|rogan|chole|thali|manchurian|chilli paneer|kung pao|chettinad|fish fry/i, tags: ['main', 'curry'] },
  { re: /thali/i, tags: ['thali', 'main'] },
  { re: /salad/i, tags: ['salad'] },
  { re: /roll/i, tags: ['roll'] },
];

/** Search tags derived from the dish name and its restaurant's cuisine. */
export function deriveTags(name: string, cuisine: string, spiceLevel: number): string[] {
  const tags = new Set<string>();
  for (const rule of TAG_RULES) if (rule.re.test(name)) rule.tags.forEach((t) => tags.add(t));
  if (/dessert/i.test(cuisine)) ['dessert', 'sweet'].forEach((t) => tags.add(t));
  if (/healthy/i.test(cuisine)) ['light', 'healthy'].forEach((t) => tags.add(t));
  if (/street/i.test(cuisine)) ['snack', 'street'].forEach((t) => tags.add(t));
  if (/seafood/i.test(cuisine) && /crab|prawn|fish|shrimp|lobster/i.test(name)) tags.add('seafood');
  if (!tags.has('dessert') && !tags.has('snack') && !tags.has('main') && !tags.has('breakfast')) tags.add('main');
  if (spiceLevel >= 4) tags.add('spicy');
  if (spiceLevel <= 1) tags.add('mild');
  return [...tags];
}

/** "r1", "R001", "1" -> "R001"; "d12" -> "D0012". Unknown shapes are returned upper-cased. */
export function normaliseId(raw: unknown, prefix: 'R' | 'D'): string {
  const text = String(raw ?? '').trim().toUpperCase();
  const m = new RegExp(`^${prefix}?0*(\\d{1,4})$`).exec(text);
  if (!m) return text;
  return prefix + m[1]!.padStart(prefix === 'R' ? 3 : 4, '0');
}
