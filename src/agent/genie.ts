/**
 * Genie: the ordering agent.
 *
 * The model proposes; this file disposes. Everything that must be true no
 * matter what the model says is enforced here or in the commerce layer:
 *
 *   - place_order runs only if a preview was shown in an EARLIER turn and the
 *     user's latest message is an explicit yes (checked by code, not by the
 *     model). The confirmation ids come from session state, never from the
 *     model's arguments.
 *   - A second confirmation (above Rs 2,000 or over budget) needs a second,
 *     separate yes.
 *   - Limits the user stated in chat ("under 300", "no peanuts", "jain") are
 *     extracted in code and pinned onto every search, add and preview.
 *   - At most one clarifying question in a row.
 *
 * With a real model the loop also runs "lean" (GENIE_LEAN, on by default):
 *
 *   - A plain yes to a preview from an earlier turn is acted on by this file,
 *     through the same gate, with no model call at all.
 *   - The message that presents a preview, and the one that confirms an order,
 *     are written here from the server's numbers, not paraphrased by a model.
 *   - The model is handed trimmed tool results, and when a turn ends they
 *     shrink to one-line stubs, so a conversation stays a few thousand tokens.
 *
 * Genie reaches the commerce layer only through a real MCP client: it gets
 * exactly the tools, schemas and guardrails that an external client gets.
 */
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { isAffirmative, isNegative, parseQuery } from '../catalog/queryParse.js';
import type { CartView } from '../commerce/cart.js';
import { buildConstraints, checkDish } from '../commerce/guardrails.js';
import type { OrderView, PreviewView } from '../commerce/orders.js';
import type { AppContext } from '../context.js';
import { hasOrderableMatch, searchRestaurants } from '../catalog/search.js';
import { AppError } from '../domain/errors.js';
import type { User } from '../domain/types.js';
import { connectInMemory, normaliseArgs } from '../mcp/server.js';
import { TOOL_BY_NAME } from '../mcp/tools.js';
import { createLlm } from './llm/index.js';
import { isOrderRequest, nothingToSearchOn } from './llm/offline.js';
import { LEAN_SYSTEM_PROMPT, SYSTEM_PROMPT, contextBlock, mealTime, starterSuggestions, stripContextMarkers } from './prompts.js';
import { looksHinglish, orderPlacedText, previewText, secondAskText } from './wording.js';
import type {
  ChatMessage, GenieEvent, LlmClient, Offer, OrderConstraints, SessionState, ToolCall, ToolSpec, ToolTrace, TranscriptItem, TurnContext, TurnUsage,
} from './types.js';

export interface TurnResult {
  turn_id: string;
  text: string;
  tools: ToolTrace[];
  preview?: PreviewView;
  order?: OrderView;
  clarify?: { question: string; options: string[] };
  second_confirmation?: { total: number; reasons: string[]; message: string };
  guardrails: Array<{ code: string; message: string }>;
  suggestions: string[];
  usage: TurnUsage;
  cart: CartView;
}

export interface Genie {
  readonly provider: string;
  readonly model: string;
  runTurn(user: User, text: string, emit?: (event: GenieEvent) => void, opts?: { signal?: AbortSignal }): Promise<TurnResult>;
  history(user: User): Promise<TranscriptItem[]>;
  suggestions(user: User): string[];
  reset(user: User): Promise<void>;
}

const CLARIFY_TOOL: ToolSpec = {
  name: 'ask_clarifying_question',
  description:
    'Ask the user ONE short question when you cannot make a sensible proposal: there is nothing to search on, the message refers to something that ' +
    'does not exist (an empty cart, no order history), or the closest match is materially different from what they named. Offer 2 to 4 short options ' +
    'they can tap. Calling this ends your turn. Never call it two turns in a row: once the user answers, act.',
  inputSchema: {
    type: 'object',
    properties: {
      question: { type: 'string', description: 'One short question, under 200 characters.' },
      options: { type: 'array', items: { type: 'string' }, description: '2 to 4 short answers the user can tap.' },
    },
    required: ['question'],
  },
};

const CART_MUTATIONS = new Set(['add_to_cart', 'update_cart_item', 'clear_cart']);
const GUARDRAIL_CODES = new Set([
  'ALLERGEN_VIOLATION', 'DIET_VIOLATION', 'RESTAURANT_CLOSED', 'OVER_BUDGET', 'OUT_OF_DELIVERY_RANGE', 'CART_RESTAURANT_MISMATCH',
  'CONFIRMATION_REQUIRED', 'USER_CONFIRMATION_REQUIRED', 'INVALID_CONFIRMATION', 'CONFIRMATION_EXPIRED', 'CONFIRMATION_ALREADY_USED',
  'CART_CHANGED', 'SECOND_CONFIRMATION_REQUIRED', 'INVALID_SECOND_CONFIRMATION',
]);

const MAX_HISTORY_TURNS = 24;
const KEEP_HISTORY_TURNS = 12;
const MAX_TRANSCRIPT_ITEMS = 150;

function freshState(): SessionState {
  return { version: 1, turn: 0, messages: [], transcript: [], pending: null, constraints: { excludeAllergens: [] }, offers: [], lastWasClarification: false };
}

const union = (a: string[], b: string[]) => [...new Set([...a, ...b])].sort();

/** Keeps tool results readable in the UI trace without shipping whole menus over the wire. */
function compactForUi(value: unknown, depth = 0): unknown {
  if (Array.isArray(value)) {
    const max = depth === 0 ? 8 : 6;
    const items = value.slice(0, max).map((v) => compactForUi(v, depth + 1));
    return value.length > max ? [...items, `… ${value.length - max} more`] : items;
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, compactForUi(v, depth + 1)]));
  }
  return typeof value === 'string' && value.length > 400 ? value.slice(0, 400) + '…' : value;
}

