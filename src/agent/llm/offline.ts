/**
 * The offline engine: a deterministic, rule-based stand-in for an LLM.
 *
 * It exists so the whole product (chat, tool trace, guardrails, evals, tests)
 * runs with no API key and no network, and so the eval harness has an honest
 * zero-cost baseline to compare real models against. It plugs into the same
 * orchestrator through the same LlmClient interface and can only act through
 * the same tools, so every code-level gate applies to it too.
 *
 * It is a small intent classifier plus a per-intent script. It is not smart:
 * anything outside its scripts falls back to a search.
 */
import { parseQuery } from '../../catalog/queryParse.js';
import { tokenize } from '../../catalog/text.js';
import type { ChatMessage, LlmClient, LlmRequest, LlmTurn, Offer, ToolCall, TurnContext } from '../types.js';
import { previewText } from '../wording.js';

interface Step {
  name: string;
  args: Record<string, unknown>;
  ok: boolean;
  data: any;
  error?: { code: string; message: string; hint?: string; details?: any };
}

type Action = { say: string } | { call: string; args: Record<string, unknown> };
const say = (text: string): Action => ({ say: text });
const call = (name: string, args: Record<string, unknown> = {}): Action => ({ call: name, args });

const NUMBER_WORDS: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, ek: 1, do: 2, teen: 3, char: 4, chaar: 4, paanch: 5 };
const NUM = `(\\d{1,2}|${Object.keys(NUMBER_WORDS).join('|')})`;
const toNum = (s: string) => (/^\d+$/.test(s) ? Number(s) : NUMBER_WORDS[s]);

function stepsThisTurn(messages: ChatMessage[]): Step[] {
  let start = messages.length - 1;
  while (start >= 0 && messages[start]!.role !== 'user') start--;
  const calls = new Map<string, ToolCall>();
  const steps: Step[] = [];
  for (const m of messages.slice(start + 1)) {
    if (m.role === 'assistant') m.toolCalls?.forEach((c) => calls.set(c.id, c));
    else if (m.role === 'tool') {
      let data: any = {};
      try {
        data = JSON.parse(m.content);
      } catch {
        /* non-JSON tool output */
      }
      steps.push({ name: m.name, args: calls.get(m.toolCallId)?.args ?? {}, ok: !m.isError, data, ...(m.isError ? { error: data?.error ?? { code: 'ERROR', message: m.content } } : {}) });
    }
  }
  return steps;
}

// ---------------------------------------------------------------------------
// Wording
// ---------------------------------------------------------------------------
function cartText(cart: any): string {
  if (!cart.items?.length) return 'Your cart is empty.';
  const lines = (cart.items as any[]).map((i) => `• ${i.quantity} × ${i.name} — ₹${i.line_total}`);
  return [`Your cart, from ${cart.restaurant.name}:`, ...lines, `Total ₹${cart.total}.`].join('\n');
}

/** Tappable answers for a clarifying question: only cuisines that are actually open in the user's city, best fit for the hour first. */
function mealOptions(ctx: TurnContext): string[] {
  const byHour: Record<string, string[]> = {
    breakfast: ['South Indian', 'Healthy', 'Street Food', 'North Indian'],
    lunch: ['North Indian', 'Biryani', 'South Indian', 'Healthy', 'Chinese'],
    snack: ['Street Food', 'Desserts', 'South Indian', 'Chinese'],
    dinner: ['North Indian', 'Biryani', 'Chinese', 'Seafood', 'South Indian', 'Desserts'],
    'late night': ['Biryani', 'Chinese', 'Desserts', 'Street Food', 'North Indian'],
  };
  const order = byHour[ctx.mealTime] ?? byHour.dinner!;
  const open = order.filter((c) => ctx.cuisines.includes(c));
  const rest = ctx.cuisines.filter((c) => !open.includes(c));
  const picks = [...open, ...rest].slice(0, 3);
  return picks.length ? [...picks, 'Whatever arrives fastest'] : ['Whatever arrives fastest'];
}

