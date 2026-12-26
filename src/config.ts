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

export function resolveLlmConfig(env: NodeJS.ProcessEnv = process.env): LlmConfig {
  const explicit = (env.LLM_PROVIDER ?? '').trim().toLowerCase() as LlmProviderName | '';
  const order: Array<Exclude<LlmProviderName, 'offline'>> = ['anthropic', 'gemini', 'groq', 'openrouter', 'openai'];
  const keyFor = (p: Exclude<LlmProviderName, 'offline'>) =>
    PROVIDER_DEFAULTS[p].keyEnv.map((k) => (env[k] ?? '').trim()).find(Boolean) ?? '';

  let provider: LlmProviderName = 'offline';
  if (explicit === 'offline') provider = 'offline';
  else if (explicit && explicit in PROVIDER_DEFAULTS) provider = explicit;
  else provider = order.find((p) => keyFor(p)) ?? 'offline';

  if (provider === 'offline') {
    return { provider, model: 'rule-based-v1', apiKey: '', baseUrl: '', priceIn: 0, priceOut: 0, temperature: null, effort: 'low' };
  }
  const d = PROVIDER_DEFAULTS[provider];
  const model = (env.LLM_MODEL ?? '').trim() || d.model;
  if (!model) throw new Error(`LLM_MODEL is required when LLM_PROVIDER is ${provider}: set it to a model id from that provider's catalogue.`);
  const known = provider === 'anthropic' ? CLAUDE_PRICES.find(([re]) => re.test(model)) : undefined;
  const modelIsDefault = model === d.model;
  return {
    provider,
    model,
    apiKey: (env.LLM_API_KEY ?? '').trim() || keyFor(provider),
    baseUrl: (env.LLM_BASE_URL ?? '').trim() || d.baseUrl,
    priceIn: num(env.LLM_PRICE_IN, known ? known[1] : modelIsDefault ? d.priceIn : 0),
    priceOut: num(env.LLM_PRICE_OUT, known ? known[2] : modelIsDefault ? d.priceOut : 0),
    temperature: /^(none|off|default)$/i.test((env.LLM_TEMPERATURE ?? '').trim()) ? null : num(env.LLM_TEMPERATURE, 0.2),
    effort: (['low', 'medium', 'high', 'xhigh', 'max'] as const).find((e) => e === (env.LLM_EFFORT ?? '').trim().toLowerCase()) ?? 'low',
  };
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
    llm: resolveLlmConfig(env),
  };
}
