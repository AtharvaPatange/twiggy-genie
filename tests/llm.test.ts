/**
 * The parts that keep Genie answering on a small free tier: rate-limit waits,
 * pacing, the fallback chain, and the settings that drive them. No test here
 * reaches a network: every provider is a fake fetch or a fake client.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createGenie } from '../src/agent/genie.js';
import { FallbackClient } from '../src/agent/llm/fallback.js';
import { OfflineClient } from '../src/agent/llm/offline.js';
import { OpenAiCompatClient, parseDuration, salvageToolCalls } from '../src/agent/llm/openaiCompat.js';
import type { LlmClient, LlmRequest, LlmTurn, TurnContext } from '../src/agent/types.js';
import { resolveLlmConfig } from '../src/config.js';
import { AppError } from '../src/domain/errors.js';
import { world, type World } from './helpers.js';

const context = {} as TurnContext;
const frames = (chunks: unknown[]) => chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n';
const okBody = (text = 'Hi') => frames([{ choices: [{ delta: { content: text } }] }, { choices: [{ delta: {}, finish_reason: 'stop' }] }, { choices: [], usage: { prompt_tokens: 40, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 32 } } }]);
const cfg = (over: Record<string, unknown> = {}) =>
  ({ provider: 'groq', model: 'test-model', apiKey: 'sk-test-key', baseUrl: 'https://llm.invalid/v1', priceIn: 1, priceOut: 2, temperature: 0.2, effort: 'low', maxOutputTokens: 100, reasoningEffort: 'low', maxWaitSeconds: 2, fallbacks: [], offlineFallback: false, debug: false, ...over }) as any;
const ask = (client: LlmClient, over: Partial<LlmRequest> = {}) => client.complete({ system: 's', context, messages: [{ role: 'user', content: 'hello' }], tools: [], ...over });

/** A fetch that answers each call with the next scripted response. */
function scriptedFetch(responses: Array<() => Response>, seen: Array<Record<string, any>> = []) {
  let n = 0;
  return (async (_url: any, init: any) => {
    seen.push(JSON.parse(init.body));
    return (responses[Math.min(n++, responses.length - 1)]!)();
  }) as unknown as typeof fetch;
}
const sse = (headers: Record<string, string> = {}) => () => new Response(okBody(), { status: 200, headers: { 'Content-Type': 'text/event-stream', ...headers } });
const limited = (headers: Record<string, string>, body = '{"error":{"message":"Rate limit reached"}}') => () => new Response(body, { status: 429, headers });

describe('rate limits (OpenAI-compatible adapter)', () => {
  it('reads the durations providers use', () => {
    expect(parseDuration('7.66s')).toBe(7660);
    expect(parseDuration('2m59.56s')).toBe(179560);
    expect(parseDuration('350ms')).toBe(350);
    expect(parseDuration('1h2m')).toBe(3_720_000);
    expect(parseDuration('3')).toBe(3000);
    expect(parseDuration('')).toBeNull();
    expect(parseDuration('soon')).toBeNull();
  });

  it('waits out a 429 for as long as the provider asks, then answers, and reports the wait apart from the work', async () => {
    const seen: Array<Record<string, any>> = [];
    const client = new OpenAiCompatClient(cfg(), scriptedFetch([limited({ 'retry-after': '0.05' }), sse()], seen));
    const turn = await ask(client);
    expect(turn.text).toBe('Hi');
    expect(seen).toHaveLength(2);
    expect(turn.usage.waitMs).toBeGreaterThanOrEqual(50);
    expect(turn.usage).toMatchObject({ inputTokens: 40, outputTokens: 5, cachedTokens: 32 });
  });

  it('reads the wait from the error text when there is no header', async () => {
    const client = new OpenAiCompatClient(cfg(), scriptedFetch([limited({}, '{"error":{"message":"Rate limit reached. Please try again in 40ms. Need more tokens?"}}'), sse()]));
    expect((await ask(client)).usage.waitMs).toBeGreaterThanOrEqual(40);
  });

  it('gives up at once when the wait is longer than allowed, and says how long the provider wants', async () => {
    const seen: Array<Record<string, any>> = [];
    const client = new OpenAiCompatClient(cfg(), scriptedFetch([limited({ 'retry-after': '864' }, '{"error":{"message":"Rate limit reached on requests per day (RPD): Limit 100"}}')], seen));
    const err = await ask(client).catch((e) => e);
    expect(err).toBeInstanceOf(AppError);
    expect(err).toMatchObject({ code: 'LLM_ERROR', details: { status: 429, retry_after_ms: 864_000 } });
    expect(err.message).toMatch(/daily limit/);
    expect(seen).toHaveLength(1);
  });

  it('never puts the key in an error or a log line', async () => {
    const client = new OpenAiCompatClient(cfg(), scriptedFetch([() => new Response('{"error":{"message":"Invalid API Key sk-test-key"}}', { status: 401 })]));
    const err = await ask(client).catch((e) => e);
    expect(JSON.stringify({ m: err.message, d: err.details })).not.toContain('sk-test-key');
  });

  it('paces itself from the rate-limit headers instead of running into the limit', async () => {
    // 60,000 tokens a minute = 1 token per millisecond. The first answer leaves almost nothing in the bucket.
    const headers = { 'x-ratelimit-limit-tokens': '60000', 'x-ratelimit-remaining-tokens': '0' };
    const client = new OpenAiCompatClient(cfg({ maxOutputTokens: 60 }), scriptedFetch([sse(headers), sse(headers)]));
    const first = await ask(client);
    expect(first.usage.waitMs).toBeUndefined();
    const second = await ask(client);
    expect(second.usage.waitMs).toBeGreaterThan(50);
  });

  it('sends the output cap and reasoning effort only when they are configured', async () => {
    const seen: Array<Record<string, any>> = [];
    await ask(new OpenAiCompatClient(cfg(), scriptedFetch([sse()], seen)));
    expect(seen[0]).toMatchObject({ max_completion_tokens: 100, reasoning_effort: 'low' });
    await ask(new OpenAiCompatClient(cfg({ maxOutputTokens: null, reasoningEffort: null }), scriptedFetch([sse()], seen)));
    expect(seen[1]).not.toHaveProperty('max_completion_tokens');
    expect(seen[1]).not.toHaveProperty('reasoning_effort');
    expect(seen[1]).not.toHaveProperty('tools');
  });
});

