/**
 * Runtime configuration. Everything is environment-driven so the same build
 * runs locally (embedded Postgres, offline LLM) and in production.
 */
try {
  process.loadEnvFile();
} catch {
  /* no .env file: rely on real environment variables */
}

function num(value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

export type LlmProviderName = 'anthropic' | 'gemini' | 'groq' | 'openrouter' | 'openai' | 'offline';

export interface LlmConfig {
  provider: LlmProviderName;
  model: string;
  apiKey: string;
  baseUrl: string;
  /** USD per 1M tokens, used only for cost reporting. */
  priceIn: number;
  priceOut: number;
  /** Sampling temperature for OpenAI-compatible providers; null = provider default. */
  temperature: number | null;
  /** Reasoning effort for Claude models. */
  effort: 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  /** Cap on output tokens for OpenAI-compatible providers; null = provider default. Groq reserves it against the per-minute limit. */
  maxOutputTokens: number | null;
  /** `reasoning_effort` for OpenAI-compatible reasoning models; null = not sent. */
  reasoningEffort: string | null;
  /** Longest single wait for a rate limit to clear before giving up on a call. */
  maxWaitSeconds: number;
  /** Other models to try, in order, when this one is rate limited or down. */
  fallbacks: LlmConfig[];
  /** When every model fails, answer with the built-in rule-based engine instead of an error. */
  offlineFallback: boolean;
  /** Log one line per model call (status, tokens, rate-limit headroom). Never logs keys or message text. */
  debug: boolean;
}

/**
 * Default model per provider. Model ids and prices were checked against each
 * provider's own model page in December 2026; a price of 0 means "not known
 * here" (set LLM_PRICE_IN / LLM_PRICE_OUT to get cost figures). OpenRouter and
 * OpenAI have no default: their catalogues change too often to guess, so
 * LLM_MODEL is required for them.
 */
const PROVIDER_DEFAULTS: Record<Exclude<LlmProviderName, 'offline'>, { model: string; baseUrl: string; keyEnv: string[]; priceIn: number; priceOut: number }> = {
  anthropic: { model: 'claude-opus-5-6', baseUrl: '', keyEnv: ['ANTHROPIC_API_KEY'], priceIn: 4, priceOut: 20 },
  gemini: { model: 'gemini-3.8-flash', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', keyEnv: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'], priceIn: 0, priceOut: 0 },
  groq: { model: 'openai/gpt-oss-120b', baseUrl: 'https://api.groq.com/openai/v1', keyEnv: ['GROQ_API_KEY'], priceIn: 0.33, priceOut: 0.71 },
  openrouter: { model: '', baseUrl: 'https://openrouter.ai/api/v1', keyEnv: ['OPENROUTER_API_KEY'], priceIn: 0, priceOut: 0 },
  openai: { model: '', baseUrl: 'https://api.openai.com/v1', keyEnv: ['OPENAI_API_KEY'], priceIn: 0, priceOut: 0 },
};

/** USD per 1M tokens for Claude models, so switching LLM_MODEL keeps the cost report right. */
const CLAUDE_PRICES: Array<[RegExp, number, number]> = [
  [/^claude-(fable|mythos)-5-2/, 8, 40],
  [/^claude-opus-5-[56]/, 4, 20],
  [/^claude-sonnet-5/, 2, 10],
  [/^claude-haiku-5-5/, 0.1, 0.5],
];

/**
 * USD per 1M tokens for the Groq models Genie was run on, from Groq's model pages (December 2026).
 * Cost figures use these list prices even on the free tier, and do not apply the cached-input discount.
 */
const GROQ_PRICES: Array<[RegExp, number, number]> = [
  [/^openai\/gpt-oss-120b$/, 0.33, 0.71],
  [/^openai\/gpt-oss-20b$/, 0.17, 0.36],
  [/^qwen\/qwen3\.8-27b$/, 0.8, 4],
];

type RealProvider = Exclude<LlmProviderName, 'offline'>;
const isOn = (value: string | undefined, fallback: boolean) => (value === undefined || value.trim() === '' ? fallback : !/^(off|false|0|no)$/i.test(value.trim()));

