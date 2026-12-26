/**
 * Wire types, copied from the backend (the source of truth):
 *   src/http/api.ts, src/agent/types.ts, src/commerce/{cart,orders,guardrails}.ts, src/auth/service.ts
 */

export type Diet = 'veg' | 'jain' | 'eggetarian' | 'nonveg' | 'vegan';
export type VegType = 'veg' | 'egg' | 'nonveg';
export type OrderStatus = 'PLACED' | 'ACCEPTED' | 'PREPARING' | 'OUT_FOR_DELIVERY' | 'DELIVERED' | 'CANCELLED';

export interface ApiErrorBody {
  error: { code: string; message: string; hint?: string; details?: Record<string, unknown> };
}

// ------------------------------------------------------------------- meta
export interface Meta {
  name: string;
  cities: string[];
  cuisines: string[];
  diets: string[];
  allergens: string[];
  rules: {
    second_confirmation_above: number;
    confirmation_valid_seconds: number;
    delivery_fee: number;
    simulation_speed: number;
  };
  genie: { provider: string; model: string; offline: boolean };
  mcp_url: string;
}

// ------------------------------------------------------------------- auth
export interface PublicUser {
  id: string;
  email: string;
  name: string;
  diet: Diet;
  allergens: string[];
  budget: number | null;
  city: string;
  address: string;
}

export interface SignupInput {
  email: string;
  password: string;
  name: string;
  city: string;
  address: string;
  diet: string;
  allergens: string[];
  budget: number | null;
}

export interface DemoInput {
  diet?: string;
  allergens?: string[];
  city?: string;
  budget?: number | null;
}

export interface ProfilePatch {
  name?: string;
  city?: string;
  address?: string;
  diet?: string;
  allergens?: string[];
  budget?: number | null;
}

export interface TokenInfo {
  id: string;
  label: string;
  created_at: string;
  last_used_at: string | null;
  expires_at: string | null;
}

export interface IssuedToken {
  id: string;
  token: string;
  label: string;
  mcp_url: string;
  note: string;
}

// ------------------------------------------------------------------- cart
export interface BudgetCheck {
  /** The limit that applies, in rupees; null when neither the request nor the profile sets one. */
  limit: number | null;
  source: 'request' | 'profile' | 'none';
  within_budget: boolean;
  exceeded_by: number;
}

export interface CartItemView {
  dish_id: string;
  name: string;
  quantity: number;
  unit_price: number;
  line_total: number;
  veg_type: string;
  jain_friendly: boolean;
  spice_level: number;
  allergens: string[];
  prep_minutes: number;
  /** Present only if the item no longer passes the user's guardrails (e.g. the profile changed). */
  issues?: string[];
}

export interface RestaurantRef {
  restaurant_id: string;
  name: string;
  cuisine: string;
  city: string;
  is_open: boolean;
}

export interface CartView {
  restaurant: RestaurantRef | null;
  items: CartItemView[];
  item_count: number;
  subtotal: number;
  delivery_fee: number;
  total: number;
  /** Slowest item's prep time + travel; null for an empty cart. */
  eta_minutes: number | null;
  budget: BudgetCheck;
  requires_second_confirmation: boolean;
  second_confirmation_reasons: string[];
  warnings: string[];
}

// ----------------------------------------------------------------- orders
export interface PreviewView {
  confirmation_id: string;
  expires_at: string;
  expires_in_seconds: number;
  restaurant: RestaurantRef;
  items: CartItemView[];
  item_count: number;
  subtotal: number;
  delivery_fee: number;
  total: number;
  eta_minutes: number;
  delivery_address: { address: string; city: string };
  budget: BudgetCheck;
  requires_second_confirmation: boolean;
  second_confirmation_reasons: string[];
  next_step: string;
}

export interface OrderItemView {
  dish_id: string;
  name: string;
  quantity: number;
  unit_price: number;
  line_total: number;
  veg_type: string;
  allergens: string[];
}

export interface OrderView {
  order_id: string;
  status: OrderStatus;
  restaurant: { restaurant_id: string; name: string };
  items: OrderItemView[];
  subtotal: number;
  delivery_fee: number;
  total: number;
  placed_at: string;
  eta_minutes: number;
  estimated_delivery_at: string;
  /** Simulated minutes until delivery; 0 once delivered or cancelled. */
  minutes_remaining: number;
  delivery_address: { address: string; city: string };
  can_cancel: boolean;
  timeline: Array<{ status: OrderStatus; at: string; reached: boolean }>;
  cancelled_at?: string;
  cancel_reason?: string;
  /** How fast the simulator runs: 1 simulated minute lasts 60/speed real seconds. */
  simulation_speed: number;
}

export interface CancelResult {
  order: OrderView;
  refund: { amount: number; status: string };
}

// ------------------------------------------------------------------ Genie
export interface ToolTrace {
  id: string;
  name: string;
  label: string;
  args: Record<string, unknown>;
  ok: boolean;
  ms: number;
  summary: string;
  code?: string;
  result?: unknown;
}

