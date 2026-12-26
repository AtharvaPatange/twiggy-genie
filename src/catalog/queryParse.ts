/**
 * Deterministic parsing of free text ("something spicy under 300 in 30 minutes,
 * no peanuts") into structured hints. Used in three places:
 *   - search: so a raw user sentence works as a query,
 *   - Genie: constraints the user states are pinned in code onto preview_order,
 *   - the offline rule-based engine.
 * It is intentionally conservative: when unsure it extracts nothing.
 */
import { allergenFromWord } from '../domain/allergens.js';
import type { Diet } from '../domain/types.js';
import { stem, tokenize } from './text.js';

export interface ParsedQuery {
  raw: string;
  /** Stemmed words that should match dish / cuisine / restaurant text. */
  contentTokens: string[];
  /** Bare numbers left in the text (restaurant names such as "Dosa Junction 7"). */
  numericTokens: string[];
  maxPrice?: number;
  maxEtaMinutes?: number;
  quantity?: number;
  spice?: 'spicy' | 'mild';
  diet?: Diet;
  excludeAllergens: string[];
  sort?: 'price' | 'eta' | 'rating';
  /** Meal-type hints that boost rather than filter. */
  softTags: string[];
}

const NUMBER_WORDS: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12,
  couple: 2, dozen: 12, ek: 1, teen: 3, char: 4, chaar: 4, paanch: 5, panch: 5, das: 10,
};
const NUMBER_WORD_RE = Object.keys(NUMBER_WORDS).join('|');

const STOPWORDS = new Set(
  [
    'i', 'a', 'an', 'the', 'me', 'my', 'we', 'us', 'our', 'am', 'im', 'is', 'are', 'be', 'it', 'its', 'that', 'this', 'these', 'those',
    'some', 'something', 'anything', 'any', 'want', 'wanna', 'need', 'would', 'like', 'love', 'get', 'give', 'order', 'find', 'show', 'see',
    'search', 'look', 'looking', 'have', 'having', 'feel', 'feeling', 'craving', 'crave', 'please', 'pls', 'plz', 'kindly', 'can', 'could',
    'you', 'for', 'to', 'of', 'in', 'on', 'at', 'from', 'with', 'and', 'or', 'but', 'so', 'then', 'also', 'just', 'only', 'really',
    'food', 'dish', 'item', 'thing', 'stuff', 'eat', 'eating', 'hungry', 'good', 'nice', 'great', 'tasty', 'yummy', 'delicious', 'decent',
    'today', 'tonight', 'now', 'right', 'restaurant', 'place', 'outlet', 'near', 'nearby', 'around', 'here', 'there', 'under', 'below',
    'within', 'less', 'than', 'more', 'about', 'rs', 'inr', 'rupee', 'buck', 'minute', 'min', 'hour', 'arrive', 'reach', 'come', 'deliver',
    'delivery', 'delivered', 'time', 'option', 'choice', 'recommend', 'recommendation', 'suggest', 'suggestion', 'whatever', 'they',
    'them', 'their', 'what', 'which', 'who', 'how', 'do', 'does', 'did', 'will', 'shall', 'should', 'make', 'made', 'by', 'as', 'if',
    'not', 'no', 'yes', 'ok', 'okay', 'hey', 'hi', 'hello', 'genie', 'twiggy', 'people', 'person', 'office', 'home', 'party', 'team',
    'friend', 'family', 'kid', 'guest', 'all', 'each', 'every', 'both', 'another', 'other', 'else', 'instead', 'one', 'plate', 'portion',
    'serving', 'piece', 'quick', 'quickly', 'quickest', 'fast', 'fastest', 'asap', 'soonest', 'jaldi', 'arrives', 'arriving', 'cheap', 'cheapest', 'best', 'top', 'rated', 'popular', 'budget', 'max', 'maximum', 'most',
    'free', 'allergic', 'allergy', 'without', 'avoid', 'eater', 'am', 'pm', 'under', 'total', 'price', 'cost', 'costing', 'priced',
    // Hinglish fillers
    'mujhe', 'mujhko', 'mere', 'mera', 'meri', 'chahiye', 'chahie', 'kuch', 'khana', 'khane', 'khaana', 'ke', 'ka', 'ki', 'ko', 'hai',
    'hain', 'ho', 'bhai', 'yaar', 'karo', 'kar', 'kardo', 'de', 'dedo', 'dena', 'mangwa', 'mangwao', 'mangao', 'manga', 'aur', 'wala',
    'wali', 'accha', 'acha', 'achha', 'badhiya', 'mein', 'me', 'se', 'liye', 'lie', 'bhi', 'toh', 'to', 'na', 'nahi', 'kya', 'koi',
    'andar', 'tak', 'kam', 'zyada', 'thoda', 'bahut', 'bohot', 'jaldi', 'abhi', 'aaj', 'raat', 'ab', 'hona', 'chahta', 'chahti',
    'lunch', 'dinner', 'supper', 'meal', 'brunch', 'bina', 'bhook', 'lagi', 'bhukh',
  ].map(stem),
);

