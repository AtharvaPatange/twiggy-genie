/**
 * Claude adapter, on the official Anthropic SDK.
 *
 * Two things shape it:
 *  - Thinking is adaptive and its blocks are replayed verbatim. A thinking
 *    block is only valid in the conversation that produced it, so `system` and
 *    `tools` never change mid-conversation and the history is append-only (the
 *    orchestrator guarantees that; volatile state rides in user messages).
 *  - Tool calls are executed only when stop_reason is "tool_use". A response
 *    cut short (max_tokens, refusal) may hold a half-written call.
 */
import Anthropic from '@anthropic-ai/sdk';
import type { LlmConfig } from '../../config.js';
import { AppError } from '../../domain/errors.js';
import type { ChatMessage, LlmClient, LlmRequest, LlmTurn, ToolCall } from '../types.js';

const PROVIDER_TAG = 'anthropic';

/** Models that take adaptive thinking + output_config.effort. Older ones get neither. */
const ADAPTIVE = /^claude-(fable|mythos|opus-(4-[678]|5)|sonnet-(4-6|5)|haiku-5)/;
/** Models with server-side refusal fallbacks. */
const FALLBACK_CAPABLE = /^claude-(fable-5-[12]|opus-5(-[56])?|sonnet-5-[56])$/;

function toWire(messages: ChatMessage[], replayRaw: boolean): Anthropic.Beta.BetaMessageParam[] {
  const out: Anthropic.Beta.BetaMessageParam[] = [];
  let pendingResults: Anthropic.Beta.BetaToolResultBlockParam[] = [];
  const flush = () => {
    if (pendingResults.length) out.push({ role: 'user', content: pendingResults });
    pendingResults = [];
  };
  for (const m of messages) {
    if (m.role === 'tool') {
      pendingResults.push({ type: 'tool_result', tool_use_id: m.toolCallId, content: m.content, ...(m.isError ? { is_error: true } : {}) });
      continue;
    }
    flush();
    if (m.role === 'user') {
      out.push({ role: 'user', content: m.content });
      continue;
    }
    if (replayRaw && m.provider?.name === PROVIDER_TAG) {
      out.push({ role: 'assistant', content: m.provider.data as Anthropic.Beta.BetaContentBlockParam[] });
      continue;
    }
    const blocks: Anthropic.Beta.BetaContentBlockParam[] = [];
    if (m.content) blocks.push({ type: 'text', text: m.content });
    for (const c of m.toolCalls ?? []) blocks.push({ type: 'tool_use', id: c.id, name: c.name, input: c.args });
    if (blocks.length) out.push({ role: 'assistant', content: blocks });
  }
  flush();
  return out;
}

export class AnthropicClient implements LlmClient {
  readonly provider = 'anthropic';
  readonly model: string;
  readonly price: { input: number; output: number };
  private readonly client: Anthropic;

  constructor(private readonly cfg: LlmConfig) {
    this.model = cfg.model;
    this.price = { input: cfg.priceIn, output: cfg.priceOut };
    this.client = new Anthropic({ ...(cfg.apiKey ? { apiKey: cfg.apiKey } : {}), ...(cfg.baseUrl ? { baseURL: cfg.baseUrl } : {}) });
  }

  async complete(req: LlmRequest): Promise<LlmTurn> {
    const hasRaw = req.messages.some((m) => m.role === 'assistant' && m.provider?.name === PROVIDER_TAG);
    try {
      return await this.call(req, true);
    } catch (err) {
      // A 400 while replaying thinking blocks usually means the history no longer matches the one that produced
      // them. The documented recovery is to drop the thinking blocks and retry once.
      if (err instanceof Anthropic.BadRequestError && hasRaw) {
        console.warn('[llm] anthropic 400 with replayed thinking blocks; retrying once without them');
        try {
          return { ...(await this.call(req, false)), resetProviderHistory: true } as LlmTurn;
        } catch (retryErr) {
          throw this.wrap(retryErr);
        }
      }
      throw this.wrap(err);
    }
  }

  private async call(req: LlmRequest, replayRaw: boolean): Promise<LlmTurn> {
    const adaptive = ADAPTIVE.test(this.model);
    const fallbacks = FALLBACK_CAPABLE.test(this.model) && (process.env.LLM_FALLBACKS ?? '').toLowerCase() !== 'off';
    const stream = this.client.beta.messages.stream(
      {
        model: this.model,
        max_tokens: 4096,
        system: [{ type: 'text', text: req.system, cache_control: { type: 'ephemeral' } }],
        tools: req.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.inputSchema as Anthropic.Beta.BetaTool.InputSchema })),
        messages: toWire(req.messages, replayRaw),
        ...(adaptive ? { thinking: { type: 'adaptive' as const }, output_config: { effort: this.cfg.effort } } : {}),
        ...(fallbacks ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' as const } : {}),
      },
      { signal: req.signal },
    );
    stream.on('text', (delta) => req.onText?.(delta));
    const message = await stream.finalMessage();

    const text = message.content.map((b) => (b.type === 'text' ? b.text : '')).join('');
    const runnable = message.stop_reason === 'tool_use';
    const toolCalls: ToolCall[] = runnable
      ? message.content.flatMap((b) => (b.type === 'tool_use' ? [{ id: b.id, name: b.name, args: (b.input ?? {}) as Record<string, unknown> }] : []))
      : [];
    const u = message.usage;
    return {
      text,
      toolCalls,
      usage: { inputTokens: u.input_tokens + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0), outputTokens: u.output_tokens },
      stop: runnable ? 'tools' : message.stop_reason === 'refusal' ? 'refusal' : message.stop_reason === 'max_tokens' ? 'length' : 'end',
      // Only a complete turn is replayed raw: a truncated one could carry a tool_use with no matching result.
      ...(runnable || message.stop_reason === 'end_turn' ? { provider: { name: PROVIDER_TAG, data: message.content } } : {}),
    };
  }

  private wrap(err: unknown): unknown {
    if (err instanceof Anthropic.APIUserAbortError) return err;
    if (err instanceof Anthropic.AuthenticationError) return new AppError('LLM_ERROR', 'The Anthropic credentials were rejected. Check ANTHROPIC_API_KEY.');
    if (err instanceof Anthropic.RateLimitError) return new AppError('LLM_ERROR', 'Claude is rate limited right now. Try again in a moment.');
    if (err instanceof Anthropic.APIError) {
      console.error(`[llm] anthropic ${err.status}: ${err.message}`);
      return new AppError('LLM_ERROR', `The Claude model call failed (HTTP ${err.status ?? 'network'}).`, { details: { status: err.status } });
    }
    return err;
  }
}