function summarise(name: string, ok: boolean, data: any): string {
  if (!ok) return String(data?.error?.message ?? 'Failed');
  try {
    switch (name) {
      case 'search_restaurants': {
        const n = data.restaurants?.length ?? 0;
        const parts = [`${n} restaurant${n === 1 ? '' : 's'}`];
        if (data.restaurants?.[0]) parts.push(`top: ${data.restaurants[0].name}`);
        if (data.blocked?.count) parts.push(`${data.blocked.count} unsafe dish${data.blocked.count === 1 ? '' : 'es'} hidden`);
        if (data.alternatives?.length) parts.push(`${data.alternatives.length} safe alternatives`);
        return parts.join(' · ');
      }
      case 'get_menu':
        return `${data.dish_count} dishes · ${data.orderable_count} you can order`;
      case 'add_to_cart':
        return `Added ${data.added.quantity} × ${data.added.name} · cart ₹${data.cart.total}`;
      case 'update_cart_item':
      case 'clear_cart':
      case 'view_cart':
        return data.items?.length ? `${data.item_count} item${data.item_count === 1 ? '' : 's'} · ₹${data.total}` : 'Cart is empty';
      case 'preview_order':
        return `₹${data.total} · ${data.eta_minutes} min · confirmation id issued${data.requires_second_confirmation ? ' · needs two confirmations' : ''}`;
      case 'place_order':
        return `Order ${data.order_id} placed · ₹${data.total}`;
      case 'track_order':
        return `${data.order_id} · ${String(data.status).replace(/_/g, ' ').toLowerCase()}`;
      case 'cancel_order':
        return `Cancelled · refund ₹${data.refund.amount}`;
      case 'get_profile':
        return `${data.diet} · ${data.city}`;
      case 'get_order_history':
        return `${data.orders?.length ?? 0} past orders`;
      default:
        return 'Done';
    }
  } catch {
    return 'Done';
  }
}

/** Fields a model does not need to choose and explain a dish: they repeat other fields or only matter to a UI. */
const MODEL_DROP = new Set([
  'description', 'open_hours', 'price_band', 'travel_minutes', 'distance_km', 'match', 'applied_filters', 'jain_friendly', 'prep_minutes',
  'expires_at', 'expires_in_seconds', 'delivery_fee', 'subtotal', 'next_step', 'item_count', 'total_restaurants', 'matching_dish_count', 'ignored_terms',
]);

function prune(value: unknown, depth = 0): unknown {
  if (Array.isArray(value)) return value.map((v) => prune(v, depth + 1));
  if (!value || typeof value !== 'object') return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    if (MODEL_DROP.has(k) || (k === 'is_open' && v === true) || (k === 'city' && depth > 0)) continue;
    out[k] = prune(v, depth + 1);
  }
  return out;
}

/**
 * What a real model is shown of a tool result: the same facts, without the
 * repetition. Errors pass through whole, because their hint is the point.
 * Restaurant descriptions (third-party text) are among the fields left out.
 */
export function forModel(name: string, ok: boolean, data: any): unknown {
  if (!ok || !data || typeof data !== 'object') return data;
  const view = prune(data) as Record<string, any>;
  if (name === 'get_menu' && Array.isArray(data.dishes)) {
    view.recommended = (data.recommended ?? []).map((d: any) => d.dish_id);
    view.dishes = (data.dishes as any[]).filter((d) => d.orderable).map((d) => {
      const { orderable: _orderable, blocked_reasons: _reasons, ...rest } = prune(d) as Record<string, unknown>;
      return rest;
    });
    // Dishes this user cannot order, grouped by reason: names only, since they cannot be added anyway.
    const groups = new Map<string, string[]>();
    for (const d of (data.dishes as any[]).filter((x) => !x.orderable)) {
      const why = String(d.blocked_reasons?.[0] ?? 'not available').replace(d.name, '').replace(/^\s+/, '').slice(0, 120);
      groups.set(why, [...(groups.get(why) ?? []), d.name]);
    }
    if (groups.size) view.not_orderable = [...groups.entries()].map(([why, dishes]) => ({ why, dishes: dishes.slice(0, 12), count: dishes.length }));
  }
  return view;
}

/** What is left of a tool result in the history once its turn is over: enough to refer back to, nothing more. */
export function stubFor(name: string, ok: boolean, data: any, summary: string): unknown {
  if (!ok) return { error: { code: data?.error?.code ?? 'ERROR', message: data?.error?.message ?? summary } };
  const dish = (d: any, r: any) => ({ dish_id: d.dish_id, name: d.name, price: d.price, restaurant_id: r.restaurant_id, restaurant: r.name });
  if (name === 'search_restaurants') {
    const source: any[] = data.alternatives?.length ? data.alternatives : (data.restaurants ?? []);
    // The top dish of each restaurant: what "the first one" or a name the user repeats will point at.
    return { summary, shown: source.slice(0, 5).flatMap((r) => (r.matching_dishes ?? []).slice(0, 1).map((d: any) => dish(d, r))), note: 'Trimmed after the turn. Search again for details.' };
  }
  if (name === 'get_menu') {
    const picks = [...(data.recommended ?? []), ...(data.dishes ?? []).filter((d: any) => d.orderable)];
    const seen = new Set<string>();
    const shown = picks.filter((d: any) => !seen.has(d.dish_id) && seen.add(d.dish_id)).slice(0, 6).map((d: any) => dish(d, data.restaurant));
    return { summary, shown, note: 'Trimmed after the turn. Read the menu again for details.' };
  }
  if (name === 'place_order') return { summary, order_id: data.order_id, status: data.order?.status, total: data.total, eta_minutes: data.eta_minutes };
  return { summary };
}

/** JSON Schema keywords that only restate what the server validates anyway. */
const SCHEMA_NOISE = new Set(['maxLength', 'minLength', 'maxItems', 'minItems', 'exclusiveMinimum', 'exclusiveMaximum', 'minimum', 'maximum', 'additionalProperties', '$schema']);
/** Parameters a model in lean mode does not need: the app pins the user's diet and allergens itself, and blocked dishes arrive already grouped. */
const SLIM_DROP: Record<string, string[]> = { search_restaurants: ['veg_only', 'include_closed'], get_menu: ['veg_only', 'only_orderable'], preview_order: ['veg_only'] };
const THEN_PREVIEW = {
  type: 'boolean',
  description: 'Set true on the last change you make to the cart this turn: the app then previews the order for the user and your turn ends. Leave it out if you will add or change something else first.',
};