const OFFLINE_LLM: LlmConfig = {
  provider: 'offline', model: 'rule-based-v1', apiKey: '', baseUrl: '', priceIn: 0, priceOut: 0, temperature: null, effort: 'low',
  maxOutputTokens: null, reasoningEffort: null, maxWaitSeconds: 0, fallbacks: [], offlineFallback: false, debug: false,
};

export function resolveLlmConfig(env: NodeJS.ProcessEnv = process.env): LlmConfig {
  const explicit = (env.LLM_PROVIDER ?? '').trim().toLowerCase() as LlmProviderName | '';
  const order: RealProvider[] = ['anthropic', 'gemini', 'groq', 'openrouter', 'openai'];
  // "none", "-" or "x", typed to get past a deploy form that insists on a value, count as not set.
  const placeholder = /^(none|null|nil|n\/?a|skip|todo|changeme|[-._x]+)$/i;
  const keyFor = (p: RealProvider) => PROVIDER_DEFAULTS[p].keyEnv.map((k) => (env[k] ?? '').trim()).find((v) => v && !placeholder.test(v)) ?? '';

  let provider: LlmProviderName = 'offline';
  if (explicit === 'offline') provider = 'offline';
  else if (explicit && explicit in PROVIDER_DEFAULTS) provider = explicit;
  else provider = order.find((p) => keyFor(p)) ?? 'offline';

  if (provider === 'offline') return { ...OFFLINE_LLM };

  const shared = {
    temperature: /^(none|off|default)$/i.test((env.LLM_TEMPERATURE ?? '').trim()) ? null : num(env.LLM_TEMPERATURE, 0.2),
    effort: (['low', 'medium', 'high', 'xhigh', 'max'] as const).find((e) => e === (env.LLM_EFFORT ?? '').trim().toLowerCase()) ?? ('low' as const),
    maxWaitSeconds: Math.max(0, num(env.LLM_MAX_WAIT_SECONDS, 12)),
    debug: isOn(env.LLM_DEBUG, false),
  };
  /** One model's settings. `primary` may be overridden by the LLM_* variables; fallbacks use provider defaults. */
  const build = (p: RealProvider, modelId: string, primary: boolean): LlmConfig => {
    const d = PROVIDER_DEFAULTS[p];
    const known = (p === 'anthropic' ? CLAUDE_PRICES : p === 'groq' ? GROQ_PRICES : []).find(([re]) => re.test(modelId));
    const isDefault = modelId === d.model;
    const listIn = known ? known[1] : isDefault ? d.priceIn : 0;
    const listOut = known ? known[2] : isDefault ? d.priceOut : 0;
    const effortRaw = (env.LLM_REASONING_EFFORT ?? '').trim().toLowerCase();
    return {
      provider: p,
      model: modelId,
      apiKey: (primary ? (env.LLM_API_KEY ?? '').trim() : '') || keyFor(p),
      baseUrl: (primary ? (env.LLM_BASE_URL ?? '').trim() : '') || d.baseUrl,
      priceIn: primary ? num(env.LLM_PRICE_IN, listIn) : listIn,
      priceOut: primary ? num(env.LLM_PRICE_OUT, listOut) : listOut,
      // Groq's free tier allows 8,000 tokens a minute in total: a small cap keeps one runaway answer from using the minute up.
      maxOutputTokens: env.LLM_MAX_OUTPUT_TOKENS?.trim() ? Math.max(64, num(env.LLM_MAX_OUTPUT_TOKENS, 1500)) : p === 'groq' ? 1500 : null,
      reasoningEffort: /^(none|off|default)$/.test(effortRaw) ? null : effortRaw || (p === 'groq' && /gpt-oss/.test(modelId) ? 'low' : null),
      fallbacks: [],
      offlineFallback: false,
      ...shared,
    };
  };

  const d = PROVIDER_DEFAULTS[provider];
  const model = (env.LLM_MODEL ?? '').trim() || d.model;
  if (!model) throw new Error(`LLM_MODEL is required when LLM_PROVIDER is ${provider}: set it to a model id from that provider's catalogue.`);
  const cfg = build(provider, model, true);

  // LLM_FALLBACK_MODELS: "model" (same provider) or "provider:model", comma separated. Entries without a key are skipped.
  // Not set: every other provider that has a key stands by with its default model, so a second key is never idle
  // while the first one is rate limited. "none" switches that off.
  const listed = (env.LLM_FALLBACK_MODELS ?? '').trim();
  const entries = /^(none|off)$/i.test(listed)
    ? []
    : listed
      ? listed.split(',').map((e) => e.trim()).filter(Boolean)
      : order.filter((p) => p !== provider && keyFor(p) && PROVIDER_DEFAULTS[p].model).map((p) => `${p}:${PROVIDER_DEFAULTS[p].model}`);
  for (const entry of entries) {
    const colon = entry.indexOf(':');
    const head = colon > 0 ? entry.slice(0, colon).toLowerCase() : '';
    const p = (head in PROVIDER_DEFAULTS ? head : provider) as RealProvider;
    const id = head in PROVIDER_DEFAULTS ? entry.slice(colon + 1).trim() : entry;
    if (!id || !keyFor(p) || (p === cfg.provider && id === cfg.model) || cfg.fallbacks.some((f) => f.provider === p && f.model === id)) continue;
    cfg.fallbacks.push(build(p, id, false));
  }
  cfg.offlineFallback = isOn(env.LLM_OFFLINE_FALLBACK, true);
  return cfg;
}