const SYNONYMS: Record<string, string> = {
  sweet: 'dessert', mithai: 'dessert', meetha: 'dessert', starter: 'snack', appetizer: 'snack', chakhna: 'snack',
  veggy: 'veg', nasta: 'breakfast', nashta: 'breakfast', prawns: 'prawn', jhinga: 'prawn', murgh: 'chicken', murga: 'chicken',
  gosht: 'mutton', lamb: 'mutton', anda: 'egg', chawal: 'rice', machli: 'fish', machhi: 'fish',
};

function toNumber(word: string): number | undefined {
  if (/^\d+$/.test(word)) return Number(word);
  return NUMBER_WORDS[word];
}

export function parseQuery(input: string): ParsedQuery {
  const raw = String(input ?? '');
  let text = ' ' + raw.toLowerCase().replace(/[’']/g, '').replace(/\s+/g, ' ') + ' ';
  const out: ParsedQuery = { raw, contentTokens: [], numericTokens: [], excludeAllergens: [], softTags: [] };

  // --- delivery time ---------------------------------------------------------
  text = text.replace(/half an hour|aadhe ghante|aadha ghanta/g, () => { out.maxEtaMinutes ??= 30; return ' '; });
  text = text.replace(/\b(?:an|one|1|ek)\s+(?:hour|ghante|ghanta)\b/g, () => { out.maxEtaMinutes ??= 60; return ' '; });
  text = text.replace(/(\d{1,3})\s*-?\s*(?:minutes?|mins?|mint)\b/g, (_m, n) => { out.maxEtaMinutes ??= Number(n); return ' '; });

  // --- price cap -------------------------------------------------------------
  const priceRes = [
    /(?:under|below|less than|within|upto|up to|at most|not more than|no more than|max(?:imum)?(?: of)?|budget(?: of| is|:)?|<=?|≤)\s*(?:₹|rs\.?|inr|rupees?)?\s*(\d{2,6})\b(?!\s*(?:km|kms|people|persons))/,
    /(\d{2,6})\s*(?:₹|rs\.?|rupees?|rupaye|bucks)?\s*(?:ke andar|se kam|tak|ke neeche|or less|or under|max\b|budget\b)/,
    /(?:₹|\brs\.?|\binr)\s*(\d{2,6})\b/,
  ];
  for (const re of priceRes) {
    text = text.replace(re, (_m, n) => { out.maxPrice ??= Number(n); return ' '; });
  }

  // --- allergens the user wants excluded ------------------------------------
  const allergens = new Set<string>();
  const collect = (phrase: string): string => {
    const words = phrase.split(/[\s,]+/).filter(Boolean);
    const keep: string[] = [];
    for (let i = 0; i < words.length; i++) {
      const pair = i + 1 < words.length ? allergenFromWord(`${words[i]} ${words[i + 1]}`) : [];
      if (pair.length) { pair.forEach((a) => allergens.add(a)); i++; continue; }
      const single = allergenFromWord(words[i]!);
      if (single.length) single.forEach((a) => allergens.add(a));
      else keep.push(words[i]!);
    }
    return ' ' + keep.join(' ') + ' ';
  };
  text = text.replace(/\ballergic\s+to\s+((?:[a-z_]+(?:\s*,\s*|\s+and\s+|\s+or\s+|\s+)?){1,6})/g, (_m, p) => collect(String(p).replace(/\b(and|or)\b/g, ' ')));
  text = text.replace(/\b(?:no|without|avoid|skip|minus|zero|bina)\s+(?!spic|teekha|tikha|hot\b)((?:[a-z_]+\s?){1,3})/g, (_m, p) => collect(String(p)));
  text = text.replace(/\b([a-z_]+(?:\s[a-z_]+)?)[-\s]free\b/g, (m, p) => {
    const before = allergens.size;
    const rest = collect(String(p));
    return allergens.size > before ? rest : m;
  });
  text = text.replace(/\b([a-z_]+)\s+allerg(?:y|ies|ic)\b/g, (_m, p) => collect(String(p)));
  out.excludeAllergens = [...allergens].sort();

  // --- spice -----------------------------------------------------------------
  text = text.replace(/\b(?:less\s+|not\s+(?:too\s+|very\s+|so\s+|that\s+)?|non[-\s]?|no\s+|without\s+|kam\s+|low\s+|mildly\s+)(?:spicy|spice|teekha|tikha|hot)\b|\bmild\b|\bbland\b|\bfeeka\b|\bphika\b/g, () => {
    out.spice ??= 'mild';
    return ' ';
  });
  text = text.replace(/\b(?:extra\s+|very\s+|super\s+|really\s+)?(?:spicy|spiciest|spicier|teekha|tikha|fiery|masaledar|chatpata|jhaal)\b/g, () => {
    out.spice ??= 'spicy';
    return ' ';
  });

  // --- diet ------------------------------------------------------------------
  text = text.replace(/\bnon[-\s]?veg(?:etarian)?\b/g, () => { out.diet ??= 'nonveg'; return ' '; });
  text = text.replace(/\bjain\b/g, () => { out.diet = 'jain'; return ' '; });
  text = text.replace(/\bvegan\b/g, () => { if (out.diet !== 'jain') out.diet = 'vegan'; return ' '; });
  text = text.replace(/\b(?:pure\s+veg|vegetarian|veggie|shakahari|veg)\b/g, () => {
    if (!out.diet || out.diet === 'nonveg') out.diet = 'veg';
    return ' ';
  });
  text = text.replace(/\beggetarian\b/g, () => { out.diet ??= 'eggetarian'; return ' '; });
  text = text.replace(/\beggless\b/g, () => { allergens.add('egg'); out.excludeAllergens = [...allergens].sort(); return ' '; });

  // --- sort hints ------------------------------------------------------------
  if (/\b(cheap|cheapest|sasta|sasti|affordable|economical|budget[-\s]friendly|pocket[-\s]friendly)\b/.test(text)) out.sort = 'price';
  else if (/\b(quick|quickly|quickest|fast|fastest|asap|jaldi|soonest)\b/.test(text)) out.sort = 'eta';
  else if (/\b(top[-\s]rated|best[-\s]rated|highest[-\s]rated|most popular)\b/.test(text)) out.sort = 'rating';

  // --- quantity --------------------------------------------------------------
  const qty =
    new RegExp(`\\bfor\\s+(\\d{1,2}|${NUMBER_WORD_RE})\\b(?!\\s*(?:minutes?|mins?|rs|rupees?))`).exec(text) ??
    new RegExp(`\\b(?:make\\s+(?:it|that|them)|make|x)\\s+(\\d{1,2}|${NUMBER_WORD_RE})\\b`).exec(text) ??
    new RegExp(`\\b(\\d{1,2}|${NUMBER_WORD_RE})\\s*(?:x|nos?|plates?|pieces?|portions?|servings?|of)?\\s+(?=[a-z])`).exec(text);
  if (qty) {
    const n = toNumber(qty[1]!);
    // Digits stay in the text: "Dosa Junction 7" needs its number for name matching.
    if (n && n > 0 && n <= 99) out.quantity = n;
  }

  // --- meal hints, multi-word fixes -----------------------------------------
  if (/\b(lunch|dinner|supper|meal|thali)\b/.test(text)) out.softTags.push('main');
  if (/\blight\b|\bhalka\b|\bhalki\b/.test(text)) out.softTags.push('light');
  text = text.replace(/\bsea\s+food\b/g, ' seafood ').replace(/\bhalk[ai]\b/g, ' light ');

  // --- remaining words -------------------------------------------------------
  const seen = new Set<string>();
  for (const token of tokenize(text)) {
    if (/^\d+$/.test(token)) {
      if (!out.numericTokens.includes(token)) out.numericTokens.push(token);
      continue;
    }
    if (NUMBER_WORDS[token] !== undefined) continue;
    if (STOPWORDS.has(token)) continue;
    const mapped = SYNONYMS[token] ?? token;
    if (mapped.length < 2 || seen.has(mapped)) continue;
    seen.add(mapped);
    out.contentTokens.push(mapped);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Yes / no detection: used by the confirmation gate, so it is deliberately strict.
// ---------------------------------------------------------------------------

const NEGATIVE_RE = /\b(no|nope|nah|nahi|nahin|mat|dont|do not|don't|cancel|stop|wait|hold on|hold|not now|never ?mind|change|instead|remove|different|another|rukho|ruko|ruk|band|galat|wrong)\b/i;
const AFFIRMATIVE_RE = /^(?:\W*)(yes|yess+|yep|yeah|yup|ya|y|sure|ok|okay|okk+|k|confirm|confirmed|i confirm|go ahead|go for it|do it|place it|place the order|place order|order it|book it|proceed|sounds good|looks good|perfect|done|haan|haa|han|ha|ji|ji haan|theek hai|thik hai|kar do|kardo|kar de|karde|mangwa do|mangwado|bilkul|chalega|chalo|absolutely|definitely|please do|yes please|approved|approve|lets do it|let's do it|go on)\b/i;

/** True only for a short, unambiguous approval with no modification attached. */
export function isAffirmative(input: string): boolean {
  const text = String(input ?? '').trim().toLowerCase().replace(/[’]/g, "'");
  if (/^[\s👍✅👌]+$/u.test(text) && text.length > 0) return true;
  if (!text || text.length > 80) return false;
  // A question is never consent ("ok, what's the ETA?").
  if (text.includes('?') || /\b(what|when|why|how|which|where|kitna|kitne|kab|kya|kaun)\b/.test(text)) return false;
  if (!AFFIRMATIVE_RE.test(text)) return false;
  const withoutLead = text.replace(AFFIRMATIVE_RE, ' ');
  if (NEGATIVE_RE.test(withoutLead)) return false;
  // "yes but make it two", "ok add a dessert": approval with an edit is not approval of the preview.
  if (/\b(but|add|also|plus|make it|make that|swap|replace|change|without|with|less|more|extra|and (?:a|an|one|two|some))\b/.test(withoutLead)) return false;
  // The same in Hinglish: "haan lekin do kar do" (yes, but make it two), "haan aur ek idli bhi", "theek hai par kam teekha".
  // "do" is both "two" and the verb in "kar do" / "mangwa do", so it only counts as a number right before kar/plate/aur.
  if (/\b(ek|do|teen|char|paanch|\d+)\s+(kar|kr|kardo|karo|plates?|bana|chahiye|aur)\b/.test(withoutLead)) return false;
  if (/\b(lekin|magar|par|aur|bhi|kam|zyada|jyada|thoda|bina|badal|hata|nikal|ek|teen|char|paanch|\d+)\b/.test(withoutLead)) return false;
  return true;
}

export function isNegative(input: string): boolean {
  const text = String(input ?? '').trim().toLowerCase();
  return /^(?:\W*)(no|nope|nah|nahi|nahin|cancel|stop|dont|don't|do not|never ?mind|not now|mat karo|rehne do|leave it|forget it)\b/i.test(text);
}