function slimSchema(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(slimSchema);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).filter(([k]) => !SCHEMA_NOISE.has(k)).map(([k, v]) => [k, slimSchema(v)]));
}

/**
 * The same tool, described to Genie's own model in fewer words. An outside MCP
 * client needs the long description because it has nothing else to go on;
 * Genie's model has a system prompt that already explains the workflow. The
 * tool that runs is the same one, on the same server, behind the same checks.
 */
export function slimTool(spec: ToolSpec): ToolSpec {
  const schema = slimSchema(spec.inputSchema) as { properties?: Record<string, unknown>; required?: string[] } & Record<string, unknown>;
  const properties = { ...(schema.properties ?? {}) };
  for (const name of SLIM_DROP[spec.name] ?? []) delete properties[name];
  if (spec.name === 'add_to_cart' || spec.name === 'update_cart_item') properties.then_preview = THEN_PREVIEW;
  const first = /^[\s\S]*?[.!?](?=\s|$)/.exec(spec.description)?.[0] ?? spec.description;
  return { name: spec.name, description: first, inputSchema: { ...schema, properties } };
}

/**
 * Could the search not give the user what they asked for? Then the reply needs an explanation, not just a preview.
 * Dishes hidden for the user's own diet or allergens do not count while other dishes matched: that is every search
 * such a user makes, and they asked for it.
 */
function searchNeedsExplaining(data: any): boolean {
  if (data?.alternatives?.length || data?.not_in_city || data?.near_misses) return true;
  const open: any[] = data?.restaurants ?? [];
  // "Closest matches" are not what was asked for. A closed restaurant only matters when nothing open matched.
  return open[0]?.match === 'partial' || (open.length === 0 && Boolean(data?.closed_matches?.length));
}

/** Does this text already tell the user the total and ask them something? */
function statesTotal(text: string, total: number): boolean {
  return new RegExp(`(?<!\\d)${total}(?!\\d)`).test(text.replace(/(\d),(?=\d)/g, '$1')) && /\?/.test(text);
}

/** Cuisines with at least one open restaurant in a city. */
export function openCuisines(ctx: AppContext, city: string): string[] {
  return [...new Set([...ctx.catalog.restaurants.values()].filter((r) => r.isOpen && r.city.toLowerCase() === city.toLowerCase()).map((r) => r.cuisine))].sort();
}