describe('a tool call the provider rejected inside the stream', () => {
  const tools = [{ name: 'search_restaurants', description: 'd', inputSchema: { type: 'object', properties: {} } }];
  const reasoning = { choices: [{ delta: { reasoning: 'thinking', channel: 'analysis' } }] };
  const errorEvent = (error: Record<string, unknown>) => `data: ${JSON.stringify(reasoning)}\n\nevent: error\ndata: ${JSON.stringify({ error })}\n\n`;
  const rejected = (failed: string) => errorEvent({ message: 'Tool call validation failed: `/cuisine`: expected string, but got null', type: 'invalid_request_error', code: 'tool_use_failed', failed_generation: failed, status_code: 400 });
  const stream = (body: string) => scriptedFetch([() => new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })]);

  it('is recovered when it is a call to an offered tool, with the nulls dropped', async () => {
    const failed = JSON.stringify({ name: 'search_restaurants', arguments: { query: 'Spice House 7', cuisine: null, limit: 5, sort_by: 'relevance' } });
    const turn = await ask(new OpenAiCompatClient(cfg(), stream(rejected(failed))), { tools });
    expect(turn.stop).toBe('tools');
    expect(turn.toolCalls).toHaveLength(1);
    expect(turn.toolCalls[0]).toMatchObject({ name: 'search_restaurants', args: { query: 'Spice House 7', limit: 5, sort_by: 'relevance' } });
    expect(turn.toolCalls[0]!.args).not.toHaveProperty('cuisine');
    expect(turn.toolCalls[0]!.id).toMatch(/^call_/);
  });

  it('is not recovered when it names a tool that was not offered, or cannot be read', async () => {
    for (const failed of [JSON.stringify({ name: 'delete_everything', arguments: {} }), '<|channel|>commentary to=functions.search_restaurants {"query":', JSON.stringify({ name: 'search_restaurants', arguments: [1, 2] })]) {
      const turn = await ask(new OpenAiCompatClient(cfg(), stream(rejected(failed))), { tools });
      // An empty answer: the agent loop asks the model once more.
      expect(turn).toMatchObject({ text: '', toolCalls: [], stop: 'end' });
    }
    expect(salvageToolCalls({ code: 'rate_limit_exceeded', failed_generation: '{}' }, tools)).toBeNull();
  });

  it('any other error inside the stream fails the call, so another model can take it', async () => {
    const client = new OpenAiCompatClient(cfg(), stream(errorEvent({ message: 'upstream overloaded for key sk-test-key', code: 'service_unavailable', status_code: 503 })));
    const err = await ask(client, { tools }).catch((e) => e);
    expect(err).toMatchObject({ code: 'LLM_ERROR', details: { status: 503 } });
    expect(err.message).not.toContain('sk-test-key');
  });
});