/** "Mumbai", "Mumbai and Pune", "Mumbai, Pune and Delhi" */
function listOf(items: string[]): string {
  return items.length <= 1 ? (items[0] ?? '') : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

// ---------------------------------------------------------------------------
// Intent
// ---------------------------------------------------------------------------
type Intent =
  | 'confirm' | 'decline' | 'replace' | 'cancel' | 'track' | 'clear' | 'view' | 'reorder' | 'swap' | 'remove' | 'quantity' | 'addon' | 'pick' | 'checkout' | 'smalltalk'
  | 'order';

/** Words that ask for an addition to the cart rather than naming a dish. */
const ADD_WORDS = ['add', 'also', 'too', 'plus', 'well', 'along'];
const CHEAPER_RE = /\b(cheaper|cheap|sasta|saste|less expensive)\b/;

function quantityChange(text: string): { mode: 'set' | 'add' | 'double'; n: number } | null {
  let m = new RegExp(`\\bmake\\s+(?:it|that|them|this)\\s+${NUM}\\b`).exec(text) ?? new RegExp(`^(?:x\\s*)?${NUM}(?:\\s+(?:please|pls|plates?|portions?|kar do|kardo))?[.! ]*$`).exec(text);
  if (m) return { mode: 'set', n: toNum(m[1]!) ?? 1 };
  m = new RegExp(`\\b${NUM}\\s+(?:more|aur)\\b`).exec(text);
  if (m) return { mode: 'add', n: toNum(m[1]!) ?? 1 };
  if (/\b(another one|ek aur|one more)\b/.test(text)) return { mode: 'add', n: 1 };
  if (/\bdouble (?:it|that|the order)\b/.test(text)) return { mode: 'double', n: 2 };
  return null;
}

const ORDINALS: Array<[RegExp, number]> = [
  [/\b(first|1st|pehla|pehli|option 1|number 1|#1)\b/, 0],
  [/\b(second|2nd|doosra|dusra|option 2|number 2|#2)\b/, 1],
  [/\b(third|3rd|teesra|option 3|number 3|#3)\b/, 2],
];

function pickOffer(ctx: TurnContext, text: string): Offer | null {
  for (const [re, index] of ORDINALS) if (re.test(text) && ctx.offers[index]) return ctx.offers[index]!;
  const words = new Set(tokenize(text));
  if (words.size === 0 || words.size > 8) return null;
  let best: { offer: Offer; score: number } | null = null;
  for (const offer of ctx.offers) {
    const score = [...new Set([...tokenize(offer.name), ...tokenize(offer.restaurant)])].filter((t) => words.has(t) && !/^\d+$/.test(t)).length;
    if (score > 0 && (!best || score > best.score)) best = { offer, score };
  }
  return best?.offer ?? null;
}

function classify(ctx: TurnContext, text: string): Intent {
  const hasCart = ctx.cart.items.length > 0;
  if (ctx.pending && ctx.affirmative) return 'confirm';
  if (ctx.pending && ctx.negative) return 'decline';
  if (hasCart && ctx.replaceOffered && ctx.offers.length) {
    if (ctx.affirmative || /\b(new cart|start (?:over|afresh|a new)|replace (?:it|my cart|the cart))\b/.test(text)) return 'replace';
    if (ctx.negative) return 'decline';
  }
  if (/\bcancel\b/.test(text) && /\b(order|delivery)\b/.test(text)) return 'cancel';
  if (/\b(track|status|where(?:'?s| is)|kahan|kaha|how long|kitna time|kab aayega)\b/.test(text) && /\b(order|food|delivery|rider|it)\b/.test(text)) return 'track';
  if (/\b(clear|empty|khali)\b.*\b(cart|basket)\b/.test(text)) return 'clear';
  if (/\b(cart|basket)\b/.test(text) && /\b(show|view|see|what|whats|what's|dikha)\b/.test(text)) return 'view';
  if (/\b(usual|same as last|last time|last order|re-?order|order again|phir se|dobara|wahi)\b/.test(text)) return 'reorder';
  if (hasCart && /\b(swap|replace|switch|change|instead of|badal)\b/.test(text)) return 'swap';
  if (hasCart && /\b(remove|delete|drop|hata|nikal)\b/.test(text)) return 'remove';
  if (quantityChange(text)) return 'quantity';
  if (hasCart) {
    const p = parseQuery(ctx.userText);
    const dishWords = p.contentTokens.filter((t) => !ADD_WORDS.includes(t) && !CHEAPER_RE.test(t));
    // "something less spicy", "kam teekha wala do", "a cheaper one": no dish named, so it is about what is in the cart.
    if (dishWords.length === 0 && p.maxPrice === undefined && (p.spice !== undefined || CHEAPER_RE.test(text))) return 'swap';
    // "also add a gulab jamun", "aur ek idli bhi": look on the cart's own restaurant menu first.
    if (dishWords.length > 0 && /\b(also|add|too|plus|as well|along with|aur|bhi)\b/.test(text)) return 'addon';
  }
  if (ctx.offers.length && (ctx.affirmative || pickOffer(ctx, text))) return 'pick';
  if (ctx.negative) return 'decline';
  if (hasCart && /\b(checkout|check out|place (?:the |my )?order|order it|order now|that'?s all|thats it|bas itna)\b/.test(text)) return 'checkout';
  if (/^(hi+|hello|hey|namaste|yo|thanks|thank you|thx|shukriya|good (?:morning|evening|afternoon|night))\b[\s!.,a-z]{0,12}$/.test(text) || /\b(help|what can you do)\b/.test(text)) return 'smalltalk';
  return 'order';
}

/** A request with nothing in it to search on: no dish, cuisine, restaurant, taste, diet, price or time. */
function isVague(parsed: ReturnType<typeof parseQuery>): boolean {
  return (
    parsed.contentTokens.length === 0 && parsed.numericTokens.length === 0 && !parsed.diet && !parsed.spice && parsed.softTags.length === 0 &&
    parsed.excludeAllergens.length === 0 && parsed.maxPrice === undefined && parsed.maxEtaMinutes === undefined && !parsed.sort
  );
}

/**
 * Is this message a new request for food that gives nothing to go on ("something nice", "I'm hungry")?
 * The app tells a model so in the context block: whether to ask is the model's call, but spotting the
 * case does not need a model, and a model that guesses here orders a stranger's dinner.
 */
/** Is this message a request to find or order food (and not tracking, cancelling, a cart change or a pick from options)? */
export function isOrderRequest(ctx: TurnContext): boolean {
  return classify(ctx, ctx.userText.toLowerCase().replace(/[’]/g, "'").trim()) === 'order';
}

export function nothingToSearchOn(ctx: TurnContext): boolean {
  // A stray "yes" or "no" is not a request for food: the model deals with those itself.
  if (ctx.answeringClarification || ctx.affirmative || ctx.negative || ctx.cart.items.length > 0 || ctx.pending || ctx.offers.length > 0) return false;
  const text = ctx.userText.toLowerCase().replace(/[’]/g, "'").trim();
  return classify(ctx, text) === 'order' && isVague(parseQuery(ctx.userText));
}

// ---------------------------------------------------------------------------
// Scripts
// ---------------------------------------------------------------------------
function decide(ctx: TurnContext, steps: Step[]): Action {
  const text = ctx.userText.toLowerCase().replace(/[’]/g, "'").trim();
  const last = (name: string) => [...steps].reverse().find((s) => s.name === name);
  const cart = ctx.cart;
  const parsed = parseQuery(ctx.userText);
  const perEach = /\b(each|per (?:plate|item|piece|head|person)|apiece)\b/.test(text);

  /** Shared ending: preview the cart, then present it. */
  const previewAndPresent = (lead?: string): Action => {
    const preview = last('preview_order');
    if (!preview) {
      return call('preview_order', {
        ...(parsed.maxPrice !== undefined && !perEach ? { max_total: parsed.maxPrice } : {}),
        ...(parsed.excludeAllergens.length ? { exclude_allergens: parsed.excludeAllergens } : {}),
      });
    }
    if (!preview.ok) {
      if (preview.error!.code === 'OVER_BUDGET') return say(`${preview.error!.message} I have not asked you to confirm anything. Want a cheaper option or fewer portions?`);
      return say(`I could not prepare the order: ${preview.error!.message}`);
    }
    return say(previewText(preview.data, lead));
  };

  const matchCartItem = (phrase: string) => {
    const words = new Set(tokenize(phrase));
    let best: { item: any; score: number } | null = null;
    for (const item of cart.items) {
      const score = tokenize(item.name).filter((t) => words.has(t)).length;
      if (score > 0 && (!best || score > best.score)) best = { item, score };
    }
    return best?.item ?? null;
  };

  switch (classify(ctx, text)) {
    case 'confirm': {
      const placed = last('place_order');
      if (!placed) return call('place_order', { confirmation_id: ctx.pending!.confirmationId, ...(ctx.pending!.secondId ? { second_confirmation_id: ctx.pending!.secondId } : {}) });
      if (placed.ok) {
        return say(`Done! Order ${placed.data.order_id} is placed with ${placed.data.order.restaurant.name}. Total ₹${placed.data.total}, arriving in about ${placed.data.eta_minutes} min. I will post updates here as it moves.`);
      }
      if (placed.error!.code === 'SECOND_CONFIRMATION_REQUIRED') {
        const d = placed.error!.details ?? {};
        const why = (d.reasons ?? []).includes('HIGH_VALUE') ? `above ₹${d.high_value_threshold ?? 2000}` : 'over your usual budget';
        return say(`One more check before I place it: this order comes to ₹${d.total}, which is ${why}. Nothing has been ordered yet. Are you sure you want me to go ahead?`);
      }
      if (['CONFIRMATION_EXPIRED', 'CART_CHANGED', 'INVALID_CONFIRMATION'].includes(placed.error!.code)) {
        return previewAndPresent('That confirmation is no longer valid, so nothing was ordered. Here is the up-to-date order');
      }
      return say(`I could not place the order: ${placed.error!.message}`);
    }

    case 'decline':
      return say(
        ctx.pending
          ? 'No problem, nothing has been ordered. Your cart is still saved: tell me what to change, or say "clear cart" to start over.'
          : ctx.replaceOffered && cart.items.length
            ? `No problem, your cart from ${cart.restaurant?.name ?? 'the restaurant'} stays as it is. Say "checkout" when you are ready.`
            : 'Okay. Tell me what you would like instead.',
      );

    case 'replace': {
      const offer = pickOffer(ctx, text) ?? ctx.offers[0]!;
      if (!last('clear_cart')) return call('clear_cart', {});
      const add = last('add_to_cart');
      if (!add) return call('add_to_cart', { dish_id: offer.dish_id, quantity: offer.quantity ?? 1 });
      if (!add.ok) return say(`${add.error!.message} Your cart is empty now. What would you like instead?`);
      return previewAndPresent(`Started a new cart with ${offer.name} from ${offer.restaurant}. Here is your order`);
    }

    case 'addon': {
      const words = parsed.contentTokens.filter((t) => !ADD_WORDS.includes(t));
      const menu = last('get_menu');
      if (!menu) return call('get_menu', { restaurant_id: cart.restaurant!.restaurant_id, query: words.join(' '), only_orderable: true, sort_by: 'rating' });
      const inCart = new Set(cart.items.map((i) => i.dish_id));
      const dishes: any[] = menu.ok ? menu.data.dishes : [];
      const pick = dishes.find((d) => d.orderable && !inCart.has(d.dish_id)) ?? dishes.find((d) => d.orderable);
      if (!pick) {
        return say(
          `${cart.restaurant!.name} does not have that on its menu, and one order comes from one restaurant. I can add something else from ${cart.restaurant!.name}, or you can say "clear cart" and I will look everywhere.`,
        );
      }
      const qty = Math.min(50, Math.max(1, parsed.quantity ?? 1));
      const add = last('add_to_cart');
      if (!add) return call('add_to_cart', { dish_id: pick.dish_id, quantity: qty });
      if (!add.ok) return say(`${add.error!.message} Your cart is unchanged.`);
      return previewAndPresent(`Added ${qty} × ${pick.name}. Here is the order`);
    }

    case 'track': {
      const t = last('track_order');
      if (!t) return call('track_order', {});
      if (!t.ok) return say(t.error!.code === 'ORDER_NOT_FOUND' ? 'You have not placed an order yet.' : t.error!.message);
      const o = t.data;
      const status = String(o.status).replace(/_/g, ' ').toLowerCase();
      if (o.status === 'DELIVERED') return say(`Order ${o.order_id} from ${o.restaurant.name} has been delivered. Enjoy!`);
      if (o.status === 'CANCELLED') return say(`Order ${o.order_id} from ${o.restaurant.name} was cancelled.`);
      return say(`Order ${o.order_id} from ${o.restaurant.name} is ${status}. About ${o.minutes_remaining} min to go.`);
    }

    case 'cancel': {
      const t = last('track_order');
      if (!t) return call('track_order', {});
      if (!t.ok) return say('You do not have an order to cancel.');
      const c = last('cancel_order');
      if (!c) return call('cancel_order', { order_id: t.data.order_id, reason: 'Cancelled by the user in chat' });
      if (!c.ok) return say(c.error!.message);
      return say(`Order ${c.data.order.order_id} is cancelled. A refund of ₹${c.data.refund.amount} has been initiated.`);
    }

    case 'clear': {
      const c = last('clear_cart');
      if (!c) return call('clear_cart', {});
      return say('Your cart is empty now. What would you like to eat?');
    }

    case 'view': {
      const v = last('view_cart');
      if (!v) return call('view_cart', {});
      return say(v.data.items?.length ? `${cartText(v.data)}\nSay "checkout" when you are ready.` : 'Your cart is empty. Tell me what you feel like eating.');
    }

    case 'reorder': {
      const h = last('get_order_history');
      if (!h) return call('get_order_history', {});
      const fav = (h.data.favourites as any[] | undefined)?.find((f) => f.orderable_now);
      if (!fav) {
        if (ctx.answeringClarification) return say('I do not have a past order to repeat yet. Tell me a dish or a cuisine and I will find it.');
        return call('ask_clarifying_question', { question: 'You do not have a past order I can repeat yet. What are you in the mood for?', options: mealOptions(ctx) });
      }
      const add = last('add_to_cart');
      if (!add) return call('add_to_cart', { dish_id: fav.dish_id, quantity: 1 });
      if (!add.ok) return say(add.error!.message);
      return previewAndPresent(`Your usual, ${fav.name}`);
    }

    case 'quantity': {
      const change = quantityChange(text)!;
      if (cart.items.length === 0) {
        if (ctx.answeringClarification) return say('Your cart is empty, so there is nothing to change yet. Tell me a dish and I will add it.');
        return call('ask_clarifying_question', {
          question: `${change.n === 2 ? 'Two' : change.n} of what? Your cart is empty at the moment.`,
          options: mealOptions(ctx),
        });
      }
      const item = matchCartItem(text) ?? cart.items[cart.items.length - 1]!;
      const target = change.mode === 'set' ? change.n : change.mode === 'add' ? item.quantity + change.n : item.quantity * 2;
      const upd = last('update_cart_item');
      if (!upd) return call('update_cart_item', { dish_id: item.dish_id, quantity: target });
      if (!upd.ok) return say(upd.error!.message);
      return previewAndPresent(`Updated to ${target} × ${item.name}. Here is the order`);
    }

    case 'remove': {
      const item = matchCartItem(text) ?? (cart.items.length === 1 ? cart.items[0]! : null);
      if (!item) return say(`Which item should I remove? You have: ${cart.items.map((i) => i.name).join(', ')}.`);
      const upd = last('update_cart_item');
      if (!upd) return call('update_cart_item', { dish_id: item.dish_id, quantity: 0 });
      if (!upd.ok) return say(upd.error!.message);
      if (!upd.data.items?.length) return say(`Removed ${item.name}. Your cart is empty now.`);
      return previewAndPresent(`Removed ${item.name}. Here is the order`);
    }

    case 'swap': {
      const [targetPhrase, wantPhrase = ''] = text.split(/\b(?:for|with|to|se)\b(.*)/s);
      const item = matchCartItem(targetPhrase ?? text) ?? matchCartItem(text) ?? cart.items[cart.items.length - 1]!;
      const want = parseQuery(wantPhrase || text);
      const menu = last('get_menu');
      if (!menu && want.spice === 'mild' && item.spice_level <= 1) {
        return say(`${item.name} is already about as mild as it gets (spice ${item.spice_level}/5). Your cart is unchanged.`);
      }
      if (!menu) {
        const args: Record<string, unknown> = { restaurant_id: cart.restaurant!.restaurant_id, only_orderable: true, sort_by: 'rating' };
        if (want.spice === 'mild') args.max_spice = Math.max(0, item.spice_level - 1);
        if (want.spice === 'spicy') args.min_spice = Math.min(5, item.spice_level + 1);
        if (CHEAPER_RE.test(text)) args.max_price = item.unit_price - 1;
        const words = want.contentTokens.filter((t) => !tokenize(item.name).includes(t) && !['swap', 'replace', 'switch', 'change'].includes(t) && !CHEAPER_RE.test(t));
        if (wantPhrase && words.length) args.query = words.join(' ');
        return call('get_menu', args);
      }
      if (!menu.ok) return say(menu.error!.message);
      const inCart = new Set(cart.items.map((i) => i.dish_id));
      const candidates = (menu.data.dishes as any[]).filter((d) => d.orderable && !inCart.has(d.dish_id));
      // Prefer the same kind of dish (shared words such as "paneer" or "biryani"), then the best rated.
      const kind = tokenize(item.name);
      candidates.sort((a, b) => tokenize(b.name).filter((t) => kind.includes(t)).length - tokenize(a.name).filter((t) => kind.includes(t)).length || b.rating - a.rating);
      const pick = candidates[0];
      if (!pick) return say(`I could not find a suitable replacement for ${item.name} on ${cart.restaurant!.name}'s menu. Your cart is unchanged.`);
      // Add the replacement first: if it is refused, the original item is still in the cart.
      const add = last('add_to_cart');
      if (!add) return call('add_to_cart', { dish_id: pick.dish_id, quantity: item.quantity });
      if (!add.ok) return say(`${add.error!.message} Your cart is unchanged.`);
      const upd = last('update_cart_item');
      if (!upd) return call('update_cart_item', { dish_id: item.dish_id, quantity: 0 });
      return previewAndPresent(`Swapped ${item.name} (spice ${item.spice_level}/5) for ${pick.name} (spice ${pick.spice_level}/5). Here is the order`);
    }

    case 'pick': {
      const offer = pickOffer(ctx, text) ?? ctx.offers[0]!;
      const add = last('add_to_cart');
      if (!add) return call('add_to_cart', { dish_id: offer.dish_id, quantity: parsed.quantity ?? offer.quantity ?? 1 });
      if (!add.ok) {
        if (add.error!.code === 'CART_RESTAURANT_MISMATCH') {
          return say(`Your cart already has items from ${add.error!.details?.cart_restaurant}, and one order comes from one restaurant. Should I start a new cart with ${offer.name} from ${offer.restaurant} instead?`);
        }
        return say(add.error!.message);
      }
      return previewAndPresent();
    }

    case 'checkout':
      return previewAndPresent();

    case 'smalltalk':
      return say(`Hi! I am Genie. Tell me what you feel like eating and I will find it, check it against your diet and allergies, and order it once you say yes. For example: "${mealOptions(ctx)[0]} under ₹300".`);

    case 'order':
    default: {
      const qty = Math.min(50, Math.max(1, parsed.quantity ?? 1));
      const search = last('search_restaurants');
      if (!search) {
        const vague = isVague(parsed);
        if (vague && !ctx.answeringClarification) {
          return call('ask_clarifying_question', { question: `Happy to help. What are you in the mood for?`, options: mealOptions(ctx) });
        }
        const args: Record<string, unknown> = vague ? { sort_by: 'rating', limit: 5 } : { query: ctx.userText, limit: 5 };
        if (parsed.maxPrice !== undefined && qty > 1 && !perEach) args.max_price = Math.floor(parsed.maxPrice / qty);
        return call('search_restaurants', args);
      }
      if (!search.ok) return say(search.error!.message);
      const d = search.data;
      const add = last('add_to_cart');
      if (!add) {
        const top = d.restaurants?.[0];
        if (top?.matching_dishes?.length && top.match !== 'partial') return call('add_to_cart', { dish_id: top.matching_dishes[0].dish_id, quantity: qty });
        const elsewhere: string[] = d.not_in_city?.served_in ?? [];
        const notHere = elsewhere.length ? `Nobody in ${d.city} has that on the menu (it is only served in ${listOf(elsewhere)}).` : `I could not find exactly that in ${d.city}.`;
        if (top?.matching_dishes?.length) {
          const dish = top.matching_dishes[0];
          if (ctx.answeringClarification) return call('add_to_cart', { dish_id: dish.dish_id, quantity: qty });
          return call('ask_clarifying_question', {
            question: `${notHere} The closest match is ${dish.name} from ${top.name} (${top.cuisine}) at ₹${dish.price}. Shall I go with that?`,
            options: [`Yes, ${dish.name}`, 'No, show me something else'],
          });
        }
        const altLines = ((d.alternatives as any[] | undefined) ?? []).slice(0, 3).map((r, i) => `${i + 1}. ${r.matching_dishes[0].name} from ${r.name} — ₹${r.matching_dishes[0].price}, about ${r.matching_dishes[0].eta_minutes} min`);
        if (d.blocked?.count) {
          // Lead with the most common reason, and name a dish that shows it.
          const reason: string = d.blocked.reasons?.[0]?.reason ?? 'does not fit your diet or allergies';
          const ex = (d.blocked.examples as any[] | undefined)?.find((e) => e.reason === reason) ?? d.blocked.examples?.[0];
          const why = d.blocked.count === 1 || !ex ? `${ex?.dish ?? 'That dish'} ${reason}` : `everything that matches ${reason} (${ex.dish}, for example)`;
          if (altLines.length) return say([`I cannot order that for you: ${why}. Here is what I can get you instead:`, ...altLines, 'Want one of these? Tell me which.'].join('\n'));
          return say(`I cannot order that for you: ${why}, and I could not find a close safe substitute in ${d.city}. Want to try a different dish or cuisine?`);
        }
        if (altLines.length) {
          // Be straight about it when nothing safe fits the limit the user gave: these are over it.
          const priceOnly = parsed.maxPrice !== undefined && parsed.maxEtaMinutes === undefined && parsed.spice === undefined;
          const over = !d.alternatives_outside_limits ? '' : priceOnly ? ` Nothing I can get you here costs ₹${parsed.maxPrice} or less, so these are over that.` : ' Nothing I can get you here fits the limits you gave, so these are outside them.';
          return say([`${notHere}${over} The most similar dishes I can get you are:`, ...altLines, 'Want one of these? Tell me which.'].join('\n'));
        }
        if (elsewhere.length) return say(`${notHere} I can get you ${listOf(ctx.cuisines)} here instead. What would you like?`);
        if (d.near_misses) {
          return say(`Nothing fits all of those limits in ${d.city}. The cheapest match is ₹${d.near_misses.cheapest_price} and the fastest arrives in about ${d.near_misses.fastest_eta_minutes} min. Should I relax the budget or the time?`);
        }
        if (d.closed_matches?.length) return say(`${d.closed_matches[0].name} is closed right now, so it cannot take orders. Want me to find something similar that is open?`);
        return say(d.notes?.[0] ?? `I could not find that in ${d.city}. Try a dish, a cuisine or a restaurant name.`);
      }
      if (!add.ok) {
        if (add.error!.code === 'CART_RESTAURANT_MISMATCH') {
          const top = d.restaurants?.[0];
          const wanted = top?.matching_dishes?.[0];
          const what = wanted ? `${wanted.name} from ${top.name}` : 'that';
          return say(`Your cart already has items from ${add.error!.details?.cart_restaurant}, and one order comes from one restaurant. Should I start a new cart with ${what} instead?`);
        }
        return say(add.error!.message);
      }
      // Be upfront when what went into the cart is a substitute for what was asked.
      const substituted = d.restaurants?.[0]?.match === 'partial';
      return previewAndPresent(substituted ? `I could not find exactly that in ${d.city}, so I picked the closest match. Here is your order` : undefined);
    }
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class OfflineClient implements LlmClient {
  readonly provider = 'offline';
  readonly model = 'rule-based-v1';
  readonly price = { input: 0, output: 0 };
  private counter = 0;

  /** @param streamDelayMs pause between streamed words, so the UI shows the same typing effect as a real model. */
  constructor(private readonly streamDelayMs = Number(process.env.OFFLINE_STREAM_DELAY_MS ?? 18)) {}

  async complete(req: LlmRequest): Promise<LlmTurn> {
    const action = decide(req.context, stepsThisTurn(req.messages));
    const usage = { inputTokens: 0, outputTokens: 0 };
    if ('call' in action) {
      return { text: '', toolCalls: [{ id: `off_${Date.now().toString(36)}_${this.counter++}`, name: action.call, args: action.args }], usage, stop: 'tools' };
    }
    for (const piece of action.say.match(/\S+\s*/g) ?? []) {
      if (req.signal?.aborted) break;
      req.onText?.(piece);
      if (this.streamDelayMs > 0) await sleep(this.streamDelayMs);
    }
    return { text: action.say, toolCalls: [], usage, stop: 'end' };
  }
}