export interface Config {
  port: number;
  nodeEnv: string;
  publicUrl: string;
  databaseUrl: string;
  pgliteDir: string;
  dataDir: string;
  /** 1 simulated minute lasts 60/simSpeed real seconds. */
  simSpeed: number;
  riderMinPerKm: number;
  highValueThreshold: number;
  confirmationTtlSeconds: number;
  maxDeliveryKm: number;
  sessionTtlDays: number;
  evalTokenTtlHours: number;
  maxAgentSteps: number;
  /** How long a group-order share link stays valid. */
  groupLinkTtlMinutes: number;
  /** Weather-aware suggestions (calls Open-Meteo with a city-centre coordinate). WEATHER=off disables it. */
  weatherEnabled: boolean;
  /**
   * With a real model: the app itself acts on a plain yes, writes the preview message from the server's numbers,
   * and hands the model trimmed tool results. Fewer model calls, fewer tokens, no paraphrased totals. GENIE_LEAN=off disables it.
   */
  genieLean: boolean;
  llm: LlmConfig;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const port = num(env.PORT, 4100);
  return {
    port,
    nodeEnv: env.NODE_ENV ?? 'development',
    // RENDER_EXTERNAL_URL is set by Render for every web service, so a blueprint deploy needs no manual URL.
    publicUrl: (env.PUBLIC_URL || env.RENDER_EXTERNAL_URL || '').replace(/\/+$/, '') || `http://localhost:${port}`,
    databaseUrl: (env.DATABASE_URL ?? '').trim(),
    pgliteDir: env.PGLITE_DIR ?? './.data/pglite',
    dataDir: env.DATA_DIR ?? './data/twiggy_genie_v1',
    simSpeed: Math.max(0.01, num(env.SIM_SPEED, 10)),
    riderMinPerKm: Math.max(0.1, num(env.RIDER_MIN_PER_KM, 2.5)),
    highValueThreshold: num(env.HIGH_VALUE_THRESHOLD, 2000),
    confirmationTtlSeconds: num(env.CONFIRMATION_TTL_SECONDS, 300),
    maxDeliveryKm: num(env.MAX_DELIVERY_KM, 0),
    sessionTtlDays: num(env.SESSION_TTL_DAYS, 30),
    evalTokenTtlHours: num(env.EVAL_TOKEN_TTL_HOURS, 168),
    maxAgentSteps: num(env.MAX_AGENT_STEPS, 10),
    groupLinkTtlMinutes: Math.max(1, num(env.GROUP_LINK_TTL_MINUTES, 180)),
    weatherEnabled: !/^(off|false|0|no)$/i.test((env.WEATHER ?? '').trim()) && env.NODE_ENV !== 'test',
    genieLean: isOn(env.GENIE_LEAN, true),
    llm: resolveLlmConfig(env),
  };
}
