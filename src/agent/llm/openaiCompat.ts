/**
 * Adapter for providers that speak the OpenAI Chat Completions wire format
 * (Gemini's compatibility endpoint, Groq, OpenRouter, OpenAI). Streaming with
 * tool calls, plain fetch, no SDK.
 */
import { randomUUID } from 'node:crypto';
import type { LlmConfig } from '../../config.js';
import { AppError } from '../../domain/errors.js';
import type { ChatMessage, LlmClient, LlmRequest, LlmTurn, ToolCall } from '../types.js';

const PROVIDER_TAG = 'openai-compat';

interface RawToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
  /** Provider extras that must be echoed back (e.g. Gemini thought signatures). */
  extra_content?: unknown;
}

function toWire(system: string, messages: ChatMessage[]): unknown[] {
  const out: unknown[] = [{ role: 'system', content: system }];
  for (const m of messages) {
    if (m.role === 'user') out.push({ role: 'user', content: m.content });
    else if (m.role === 'tool') out.push({ role: 'tool', tool_call_id: m.toolCallId, content: m.content });
    else {
      const raw = m.provider?.name === PROVIDER_TAG ? (m.provider.data as { tool_calls?: RawToolCall[] }).tool_calls : undefined;
      const toolCalls: RawToolCall[] | undefined =
        raw ?? m.toolCalls?.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.args) } }));
      if (!m.content && !toolCalls?.length) continue;
      out.push({ role: 'assistant', content: m.content || null, ...(toolCalls?.length ? { tool_calls: toolCalls } : {}) });
    }
  }
  return out;
}

function safeJson(text: string): Record<string, unknown> {
  try {
    const v = JSON.parse(text || '{}');
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class OpenAiCompatClient implements LlmClient {
  readonly provider: string;
  readonly model: string;
  readonly price: { input: number; output: number };

  constructor(private readonly cfg: LlmConfig, private readonly fetchImpl: typeof fetch = fetch) {
    this.provider = cfg.provider;
    this.model = cfg.model;
    this.price = { input: cfg.priceIn, output: cfg.priceOut };
  }

  async complete(req: LlmRequest): Promise<LlmTurn> {
    const body = {
      model: this.model,
      stream: true,
      stream_options: { include_usage: true },
      messages: toWire(req.system, req.messages),
      tools: req.tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.inputSchema } })),
      tool_choice: 'auto',
      ...(this.cfg.temperature !== null ? { temperature: this.cfg.temperature } : {}),
    };

    let res: Response | undefined;
    for (let attempt = 0; ; attempt++) {
      try {
        res = await this.fetchImpl(`${this.cfg.baseUrl.replace(/\/+$/, '')}/chat/completions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.cfg.apiKey}` },
          body: JSON.stringify(body),
          signal: req.signal,
        });
      } catch (err) {
        if (req.signal?.aborted) throw err;
        if (attempt >= 2) throw new AppError('LLM_ERROR', `Could not reach the ${this.provider} API.`);
        await sleep(400 * 2 ** attempt);
        continue;
      }
      // Retry only before any output has been streamed: rate limits and transient server errors.
      if ((res.status === 429 || res.status >= 500) && attempt < 2) {
        const retryAfter = Number(res.headers.get('retry-after'));
        await sleep(Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter, 8) * 1000 : 600 * 2 ** attempt);
        continue;
      }
      break;
    }
    if (!res.ok || !res.body) {
      const detail = (await res.text().catch(() => '')).slice(0, 300);
      const why = res.status === 401 || res.status === 403 ? 'the API key was rejected' : res.status === 429 ? 'the rate limit was hit' : `HTTP ${res.status}`;
      console.error(`[llm] ${this.provider} ${res.status}: ${detail}`);
      throw new AppError('LLM_ERROR', `The ${this.provider} model call failed: ${why}.`, { details: { status: res.status } });
    }

    let text = '';
    let finish = '';
    let usage = { inputTokens: 0, outputTokens: 0 };
    const calls = new Map<number, RawToolCall>();

    const handle = (chunk: any) => {
      const u = chunk.usage ?? chunk.x_groq?.usage;
      if (u) usage = { inputTokens: u.prompt_tokens ?? usage.inputTokens, outputTokens: u.completion_tokens ?? usage.outputTokens };
      const choice = chunk.choices?.[0];
      if (!choice) return;
      if (choice.finish_reason) finish = choice.finish_reason;
      const delta = choice.delta ?? {};
      if (typeof delta.content === 'string' && delta.content) {
        text += delta.content;
        req.onText?.(delta.content);
      }
      for (const tc of delta.tool_calls ?? []) {
        const index = typeof tc.index === 'number' ? tc.index : calls.size;
        let call = calls.get(index);
        if (!call) {
          call = { id: tc.id || `call_${randomUUID().slice(0, 12)}`, type: 'function', function: { name: '', arguments: '' } };
          calls.set(index, call);
        }
        if (tc.id) call.id = tc.id;
        if (tc.function?.name) call.function.name += tc.function.name;
        if (typeof tc.function?.arguments === 'string') call.function.arguments += tc.function.arguments;
        if (tc.extra_content !== undefined) call.extra_content = tc.extra_content;
      }
    };

    const decoder = new TextDecoder();
    let buffer = '';
    for await (const part of res.body as unknown as AsyncIterable<Uint8Array>) {
      buffer += decoder.decode(part, { stream: true });
      let nl: number;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (!data || data === '[DONE]') continue;
        try {
          handle(JSON.parse(data));
        } catch {
          /* ignore a malformed keep-alive line */
        }
      }
    }

    const raw = [...calls.entries()].sort((a, b) => a[0] - b[0]).map(([, c]) => c).filter((c) => c.function.name);
    // A response cut off by the token limit may carry half-written arguments: never run those.
    const runnable = finish !== 'length';
    const toolCalls: ToolCall[] = runnable ? raw.map((c) => ({ id: c.id, name: c.function.name, args: safeJson(c.function.arguments) })) : [];
    if (!usage.inputTokens && !usage.outputTokens) {
      usage = { inputTokens: Math.ceil(JSON.stringify(body.messages).length / 4), outputTokens: Math.ceil((text.length + JSON.stringify(raw).length) / 4) };
    }
    return {
      text,
      toolCalls,
      usage,
      stop: toolCalls.length ? 'tools' : finish === 'length' ? 'length' : finish === 'content_filter' ? 'refusal' : 'end',
      ...(toolCalls.length ? { provider: { name: PROVIDER_TAG, data: { tool_calls: raw } } } : {}),
    };
  }
}
