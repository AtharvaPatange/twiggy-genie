/**
 * Provider-neutral conversation types. The orchestrator works only with these;
 * each LLM adapter translates to and from its own wire format.
 */
import type { Weather } from '../weather.js';
import type { CartView } from '../commerce/cart.js';
import type { OrderView, PreviewView } from '../commerce/orders.js';

export interface ToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

export type ChatMessage =
  | { role: 'user'; content: string }
  | {
      role: 'assistant';
      content: string;
      toolCalls?: ToolCall[];
      /** Raw provider payload (e.g. Anthropic content blocks incl. thinking) replayed verbatim to the same provider. */
      provider?: { name: string; data: unknown };
    }
  | { role: 'tool'; toolCallId: string; name: string; content: string; isError?: boolean };

export interface ToolSpec {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  /** Input tokens the provider served from its prompt cache (already counted in inputTokens). */
  cachedTokens?: number;
  /** Time spent waiting for a rate limit to clear, not thinking. */
  waitMs?: number;
}

export interface LlmTurn {
  text: string;
  toolCalls: ToolCall[];
  usage: Usage;
  provider?: { name: string; data: unknown };
  /** 'tools' = the model wants tool results; anything else ends the turn. */
  stop: 'end' | 'tools' | 'length' | 'refusal';
  /** Set when the adapter had to drop replayed provider payloads; the orchestrator then forgets them too. */
  resetProviderHistory?: boolean;
  /** Which model actually answered, when it is not the configured one (a fallback took over). */
  servedBy?: { provider: string; model: string; price: { input: number; output: number } };
}

/** What the app knows about the conversation, computed in code. Real LLMs get it as text; the offline engine reads it directly. */
export interface TurnContext {
  turn: number;
  userText: string;
  affirmative: boolean;
  negative: boolean;
  profile: { diet: string; allergens: string[]; budget: number | null; city: string };
  cart: CartView;
  pending: PendingConfirmation | null;
  offers: Offer[];
  constraints: OrderConstraints;
  mealTime: string;
  /** Cuisines with at least one open restaurant in the user's city. */
  cuisines: string[];
  /** Current weather in the user's city, when known. Colours suggestions only. */
  weather?: Weather | null;
  /** True if the assistant's previous message was a clarifying question. */
  answeringClarification: boolean;
  /** True if the previous turn ended on "that dish is from another restaurant than your cart": a yes now means start a new cart. */
  replaceOffered?: boolean;
  /** Portions the user asked for in an earlier message that are not in the cart yet. */
  wantedQuantity?: number;
  /** True when this message asks for food but names nothing to search on. */
  nothingToSearchOn?: boolean;
  /** Set when everything that matches the user's own words is blocked for them: the reason, with an example dish. */
  askedForBlocked?: string;
}

export interface LlmRequest {
  system: string;
  messages: ChatMessage[];
  tools: ToolSpec[];
  context: TurnContext;
  onText?: (delta: string) => void;
  signal?: AbortSignal;
  /** False once this turn holds tool results trimmed for a model: the rule-based engine can no longer take over mid-turn. */
  canSwitchEngine?: boolean;
  /** True when the rule-based engine answered an earlier step of this turn and should finish it. */
  preferOffline?: boolean;
}

export interface LlmClient {
  readonly provider: string;
  readonly model: string;
  /** USD per million tokens, for cost reporting. */
  readonly price: { input: number; output: number };
  complete(request: LlmRequest): Promise<LlmTurn>;
}

// ---------------------------------------------------------------------------
// Session state (persisted per user)
// ---------------------------------------------------------------------------
export interface PendingConfirmation {
  confirmationId: string;
  total: number;
  /** The turn in which the preview was produced. place_order is only allowed in a LATER turn. */
  issuedTurn: number;
  secondId?: string;
  secondIssuedTurn?: number;
  secondReasons?: string[];
}

/** Limits the user stated in their own words for the order being built. Applied in code, whatever the model does. */
export interface OrderConstraints {
  /** Cap on the order total, from the user's words ("under 300"). Lives as long as the cart does. */
  maxTotal?: number;
  /** Allergens the user mentioned in chat. Kept for the whole conversation: an allergy does not end with an order. */
  excludeAllergens: string[];
  /** A stricter diet the user asked for ("jain food today"). Lives as long as the cart does. */
  diet?: 'veg' | 'jain' | 'eggetarian' | 'vegan';
}

/** A dish the assistant offered, so "the first one" / "yes" can be resolved without guessing. */
export interface Offer {
  dish_id: string;
  name: string;
  restaurant_id: string;
  restaurant: string;
  price: number;
  quantity?: number;
}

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
  /** Wall-clock time for the turn, including any rate-limit waiting. */
  latency_ms: number;
  /** Part of latency_ms spent waiting for the provider's rate limit to clear. */
  rate_limit_wait_ms?: number;
  /** Part of input_tokens served from the provider's prompt cache. */
  cached_input_tokens?: number;
}

export type TranscriptItem =
  | { kind: 'user'; id: string; text: string; at: string }
  | {
      kind: 'assistant';
      id: string;
      text: string;
      at: string;
      tools: ToolTrace[];
      preview?: PreviewView;
      second_confirmation?: { total: number; reasons: string[]; message: string };
      clarify?: { question: string; options: string[] };
      order?: OrderView;
      guardrails?: Array<{ code: string; message: string }>;
      suggestions?: string[];
      usage?: TurnUsage;
      provider?: string;
      model?: string;
      /** A one-line note about how this reply was produced, e.g. that a fallback answered. */
      notice?: string;
    };

export interface SessionState {
  version: 1;
  turn: number;
  messages: ChatMessage[];
  transcript: TranscriptItem[];
  pending: PendingConfirmation | null;
  constraints: OrderConstraints;
  offers: Offer[];
  /** True if the assistant's last message was a clarifying question: it may not ask another one straight after. */
  lastWasClarification: boolean;
  /** True if the last turn stopped because the wanted dish is from a different restaurant than the cart. */
  replaceOffered?: boolean;
  /** How many portions the user asked for, until something is added to the cart ("10 biryanis" survives a clarifying question). */
  wantedQuantity?: number;
  /** True if the last turn already told the user that what they asked for is unavailable and showed alternatives. */
  alternativesShown?: boolean;
}

// ---------------------------------------------------------------------------
// Events streamed to the browser
// ---------------------------------------------------------------------------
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