/** A fake model that fails or answers on demand, and counts its calls. */
class FakeModel implements LlmClient {
  readonly provider = 'fake';
  readonly price = { input: 3, output: 4 };
  calls = 0;
  constructor(readonly model: string, private readonly behave: (n: number, req: LlmRequest) => LlmTurn | AppError) {}
  async complete(req: LlmRequest): Promise<LlmTurn> {
    const out = this.behave(this.calls++, req);
    if (out instanceof AppError) throw out;
    return out;
  }
}
const says = (text: string): LlmTurn => ({ text, toolCalls: [], usage: { inputTokens: 10, outputTokens: 2 }, stop: 'end' });
const busy = (retryAfterMs?: number) => new AppError('LLM_ERROR', 'rate limited', { details: { status: 429, ...(retryAfterMs ? { retry_after_ms: retryAfterMs } : {}) } });

describe('fallback chain', () => {
  it('hands the call to the next model and says which one answered', async () => {
    const a = new FakeModel('a', () => busy());
    const b = new FakeModel('b', () => says('from b'));
    const turn = await ask(new FallbackClient([a, b], null));
    expect(turn.text).toBe('from b');
    expect(turn.servedBy).toEqual({ provider: 'fake', model: 'b', price: { input: 3, output: 4 } });
  });

  it('leaves a failed model alone for as long as the provider asked, then tries it again', async () => {
    let now = 1_000_000;
    const a = new FakeModel('a', (n) => (n === 0 ? busy(60_000) : says('a is back')));
    const b = new FakeModel('b', () => says('from b'));
    const chain = new FallbackClient([a, b], null, () => now);
    expect((await ask(chain)).text).toBe('from b');
    expect((await ask(chain)).text).toBe('from b');
    expect(a.calls).toBe(1); // skipped while cooling down
    now += 61_000;
    const back = await ask(chain);
    expect(back.text).toBe('a is back');
    expect(back.servedBy).toBeUndefined();
  });

  it('lets the rule-based engine answer when every model is down, but only at the start of a turn', async () => {
    const chain = new FallbackClient([new FakeModel('a', () => busy())], new OfflineClient(0));
    await expect(ask(new FallbackClient([new FakeModel('a', () => busy())], new OfflineClient(0)), { canSwitchEngine: false })).rejects.toMatchObject({ code: 'LLM_ERROR' });
    await expect(ask(new FallbackClient([new FakeModel('a', () => busy())], null))).rejects.toMatchObject({ code: 'LLM_ERROR' });
    // With a real conversation context the offline engine takes the turn (checked end to end below).
    expect(chain.provider).toBe('fake');
  });

  it('does not retry elsewhere once part of an answer has been shown, or for errors that are not about the model', async () => {
    const half = new FakeModel('a', (_n, req) => {
      req.onText?.('Half an ans');
      return busy();
    });
    const b = new FakeModel('b', () => says('from b'));
    await expect(ask(new FallbackClient([half, b], null))).rejects.toMatchObject({ code: 'LLM_ERROR' });
    expect(b.calls).toBe(0);
    const broken = new FakeModel('a', () => new AppError('INTERNAL', 'bug'));
    await expect(ask(new FallbackClient([broken, b], null))).rejects.toMatchObject({ code: 'INTERNAL' });
    expect(b.calls).toBe(0);
  });
});