export interface TurnUsage {
  input_tokens: number;
  output_tokens: number;
  cost_usd: number;
  llm_calls: number;
  tool_calls: number;
  latency_ms: number;
  /** Part of latency_ms spent waiting for the model provider's rate limit to clear. */
  rate_limit_wait_ms?: number;
  cached_input_tokens?: number;
}

export interface SecondConfirmation {
  total: number;
  reasons: string[];
  message: string;
}

export interface Clarification {
  question: string;
  options: string[];
}

export interface Guardrail {
  code: string;
  message: string;
}

export interface UserTranscriptItem {
  kind: 'user';
  id: string;
  text: string;
  at: string;
}

export interface AssistantTranscriptItem {
  kind: 'assistant';
  id: string;
  text: string;
  at: string;
  tools: ToolTrace[];
  preview?: PreviewView;
  second_confirmation?: SecondConfirmation;
  clarify?: Clarification;
  order?: OrderView;
  guardrails?: Guardrail[];
  suggestions?: string[];
  usage?: TurnUsage;
  provider?: string;
  model?: string;
  /** A one-line note about how this reply was produced, e.g. that a fallback model answered. */
  notice?: string;
}

/** What GET /api/chat/history returns and what the server persists. */
export type TranscriptItem = UserTranscriptItem | AssistantTranscriptItem;

export interface WeatherNow {
  temp_c: number;
  condition: string;
  summary: string;
}

export interface ChatHistory {
  items: TranscriptItem[];
  suggestions: string[];
  /** One line about the weather in the user's city, or null when it is not known. */
  headline?: string | null;
  weather?: WeatherNow | null;
}

/** Events streamed by POST /api/chat. */
export type GenieEvent =
  | { type: 'turn.start'; turn_id: string; provider: string; model: string }
  | { type: 'text.delta'; text: string }
  | { type: 'tool.start'; id: string; name: string; label: string; args: Record<string, unknown> }
  | { type: 'tool.result'; id: string; name: string; ok: boolean; ms: number; summary: string; code?: string; result?: unknown }
  | { type: 'cart'; cart: CartView }
  | { type: 'preview'; preview: PreviewView }
  | { type: 'second_confirmation'; total: number; reasons: string[]; message: string }
  | { type: 'clarify'; question: string; options: string[] }
  | { type: 'order'; order: OrderView }
  | { type: 'guardrail'; code: string; message: string }
  | { type: 'done'; turn_id: string; text: string; suggestions: string[]; usage: TurnUsage; provider?: string; model?: string; notice?: string }
  | { type: 'error'; code: string; message: string };

/** Events pushed by GET /api/events. */
export type PushEvent =
  | { type: 'cart.updated'; cart: CartView }
  | { type: 'order.updated'; order: OrderView }
  | { type: 'group.updated'; added: GroupActivity; cart_total: number };

// ----------------------------------------------------------- group orders
/** The host's share link. Anyone holding it can add dishes to the host's cart, and nothing else. */
export interface ShareLink {
  code: string;
  url: string;
  expires_at: string;
}

export interface GroupActivity {
  guest: string;
  dish_id: string;
  dish: string;
  quantity: number;
  at: string;
}

export interface ShareState {
  share: ShareLink | null;
  activity: GroupActivity[];
}

export interface GroupMenuItem {
  dish_id: string;
  name: string;
  price: number;
  veg_type: string;
  spice_level: number;
  rating: number;
  /** false: this dish cannot go in this group order. The server gives guests no reason, on purpose. */
  available: boolean;
}

/** What a guest sees at /g/<code>. */
export interface GroupView {
  host: string;
  city: string;
  restaurant: { restaurant_id: string; name: string; cuisine: string; rating: number; is_open: boolean } | null;
  items: Array<{ dish_id: string; name: string; quantity: number; unit_price: number; line_total: number; veg_type: string }>;
  item_count: number;
  total: number;
  menu: GroupMenuItem[];
  activity: GroupActivity[];
  expires_at: string;
  max_quantity_per_add: number;
  note: string;
}

// ------------------------------------------------------- client-only shapes
/** A tool step as rendered: a persisted trace, or one that is still running. */
export interface ToolStep extends ToolTrace {
  running?: boolean;
}

/**
 * The live assistant message has the same shape as a persisted one, plus the
 * transient flags the UI needs while a turn is streaming.
 */
export interface AssistantItem extends Omit<AssistantTranscriptItem, 'tools'> {
  tools: ToolStep[];
  /** True while the turn is still streaming. */
  streaming?: boolean;
  /** Set when the turn ended with an error (shown inline, in place of or after the text). */
  failed?: boolean;
}

/** A line the app itself adds to the conversation, e.g. a pushed order status change. */
export interface SystemItem {
  kind: 'system';
  id: string;
  text: string;
  at: string;
  tone: 'info' | 'success' | 'warning';
}

export type ChatItem = UserTranscriptItem | AssistantItem | SystemItem;