export function createGenie(
  ctx: AppContext,
  deps: { llm?: LlmClient; connect?: (user: User) => Promise<{ client: Client; close: () => Promise<void> }>; lean?: boolean } = {},
): Genie {
  const llm = deps.llm ?? createLlm(ctx.config.llm);
  /** The rule-based engine keeps the plain loop: it has no tokens to save and reads whole tool results. */
  const leanMode = (deps.lean ?? ctx.config.genieLean) && llm.provider !== 'offline';
  /** Claude replays its thinking blocks, which are only valid against an unedited history: nothing is trimmed there. */
  const editableHistory = llm.provider !== 'anthropic';
  const connect = deps.connect ?? ((user: User) => connectInMemory(ctx, user));
  const busy = new Set<string>();
  let toolSpecs: ToolSpec[] | null = null;

  async function load(userId: string): Promise<{ id: string | null; state: SessionState }> {
    const rows = await ctx.db.query<{ id: string; state: SessionState | string }>('SELECT id, state FROM conversations WHERE user_id = $1 ORDER BY updated_at DESC LIMIT 1', [userId]);
    if (!rows[0]) return { id: null, state: freshState() };
    const raw = typeof rows[0].state === 'string' ? (JSON.parse(rows[0].state) as SessionState) : rows[0].state;
    return { id: rows[0].id, state: raw?.version === 1 ? { ...freshState(), ...raw } : freshState() };
  }

  async function save(userId: string, id: string | null, state: SessionState): Promise<void> {
    const json = JSON.stringify(state);
    if (id) await ctx.db.query('UPDATE conversations SET state = $2::jsonb, updated_at = $3 WHERE id = $1', [id, json, ctx.now()]);
    else await ctx.db.query('INSERT INTO conversations (user_id, state, created_at, updated_at) VALUES ($1, $2::jsonb, $3, $3)', [userId, json, ctx.now()]);
  }

  function labelFor(name: string, args: Record<string, unknown>): string {
    const dishName = (id: unknown) => ctx.catalog.dish(id)?.name ?? String(id ?? 'a dish');
    switch (name) {
      case 'search_restaurants':
        return args.query ? `Searching for "${String(args.query).slice(0, 70)}"` : args.cuisine ? `Browsing ${String(args.cuisine)} restaurants` : 'Browsing restaurants';
      case 'get_menu':
        return `Reading the menu of ${ctx.catalog.restaurant(args.restaurant_id)?.name ?? String(args.restaurant_id ?? 'a restaurant')}`;
      case 'add_to_cart':
        return `Adding ${Number(args.quantity ?? 1)} × ${dishName(args.dish_id)} to the cart`;
      case 'update_cart_item':
        return Number(args.quantity) === 0 ? `Removing ${dishName(args.dish_id)} from the cart` : `Setting ${dishName(args.dish_id)} to ${String(args.quantity)}`;
      case 'clear_cart':
        return 'Emptying the cart';
      case 'view_cart':
        return 'Checking the cart';
      case 'preview_order':
        return 'Preparing the order preview';
      case 'place_order':
        return 'Placing the order';
      case 'track_order':
        return 'Checking the order status';
      case 'cancel_order':
        return `Cancelling order ${String(args.order_id ?? '')}`.trim();
      case 'get_profile':
        return 'Reading your profile';
      case 'get_order_history':
        return 'Looking at your past orders';
      case 'ask_clarifying_question':
        return 'Asking you a question';
      default:
        return name;
    }
  }

  async function callMcp(client: Client, name: string, args: Record<string, unknown>): Promise<{ ok: boolean; data: any; text: string }> {
    const result = await client.callTool({ name, arguments: args });
    const text = ((result.content as Array<{ type: string; text?: string }> | undefined) ?? []).map((c) => (c.type === 'text' ? (c.text ?? '') : '')).join('');
    let data: any = result.structuredContent;
    if (data === undefined) {
      try {
        data = JSON.parse(text);
      } catch {
        data = { text };
      }
    }
    return { ok: !result.isError, data, text };
  }

  async function runTurn(user: User, rawText: string, emit: (event: GenieEvent) => void = () => undefined, opts: { signal?: AbortSignal } = {}): Promise<TurnResult> {
    if (busy.has(user.id)) throw new AppError('RATE_LIMITED', 'Genie is still working on your previous message.');
    busy.add(user.id);
    try {
      return await runTurnLocked(user, rawText, emit, opts);
    } finally {
      busy.delete(user.id);
    }
  }

  async function runTurnLocked(user: User, rawText: string, emit: (event: GenieEvent) => void, opts: { signal?: AbortSignal }): Promise<TurnResult> {
    const started = performance.now();
    const turnId = randomUUID();
    const { id: rowId, state } = await load(user.id);
    const messagesBefore = state.messages.length;

    state.turn += 1;
    const turn = state.turn;
    const text = (stripContextMarkers(rawText) || rawText).slice(0, 2000);
    const parsed = parseQuery(text);
    const affirmative = isAffirmative(text);
    const negative = isNegative(text);
    const answeringClarification = state.lastWasClarification;
    state.lastWasClarification = false;
    // "10 biryanis" must survive a clarifying question: the number is kept until something goes into the cart.
    const quantityFromEarlier = state.wantedQuantity;
    if (parsed.quantity && parsed.quantity > 1) state.wantedQuantity = parsed.quantity;
    const alternativesShownBefore = Boolean(state.alternativesShown);

    const traces: ToolTrace[] = [];
    const guardrails: Array<{ code: string; message: string }> = [];
    const usage: TurnUsage = { input_tokens: 0, output_tokens: 0, cost_usd: 0, llm_calls: 0, tool_calls: 0, latency_ms: 0 };
    let streamed = '';
    let preview: PreviewView | undefined;
    let order: OrderView | undefined;
    let clarify: { question: string; options: string[] } | undefined;
    let second: { total: number; reasons: string[]; message: string } | undefined;
    let lastSearch: any;
    let cartChanged = false;
    let finalCart: CartView | undefined;
    let cost = 0;
    let finished = false;
    /** The turn ended on a successful preview that the app presents itself. */
    let presentPreview = false;
    const hinglish = looksHinglish(text);
    /** Tool results of this turn, as they will read in the history once the turn is over. */
    const stubs = new Map<string, string>();
    /** True once a tool result of this turn was handed over in its trimmed form. */
    let trimmed = false;
    /** The model that answered last, when a fallback took over from the configured one. */
    let served: { provider: string; model: string } = { provider: llm.provider, model: llm.model };

    const userItem: TranscriptItem = { kind: 'user', id: randomUUID(), text, at: ctx.now().toISOString() };
    const mcp = await connect(user);

    const note = (code: string, message: string) => {
      if (guardrails.some((g) => g.code === code && g.message === message)) return;
      guardrails.push({ code, message });
      emit({ type: 'guardrail', code, message });
    };

    try {
      if (!toolSpecs) {
        const listed = await mcp.client.listTools();
        const full: ToolSpec[] = [
          ...listed.tools.map((t) => ({ name: t.name, description: t.description ?? '', inputSchema: t.inputSchema as Record<string, unknown> })),
          CLARIFY_TOOL,
        ];
        toolSpecs = leanMode ? full.map((t) => (t === CLARIFY_TOOL ? t : slimTool(t))) : full;
      }
      const cartAtStart = (await callMcp(mcp.client, 'view_cart', {})).data as CartView;
      finalCart = cartAtStart;

      // ---- limits the user stated in their own words, pinned in code ---------------------------------
      const perEach = /\b(each|per (?:plate|item|piece|head|person)|apiece)\b/i.test(text);
      const stated: Partial<OrderConstraints> = {};
      if (parsed.maxPrice !== undefined && !perEach) stated.maxTotal = parsed.maxPrice;
      if (parsed.diet && parsed.diet !== 'nonveg') stated.diet = parsed.diet;
      const resetCartScoped = () => {
        // Budget and diet-for-this-order live as long as the cart they were said about.
        state.constraints = { excludeAllergens: state.constraints.excludeAllergens, ...(stated.maxTotal !== undefined ? { maxTotal: stated.maxTotal } : {}), ...(stated.diet ? { diet: stated.diet } : {}) };
      };
      if (cartAtStart.items.length === 0 && state.offers.length === 0 && !answeringClarification) resetCartScoped();
      if (stated.maxTotal !== undefined) state.constraints.maxTotal = stated.maxTotal;
      if (stated.diet) state.constraints.diet = stated.diet;
      state.constraints.excludeAllergens = union(state.constraints.excludeAllergens, parsed.excludeAllergens);

      const tctx: TurnContext = {
        turn, userText: text, affirmative, negative,
        profile: { diet: user.diet, allergens: user.allergens, budget: user.budget, city: user.city },
        cart: cartAtStart,
        pending: state.pending ? { ...state.pending } : null,
        offers: [...state.offers],
        constraints: { ...state.constraints },
        mealTime: mealTime(ctx.now()),
        cuisines: openCuisines(ctx, user.city),
        weather: ctx.weather.peek(user.city),
        answeringClarification,
        replaceOffered: Boolean(state.replaceOffered),
        ...(quantityFromEarlier && !(parsed.quantity && parsed.quantity > 1) ? { wantedQuantity: quantityFromEarlier } : {}),
      };
      if (nothingToSearchOn(tctx)) tctx.nothingToSearchOn = true;
      // Is the very thing the user named off limits for them ("egg fried rice" with an egg allergy)? The app works
      // that out from the user's own words, so the answer does not depend on how the model phrases its search.
      let askedForBlocked: string | undefined;
      if (!affirmative && !negative && !answeringClarification && !tctx.nothingToSearchOn && parsed.contentTokens.length > 0 && isOrderRequest(tctx)) {
        const own = searchRestaurants(ctx, user, {
          query: text, limit: 1,
          ...(state.constraints.excludeAllergens.length ? { excludeAllergens: state.constraints.excludeAllergens } : {}),
          ...(state.constraints.diet ? { diet: state.constraints.diet } : {}),
        });
        if (own.restaurants.length === 0 && own.blocked?.count) {
          const reason = own.blocked.reasons[0]?.reason ?? 'does not fit your diet or allergies';
          const example = own.blocked.examples.find((e) => e.reason === reason) ?? own.blocked.examples[0];
          askedForBlocked = own.blocked.count === 1 || !example ? `${example?.dish ?? 'That dish'} ${reason}` : `everything that matches ${reason} (${example.dish}, for example)`;
          tctx.askedForBlocked = askedForBlocked;
        }
      }

      state.messages.push({ role: 'user', content: `${contextBlock(tctx, ctx.now())}\n\n${text}` });
      emit({ type: 'turn.start', turn_id: turnId, provider: llm.provider, model: llm.model });

      const leanNow = () => leanMode && served.provider !== 'offline';
      /** A message the app writes itself: shown to the user and recorded as the assistant's words. */
      const sayFinal = (message: string) => {
        const lead = streamed && !streamed.endsWith('\n') ? '\n\n' : '';
        streamed += lead + message;
        emit({ type: 'text.delta', text: lead + message });
        state.messages.push({ role: 'assistant', content: message });
      };

      const sessionConstraints = () => buildConstraints(user, { excludeAllergens: state.constraints.excludeAllergens, ...(state.constraints.diet ? { diet: state.constraints.diet } : {}) });

      // ---- one tool call: gates first, then the MCP server -------------------------------------------
      const runTool = async (call: ToolCall): Promise<{ content: string; isError: boolean; endTurn?: boolean }> => {
        const t0 = performance.now();
        const def = TOOL_BY_NAME.get(call.name);
        // then_preview is a note from the model to this loop, not an argument of the tool.
        const { then_preview: thenPreviewRaw, ...givenArgs } = call.args;
        const thenPreview = leanMode && (call.name === 'add_to_cart' || call.name === 'update_cart_item') && (thenPreviewRaw === true || thenPreviewRaw === 'true');
        let args: Record<string, unknown> = def ? normaliseArgs(def, givenArgs) : { ...givenArgs };
        const blocked = (code: string, message: string, hint?: string) => ({ ok: false, data: { error: { code, message, ...(hint ? { hint } : {}) } } });
        let outcome: { ok: boolean; data: any } | null = null;
        let endTurn = false;

        if (call.name === 'ask_clarifying_question') {
          if (answeringClarification) {
            outcome = blocked('ONE_QUESTION_ONLY', 'You asked a clarifying question in your previous message. Do not ask another: act on the answer with your best choice and show a preview.');
          } else {
            const question = String(call.args.question ?? '').replace(/\s+/g, ' ').trim().slice(0, 300) || 'What would you like to eat?';
            const options = (Array.isArray(call.args.options) ? call.args.options : []).map((o) => String(o).trim().slice(0, 60)).filter(Boolean).slice(0, 4);
            clarify = { question, options };
            state.lastWasClarification = true;
            // An open question makes a later "yes" ambiguous, so any earlier preview stops being confirmable.
            state.pending = null;
            emit({ type: 'clarify', question, options });
            outcome = { ok: true, data: { status: 'asked', note: 'The question was shown to the user. Your turn is over.' } };
            endTurn = true;
          }
        } else if (call.name === 'place_order') {
          const p = state.pending;
          if (!p) {
            outcome = blocked('CONFIRMATION_REQUIRED', 'There is no preview waiting for confirmation.', 'Call preview_order, present the summary to the user and end your turn. Place the order only after they reply yes.');
          } else if (p.issuedTurn >= turn) {
            outcome = blocked('USER_CONFIRMATION_REQUIRED', 'The user has not seen and approved this preview yet.', 'Present the preview and end your turn. Call place_order only after the user replies yes in a new message.');
          } else if (!affirmative) {
            outcome = blocked('USER_CONFIRMATION_REQUIRED', "The user's latest message is not an explicit yes.", 'Ask them to confirm, or make the change they asked for and preview again.');
          } else if (p.secondId && (p.secondIssuedTurn ?? turn) >= turn) {
            outcome = blocked('SECOND_CONFIRMATION_REQUIRED', 'This order needs a second confirmation from the user in a new message. It has NOT been placed.', 'Tell the user the total, ask them to confirm once more, and end your turn.');
          } else {
            // The ids come from session state, not from the model: it cannot invent or reuse one.
            args = { confirmation_id: p.confirmationId, ...(p.secondId ? { second_confirmation_id: p.secondId } : {}) };
          }
        } else if (call.name === 'add_to_cart') {
          const dish = ctx.catalog.dish(args.dish_id);
          const violations = dish ? checkDish(dish, sessionConstraints()) : [];
          if (violations.length) {
            outcome = blocked(violations[0]!.code, violations.map((v) => v.message).join(' '), 'This dish was NOT added: it conflicts with the profile or with what the user asked for in this chat. Offer a safe alternative.');
          }
        } else if (call.name === 'preview_order') {
          if (state.constraints.maxTotal !== undefined) args.max_total = Math.min(Number(args.max_total ?? Infinity), state.constraints.maxTotal);
          if (state.constraints.excludeAllergens.length) args.exclude_allergens = union((args.exclude_allergens as string[] | undefined) ?? [], state.constraints.excludeAllergens);
          if (state.constraints.diet) args.diet = state.constraints.diet;
        } else if (call.name === 'search_restaurants' || call.name === 'get_menu') {
          if (state.constraints.excludeAllergens.length) args.exclude_allergens = union((args.exclude_allergens as string[] | undefined) ?? [], state.constraints.excludeAllergens);
          if (state.constraints.diet) args.diet = state.constraints.diet;
        }

        const id = call.id;
        const label = labelFor(call.name, args);
        emit({ type: 'tool.start', id, name: call.name, label, args });
        if (!outcome) {
          try {
            outcome = await callMcp(mcp.client, call.name, args);
          } catch (err) {
            outcome = blocked('TOOL_ERROR', err instanceof Error ? err.message : 'The tool call failed.');
          }
        }
        const { ok, data } = outcome;
        const code: string | undefined = ok ? undefined : data?.error?.code;

        // ---- state transitions --------------------------------------------------------------------
        if (ok && CART_MUTATIONS.has(call.name)) {
          const cart = (call.name === 'add_to_cart' ? data.cart : data) as CartView;
          state.pending = null;
          preview = undefined; // a preview of the cart as it was is no longer something the user can say yes to
          cartChanged = true;
          finalCart = cart;
          if (cart.items.length === 0) resetCartScoped();
          emit({ type: 'cart', cart });
        } else if (ok && call.name === 'view_cart') {
          finalCart = data as CartView;
        } else if (ok && call.name === 'preview_order') {
          preview = data as PreviewView;
          state.pending = { confirmationId: preview.confirmation_id, total: preview.total, issuedTurn: turn };
          emit({ type: 'preview', preview });
        } else if (call.name === 'place_order' && ok) {
          order = data.order as OrderView;
          state.pending = null;
          state.constraints = { excludeAllergens: state.constraints.excludeAllergens };
          cartChanged = true;
          emit({ type: 'order', order });
          finalCart = (await callMcp(mcp.client, 'view_cart', {})).data as CartView;
          emit({ type: 'cart', cart: finalCart });
        } else if (call.name === 'place_order' && code === 'SECOND_CONFIRMATION_REQUIRED' && state.pending && data.error.details?.second_confirmation_id) {
          const d = data.error.details;
          state.pending = { ...state.pending, secondId: String(d.second_confirmation_id), secondIssuedTurn: turn, secondReasons: d.reasons ?? [] };
          second = { total: Number(d.total ?? state.pending.total), reasons: d.reasons ?? [], message: String(data.error.message) };
          emit({ type: 'second_confirmation', ...second });
        } else if (call.name === 'place_order' && code && ['CONFIRMATION_EXPIRED', 'CART_CHANGED', 'INVALID_CONFIRMATION', 'CONFIRMATION_ALREADY_USED', 'INVALID_SECOND_CONFIRMATION', 'EMPTY_CART'].includes(code)) {
          state.pending = null;
        } else if (ok && (call.name === 'search_restaurants' || call.name === 'get_menu')) {
          lastSearch = { tool: call.name, data };
          // Browsing after a preview means the user has moved on: a later bare "yes" must not place the old order.
          if (state.pending && state.pending.issuedTurn < turn) state.pending = null;
        }
        if (code && GUARDRAIL_CODES.has(code) && !(call.name === 'place_order' && code === 'SECOND_CONFIRMATION_REQUIRED' && second)) {
          note(code, String(data.error.message));
        }

        const ms = Math.round(performance.now() - t0);
        const summary = call.name === 'ask_clarifying_question' && ok ? 'Question sent' : summarise(call.name, ok, data);
        const trace: ToolTrace = { id, name: call.name, label, args, ok, ms, summary, ...(code ? { code } : {}), result: compactForUi(data) };
        traces.push(trace);
        usage.tool_calls += 1;
        emit({ type: 'tool.result', id, name: call.name, ok, ms, summary, ...(code ? { code } : {}), result: trace.result });
        if (!leanNow()) return { content: JSON.stringify(data), isError: !ok, endTurn };

        stubs.set(id, JSON.stringify(stubFor(call.name, ok, data, summary)));
        // A clean preview needs no model to present it. If something was blocked, swapped or refused on the way
        // here, the model gets one more step to explain what it did and why.
        // (A second question the app refused is not news for the user; nor is a swap they were told about last turn.)
        const nothingBlocked = traces.every((t) => t.ok || t.code === 'ONE_QUESTION_ONLY') && guardrails.every((g) => g.code === 'ONE_QUESTION_ONLY');
        // When the dish the user named is itself off limits, the app knows the reason and says it: no model step needed.
        const appExplains = Boolean(askedForBlocked) && !alternativesShownBefore;
        if (call.name === 'preview_order' && ok && nothingBlocked && (alternativesShownBefore || appExplains || !searchNeedsExplaining(lastSearch?.data))) {
          presentPreview = true;
          endTurn = true;
        }
        if (ok) trimmed = true;
        let view = forModel(call.name, ok, data);
        // The model said this was its last change: preview straight away, through the same tool and the same checks.
        if (ok && thenPreview && (finalCart?.items.length ?? 0) > 0) {
          const previewed = await runTool({ id: `${id}_preview`, name: 'preview_order', args: {} });
          let body: unknown = previewed.content;
          try {
            body = JSON.parse(previewed.content);
          } catch {
            /* keep the raw text */
          }
          view = { ...(view as Record<string, unknown>), ...(previewed.isError ? { preview_error: (body as any)?.error ?? body } : { preview: body }) };
          endTurn = Boolean(previewed.endTurn);
        }
        return { content: JSON.stringify(view), isError: !ok, endTurn };
      };

      // ---- a plain yes to a preview from an earlier turn: the app places the order itself --------------
      const waiting = state.pending;
      if (leanMode && affirmative && waiting && waiting.issuedTurn < turn && (!waiting.secondId || (waiting.secondIssuedTurn ?? turn) < turn)) {
        const call: ToolCall = { id: `call_${randomUUID().slice(0, 12)}`, name: 'place_order', args: { confirmation_id: waiting.confirmationId } };
        state.messages.push({ role: 'assistant', content: '', toolCalls: [call] });
        const result = await runTool(call);
        state.messages.push({ role: 'tool', toolCallId: call.id, name: call.name, content: result.content, ...(result.isError ? { isError: true } : {}) });
        if (order) {
          sayFinal(orderPlacedText(order, hinglish));
          finished = true;
        } else if (second) {
          sayFinal(secondAskText({ total: second.total, reasons: second.reasons, high_value_threshold: ctx.config.highValueThreshold }, hinglish));
          finished = true;
        }
        // Anything else (the confirmation expired, the cart changed) goes to the model, with the failed call in front of it.
      }

      // ---- the agent loop ------------------------------------------------------------------------------
      let emptyReply = false;
      for (let step = 0; step < ctx.config.maxAgentSteps && !finished; step++) {
        if (opts.signal?.aborted) throw new AppError('INTERNAL', 'The request was cancelled.');
        if (streamed && !streamed.endsWith('\n')) {
          streamed += '\n\n';
          emit({ type: 'text.delta', text: '\n\n' });
        }
        const shownBefore = streamed.length;
        const reply = await llm.complete({
          system: leanMode ? LEAN_SYSTEM_PROMPT : SYSTEM_PROMPT,
          messages: state.messages,
          tools: toolSpecs,
          context: tctx,
          signal: opts.signal,
          canSwitchEngine: !trimmed,
          preferOffline: served.provider === 'offline' && llm.provider !== 'offline',
          onText: (delta) => {
            streamed += delta;
            emit({ type: 'text.delta', text: delta });
          },
        });
        // An adapter that returns its text without streaming it must not lose the reply.
        if (reply.text && streamed.length === shownBefore) {
          streamed += reply.text;
          emit({ type: 'text.delta', text: reply.text });
        }
        usage.llm_calls += 1;
        usage.input_tokens += reply.usage.inputTokens;
        usage.output_tokens += reply.usage.outputTokens;
        if (reply.usage.cachedTokens) usage.cached_input_tokens = (usage.cached_input_tokens ?? 0) + reply.usage.cachedTokens;
        if (reply.usage.waitMs) usage.rate_limit_wait_ms = (usage.rate_limit_wait_ms ?? 0) + reply.usage.waitMs;
        const price = reply.servedBy?.price ?? llm.price;
        cost += (reply.usage.inputTokens * price.input + reply.usage.outputTokens * price.output) / 1_000_000;
        if (reply.servedBy) served = { provider: reply.servedBy.provider, model: reply.servedBy.model };
        if (reply.resetProviderHistory) {
          for (const m of state.messages) if (m.role === 'assistant') delete m.provider;
        }
        const calls = reply.stop === 'tools' ? reply.toolCalls : [];
        if (calls.length === 0) {
          const content = reply.text.trim();
          // Some models now and then return nothing at all: no text, no tool call. Ask once more before giving up.
          if (!content && reply.stop !== 'refusal' && !emptyReply) {
            emptyReply = true;
            continue;
          }
          if (content) state.messages.push({ role: 'assistant', content: reply.text, ...(reply.provider ? { provider: reply.provider } : {}) });
          if (reply.stop === 'refusal' && !content) {
            const sorry = 'Sorry, I cannot help with that. I can help you find and order food.';
            streamed += sorry;
            emit({ type: 'text.delta', text: sorry });
            state.messages.push({ role: 'assistant', content: sorry });
          }
          finished = true;
          break;
        }
        state.messages.push({ role: 'assistant', content: reply.text, toolCalls: calls, ...(reply.provider ? { provider: reply.provider } : {}) });
        for (const call of calls) {
          if (finished) {
            // Every tool call needs a result, even ones skipped because the turn already ended.
            state.messages.push({ role: 'tool', toolCallId: call.id, name: call.name, isError: true, content: JSON.stringify({ error: { code: 'SKIPPED', message: 'Not run: the turn ended with a question to the user.' } }) });
            continue;
          }
          const result = await runTool(call);
          state.messages.push({ role: 'tool', toolCallId: call.id, name: call.name, content: result.content, ...(result.isError ? { isError: true } : {}) });
          if (result.endTurn) finished = true;
        }
      }

      // ---- wrap up --------------------------------------------------------------------------------------
      if (presentPreview && preview) {
        const swapped = askedForBlocked && !alternativesShownBefore;
        const lead = !swapped ? undefined : hinglish
          ? `Woh main order nahi kar sakta: ${askedForBlocked}. Maine sabse milta-julta safe dish chuna hai. Yeh raha aapka order`
          : `I cannot order that for you: ${askedForBlocked}. I picked the closest safe dish instead. Here is your order`;
        sayFinal(previewText(preview, lead, hinglish));
      }
      // The model was given a step to explain a swap or a block. The numbers still come from the server:
      // unless its text already states the total and asks, the app adds the summary and the question.
      else if (leanNow() && preview && !order && !clarify && state.pending?.confirmationId === preview.confirmation_id && !statesTotal(streamed, preview.total)) {
        sayFinal(previewText(preview, undefined, hinglish));
      }
      // The turn is over: its tool results shrink to stubs, once, and never change again.
      if (leanMode && editableHistory) {
        for (const m of state.messages.slice(messagesBefore)) {
          if (m.role === 'tool' && stubs.has(m.toolCallId)) m.content = stubs.get(m.toolCallId)!;
        }
      }
      let finalText = streamed.trim();
      if (!finalText && !clarify) {
        if (order) finalText = `Order ${order.order_id} is placed with ${order.restaurant.name}. Total ₹${order.total}, arriving in about ${order.eta_minutes} min.`;
        else if (second) finalText = `This order comes to ₹${second.total}. Nothing has been placed yet. Do you want me to go ahead?`;
        else if (preview) finalText = `Here is your order from ${preview.restaurant.name}: total ₹${preview.total}, about ${preview.eta_minutes} min. Shall I place it?`;
        else if (guardrails.length) finalText = guardrails[guardrails.length - 1]!.message;
        else finalText = emptyReply ? 'Sorry, I could not get an answer just now. Please send that again.' : 'Sorry, I did not catch that. Could you say it another way?';
        emit({ type: 'text.delta', text: finalText });
        state.messages.push({ role: 'assistant', content: finalText });
      } else if (!finished && !clarify) {
        const tail = '\n\nThat took more steps than I am allowed in one go. Tell me how you would like to continue.';
        finalText += tail;
        emit({ type: 'text.delta', text: tail });
        state.messages.push({ role: 'assistant', content: tail.trim() });
      }

      if (cartChanged || order) delete state.wantedQuantity;
      if (cartChanged || preview || order) state.alternativesShown = false;
      else if (lastSearch) state.alternativesShown = searchNeedsExplaining(lastSearch.data);
      // Offers: what "the first one" or a bare "yes" refers to next turn.
      if (cartChanged || preview || order) state.offers = [];
      else if (lastSearch) state.offers = offersFrom(lastSearch, parsed.quantity ?? state.wantedQuantity);
      // The wanted dish is from another restaurant than the cart: the next yes is about starting a new cart.
      state.replaceOffered = !cartChanged && !preview && !order && state.offers.length > 0 && guardrails.some((g) => g.code === 'CART_RESTAURANT_MISMATCH');

      const suggestions = clarify
        ? clarify.options
        : order
          ? ['Track my order']
          : second
            ? ['Yes, go ahead', 'No, cancel it']
            : preview
              ? ['Yes, place the order', 'No, not now']
              : state.replaceOffered
                ? ['Yes, start a new cart', 'No, keep my cart']
                : state.offers.slice(0, 3).map((o) => o.name);

      usage.latency_ms = Math.round(performance.now() - started);
      const fellBack = served.provider !== llm.provider || served.model !== llm.model;
      const notice = !fellBack ? undefined
        : served.provider === 'offline' ? 'The AI model is busy right now, so the built-in assistant answered this one.'
        : `The usual model is busy right now, so ${served.model} answered this one.`;
      usage.cost_usd = Number(cost.toFixed(6));

      const assistantItem: TranscriptItem = {
        kind: 'assistant', id: turnId, text: finalText, at: ctx.now().toISOString(), tools: traces,
        ...(preview ? { preview } : {}), ...(second ? { second_confirmation: second } : {}), ...(clarify ? { clarify } : {}), ...(order ? { order } : {}),
        ...(guardrails.length ? { guardrails } : {}), suggestions, usage, provider: served.provider, model: served.model, ...(notice ? { notice } : {}),
      };
      state.transcript.push(userItem, assistantItem);
      trim(state);
      await save(user.id, rowId, state);

      const resultText = finalText || clarify?.question || '';
      emit({ type: 'done', turn_id: turnId, text: resultText, suggestions, usage, provider: served.provider, model: served.model, ...(notice ? { notice } : {}) });
      return {
        turn_id: turnId, text: resultText, tools: traces, guardrails, suggestions, usage, cart: finalCart ?? cartAtStart,
        ...(preview ? { preview } : {}), ...(order ? { order } : {}), ...(clarify ? { clarify } : {}), ...(second ? { second_confirmation: second } : {}),
      };
    } catch (err) {
      // Keep the visible transcript honest, but do not keep a half-finished exchange in the model's history.
      state.messages.length = messagesBefore;
      state.pending = null;
      const message = err instanceof AppError ? err.message : 'Genie hit an unexpected problem. Please try again.';
      state.transcript.push(userItem, {
        kind: 'assistant', id: turnId, text: streamed.trim() ? `${streamed.trim()}\n\n(${message})` : message, at: ctx.now().toISOString(), tools: traces,
        ...(guardrails.length ? { guardrails } : {}), provider: llm.provider, model: llm.model,
      });
      trim(state);
      await save(user.id, rowId, state).catch(() => undefined);
      throw err;
    } finally {
      await mcp.close();
    }
  }

  function offersFrom(search: { tool: string; data: any }, quantity?: number): Offer[] {
    const offers: Offer[] = [];
    const q = quantity && quantity > 0 ? { quantity } : {};
    if (search.tool === 'get_menu') {
      const r = search.data.restaurant;
      for (const d of (search.data.recommended ?? []).slice(0, 3)) offers.push({ dish_id: d.dish_id, name: d.name, restaurant_id: r.restaurant_id, restaurant: r.name, price: d.price, ...q });
      return offers;
    }
    const source: any[] = search.data.alternatives?.length ? search.data.alternatives : (search.data.restaurants ?? []);
    for (const r of source.slice(0, 3)) {
      const d = r.matching_dishes?.[0];
      if (d) offers.push({ dish_id: d.dish_id, name: d.name, restaurant_id: r.restaurant_id, restaurant: r.name, price: d.price, ...q });
    }
    return offers;
  }

  function trim(state: SessionState): void {
    if (state.transcript.length > MAX_TRANSCRIPT_ITEMS) state.transcript = state.transcript.slice(-MAX_TRANSCRIPT_ITEMS);
    const userTurns = state.messages.reduce<number[]>((acc, m, i) => (m.role === 'user' ? [...acc, i] : acc), []);
    if (userTurns.length <= MAX_HISTORY_TURNS) return;
    // Dropping old turns edits the history, so replayed provider payloads (thinking blocks) are dropped with them.
    state.messages = state.messages.slice(userTurns[userTurns.length - KEEP_HISTORY_TURNS]);
    for (const m of state.messages as ChatMessage[]) if (m.role === 'assistant') delete m.provider;
  }

  return {
    provider: llm.provider,
    model: llm.model,
    runTurn,
    async history(user) {
      return (await load(user.id)).state.transcript;
    },
    suggestions(user) {
      return starterSuggestions(ctx.now(), user.diet, openCuisines(ctx, user.city), ctx.weather.peek(user.city), (text) => hasOrderableMatch(ctx, user, text));
    },
    async reset(user) {
      await ctx.db.query('DELETE FROM conversations WHERE user_id = $1', [user.id]);
    },
  };
}