describe('model settings', () => {
  const env = { GROQ_API_KEY: 'gsk_test', GEMINI_API_KEY: '' };

  it('gives Groq a small output cap and low reasoning effort, and leaves other providers alone', () => {
    const groq = resolveLlmConfig({ ...env, LLM_PROVIDER: 'groq' });
    expect(groq).toMatchObject({ provider: 'groq', maxOutputTokens: 1500, reasoningEffort: 'low', offlineFallback: true, fallbacks: [] });
    const gemini = resolveLlmConfig({ GEMINI_API_KEY: 'g', LLM_PROVIDER: 'gemini' });
    expect(gemini).toMatchObject({ maxOutputTokens: null, reasoningEffort: null });
    expect(resolveLlmConfig({ ...env, LLM_PROVIDER: 'groq', LLM_MODEL: 'qwen/qwen3.8-27b' }).reasoningEffort).toBeNull();
  });

  it('builds the fallback chain from LLM_FALLBACK_MODELS and skips entries it cannot use', () => {
    const c = resolveLlmConfig({ ...env, LLM_PROVIDER: 'groq', LLM_FALLBACK_MODELS: 'openai/gpt-oss-20b, gemini:gemini-3.8-flash, openai/gpt-oss-20b, openai/gpt-oss-120b, anthropic:claude-opus-5-6', LLM_OFFLINE_FALLBACK: 'off' });
    // The second Gemini entry has no key, the third is a repeat, the fourth is the primary itself, the fifth has no key.
    expect(c.fallbacks.map((f) => `${f.provider}:${f.model}`)).toEqual(['groq:openai/gpt-oss-20b']);
    expect(c.offlineFallback).toBe(false);
    const both = resolveLlmConfig({ GROQ_API_KEY: 'k1', GEMINI_API_KEY: 'k2', LLM_PROVIDER: 'groq', LLM_FALLBACK_MODELS: 'gemini:gemini-3.8-flash' });
    expect(both.fallbacks[0]).toMatchObject({ provider: 'gemini', model: 'gemini-3.8-flash', apiKey: 'k2', baseUrl: expect.stringContaining('generativelanguage') });
  });

  it('a placeholder typed into a deploy form is not a key', () => {
    // Render asks for every key the blueprint lists; "none" in the ones you do not have must not pick that provider.
    const c = resolveLlmConfig({ ANTHROPIC_API_KEY: 'none', GEMINI_API_KEY: ' - ', GROQ_API_KEY: 'gsk_test', LLM_FALLBACK_MODELS: 'groq:openai/gpt-oss-20b,gemini:gemini-3.8-flash' });
    expect(c.provider).toBe('groq');
    expect(c.fallbacks.map((f) => `${f.provider}:${f.model}`)).toEqual(['groq:openai/gpt-oss-20b']);
    expect(resolveLlmConfig({ ANTHROPIC_API_KEY: 'x', GEMINI_API_KEY: 'N/A' }).provider).toBe('offline');
  });

  it('with several keys and no list, the other providers stand by; "none" switches that off', () => {
    const keys = { GEMINI_API_KEY: 'k1', GROQ_API_KEY: 'k2', OPENROUTER_API_KEY: 'k3' };
    const auto = resolveLlmConfig(keys);
    expect(auto.provider).toBe('gemini');
    // OpenRouter has no default model, so it cannot stand by without being named.
    expect(auto.fallbacks.map((f) => `${f.provider}:${f.model}`)).toEqual(['groq:openai/gpt-oss-120b']);
    expect(auto.fallbacks[0]).toMatchObject({ apiKey: 'k2', priceIn: 0.33, priceOut: 0.71 });
    expect(resolveLlmConfig({ ...keys, LLM_FALLBACK_MODELS: 'none' }).fallbacks).toEqual([]);
    expect(resolveLlmConfig({ ...keys, LLM_PROVIDER: 'groq' }).fallbacks.map((f) => f.provider)).toEqual(['gemini']);
  });

  it('LLM_PROVIDER=offline ignores any key that is set', () => {
    expect(resolveLlmConfig({ ...env, LLM_PROVIDER: 'offline' })).toMatchObject({ provider: 'offline', apiKey: '', fallbacks: [] });
  });
});

describe('Genie on a failing model', () => {
  let w: World;
  beforeAll(async () => {
    w = await world();
  });
  afterAll(() => w.close());

  it('answers with the built-in engine, finishes the turn with it, and says so', async () => {
    const user = await w.user({ diet: 'veg', allergens: [], city: 'Bengaluru' });
    const down = new FakeModel('primary', () => busy(120_000));
    const genie = createGenie(w.ctx, { llm: new FallbackClient([down], new OfflineClient(0)), lean: true });
    const r = await genie.runTurn(user, 'masala dosa');
    expect(r.preview).toBeDefined(); // the rule-based engine searched, added and previewed
    expect(down.calls).toBe(1); // asked once, then left alone for the rest of the turn
    const last = (await genie.history(user)).at(-1)!;
    expect(last).toMatchObject({ kind: 'assistant', provider: 'offline', model: 'rule-based-v1' });
    expect(last.kind === 'assistant' && last.notice).toMatch(/built-in assistant/);

    // The yes that follows is placed by code, with no model call at all.
    const yes = await genie.runTurn(user, 'yes');
    expect(yes.order).toMatchObject({ status: 'PLACED' });
    expect(down.calls).toBe(1);
  });

  it('shows the model error when there is no fallback, and keeps the conversation usable', async () => {
    const user = await w.user();
    let fail = true;
    const flaky = new FakeModel('flaky', () => (fail ? busy() : says('Hello again.')));
    const genie = createGenie(w.ctx, { llm: flaky });
    await expect(genie.runTurn(user, 'hi')).rejects.toMatchObject({ code: 'LLM_ERROR' });
    fail = false;
    expect((await genie.runTurn(user, 'hi')).text).toBe('Hello again.');
  });
});
