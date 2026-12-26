/**
 * Adapter for providers that speak the OpenAI Chat Completions wire format
 * (Gemini's compatibility endpoint, Groq, OpenRouter, OpenAI). Streaming with
 * tool calls, plain fetch, no SDK.
 *
 * Rate limits are part of the job here, because the free tiers these providers
 * offer are small (Groq: a few thousand tokens a minute). The adapter
 *   - paces itself from the provider's own rate-limit headers, so it waits
 *     before a call instead of failing it;
 *   - on a 429, waits as long as the provider says, up to `maxWaitSeconds`;
 *   - reports the time it spent waiting separately from the time the model took;
 *   - gives up with `retry_after_ms` in the error, so a fallback model can step in.
 */
import { randomUUID } from 'node:crypto';
import type { LlmConfig } from '../../config.js';
import { AppError } from '../../domain/errors.js';
import type { ChatMessage, LlmClient, LlmRequest, LlmTurn, ToolCall } from '../types.js';

interface RawToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
  /** Provider extras that must be echoed back (e.g. Gemini thought signatures). */
  extra_content?: unknown;
}

function toWire(system: string, messages: ChatMessage[], tag: string): unknown[] {
  const out: unknown[] = [{ role: 'system', content: system }];
  for (const m of messages) {
    if (m.role === 'user') out.push({ role: 'user', content: m.content });
    else if (m.role === 'tool') out.push({ role: 'tool', tool_call_id: m.toolCallId, content: m.content });
    else {
      // Raw tool calls are replayed only to the provider that wrote them: another one may reject its extras.
      const raw = m.provider?.name === tag ? (m.provider.data as { tool_calls?: RawToolCall[] }).tool_calls : undefined;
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

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new AppError('INTERNAL', 'The request was cancelled.'));
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new AppError('INTERNAL', 'The request was cancelled.'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** "7.66s", "2m59.56s", "350ms", "1h2m" or a bare number of seconds, in milliseconds. */
export function parseDuration(value: string | null | undefined): number | null {
  const text = (value ?? '').trim();
  if (!text) return null;
  if (/^\d+(\.\d+)?$/.test(text)) return Math.round(Number(text) * 1000);
  const unit: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000 };
  let total = 0;
  let matched = false;
  for (const m of text.matchAll(/(\d+(?:\.\d+)?)\s*(ms|h|m|s)/g)) {
    total += Number(m[1]) * unit[m[2]!]!;
    matched = true;
  }
  return matched ? Math.round(total) : null;
}

/** How long the provider asks us to stay away after a 429. */
function retryAfterMs(res: Response, body: string): number | null {
  return (
    parseDuration(res.headers.get('retry-after')) ??
    parseDuration(/try again in\s+([\d.hms]+?)(?:[.,]?\s|[.,]?$)/i.exec(body)?.[1]) ??
    parseDuration(res.headers.get('x-ratelimit-reset-tokens'))
  );
}

/** Which limit a 429 body is about, in words a user can act on. */
function limitName(body: string): string {
  if (/per day|\(RPD\)|\(TPD\)|daily/i.test(body)) return 'the daily limit of this key was reached';
  if (/per minute|\(RPM\)|\(TPM\)/i.test(body)) return 'the per-minute rate limit was hit';
  if (/quota/i.test(body)) return 'this key has no quota for the model';
  return 'the rate limit was hit';
}

/**
 * Groq checks a tool call against the tool's schema before returning it. When the check fails it sends, inside
 * the stream, an error that carries the model's own text ("failed_generation"). By far the most common cause is
 * harmless: the model wrote `"cuisine": null` for a parameter it meant to leave out. Such a call is recovered
 * here, with the nulls dropped, instead of being thrown away: it still goes through every check Genie and the
 * MCP server apply to any other tool call. Returns null when the text is not a call to one of the offered tools.
 */
export function salvageToolCalls(error: any, tools: Array<{ name: string }>): RawToolCall[] | null {
  if (error?.code !== 'tool_use_failed' || typeof error.failed_generation !== 'string') return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(error.failed_generation);
  } catch {
    return null;
  }
  const out: RawToolCall[] = [];
  for (const item of Array.isArray(parsed) ? parsed : [parsed]) {
    const name = (item as any)?.name;
    let args = (item as any)?.arguments ?? (item as any)?.parameters ?? {};
    if (typeof args === 'string') args = safeJson(args);
    if (typeof name !== 'string' || !tools.some((t) => t.name === name) || !args || typeof args !== 'object' || Array.isArray(args)) return null;
    const kept = Object.fromEntries(Object.entries(args as Record<string, unknown>).filter(([, v]) => v !== null));
    out.push({ id: `call_${randomUUID().slice(0, 12)}`, type: 'function', function: { name, arguments: JSON.stringify(kept) } });
  }
  return out.length ? out : null;
}

export class OpenAiCompatClient implements LlmClient {
  readonly provider: string;
  readonly model: string;
  readonly price: { input: number; output: number };
  private readonly tag: string;
  /** The provider's per-minute token bucket, as last reported in its response headers. */
  private bucket: { limit: number; remaining: number; at: number } | null = null;
  /** Calibrated from real usage: how many tokens a character of request body costs on this model. */
  private tokensPerChar = 1 / 3.4;

  constructor(private readonly cfg: LlmConfig, private readonly fetchImpl: typeof fetch = fetch) {
    this.provider = cfg.provider;
    this.model = cfg.model;
    this.price = { input: cfg.priceIn, output: cfg.priceOut };
    this.tag = `openai-compat:${cfg.provider}`;
  }

  private get maxWaitMs(): number {
    return Math.max(0, (this.cfg.maxWaitSeconds ?? 12) * 1000);
  }

  private log(line: string): void {
    if (this.cfg.debug) console.error(`[llm] ${this.provider} ${this.model} ${line}`);
  }

  private readBucket(res: Response): void {
    const limit = Number(res.headers.get('x-ratelimit-limit-tokens'));
    const remaining = Number(res.headers.get('x-ratelimit-remaining-tokens'));
    if (Number.isFinite(limit) && limit > 0 && Number.isFinite(remaining) && res.headers.get('x-ratelimit-remaining-tokens') !== null) {
      this.bucket = { limit, remaining, at: Date.now() };
    }
  }

  /** Tokens the bucket holds right now: it refills continuously at limit-per-minute. */
  private available(): number | null {
    if (!this.bucket) return null;
    return Math.min(this.bucket.limit, this.bucket.remaining + ((Date.now() - this.bucket.at) * this.bucket.limit) / 60_000);
  }

  async complete(req: LlmRequest): Promise<LlmTurn> {
    const messages = toWire(req.system, req.messages, this.tag);
    const tools = req.tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.inputSchema } }));
    const bodyChars = JSON.stringify(messages).length + JSON.stringify(tools).length;
    const promptEstimate = Math.ceil(bodyChars * this.tokensPerChar);

    // Keep prompt + output cap inside the per-minute limit, or the provider rejects the call outright.
    let maxOut = this.cfg.maxOutputTokens ?? null;
    if (maxOut !== null && this.bucket && promptEstimate + maxOut > this.bucket.limit) maxOut = Math.max(256, this.bucket.limit - promptEstimate - 150);

    const body = {
      model: this.model,
      stream: true,
      stream_options: { include_usage: true },
      messages,
      ...(tools.length ? { tools, tool_choice: 'auto' } : {}),
      ...(this.cfg.temperature !== null ? { temperature: this.cfg.temperature } : {}),
      ...(maxOut !== null ? { max_completion_tokens: maxOut } : {}),
      ...(this.cfg.reasoningEffort ? { reasoning_effort: this.cfg.reasoningEffort } : {}),
    };

    let waited = 0;
    const started = Date.now();

    // ---- pace: wait until the bucket can take this request ---------------------------------------
    const have = this.available();
    if (have !== null && this.bucket) {
      // The provider admits a call on its prompt tokens; the answer is charged afterwards. So wait for the
      // prompt plus a typical short answer, not for the whole output cap (that over-waited by seconds).
      const need = Math.min(this.bucket.limit, Math.ceil(promptEstimate * 1.03) + Math.min(maxOut ?? 300, 300));
      if (have < need) {
        const wait = Math.ceil(((need - have) * 60_000) / this.bucket.limit) + 300;
        if (wait <= this.maxWaitMs) {
          this.log(`pacing: need ~${need} tokens, ${Math.round(have)} available, waiting ${wait} ms`);
          await sleep(wait, req.signal);
          waited += wait;
        }
      }
    }

    // ---- send, with retries that never repeat streamed output ------------------------------------
    let res: Response | undefined;
    let errorBody = '';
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
        if (attempt >= 2) throw new AppError('LLM_ERROR', `Could not reach the ${this.provider} API.`, { details: { status: 0 } });
        await sleep(400 * 2 ** attempt, req.signal);
        continue;
      }
      if (res.ok) break;
      this.readBucket(res);
      errorBody = (await res.text().catch(() => '')).replaceAll(this.cfg.apiKey, '<key>');
      if (res.status === 429 && attempt < 4) {
        const wait = (retryAfterMs(res, errorBody) ?? 1500 * 2 ** attempt) + 300;
        if (wait <= this.maxWaitMs) {
          this.log(`429, waiting ${wait} ms (${limitName(errorBody)})`);
          await sleep(wait, req.signal);
          waited += wait;
          continue;
        }
      } else if (res.status >= 500 && attempt < 2) {
        await sleep(600 * 2 ** attempt, req.signal);
        continue;
      }
      break;
    }
    if (!res.ok || !res.body) {
      const status = res.status;
      const why =
        status === 401 || status === 403 ? 'the API key was rejected'
        : status === 429 ? limitName(errorBody)
        : status === 413 ? 'the request is larger than this key may send per minute'
        : `HTTP ${status}`;
      const retryAfter = status === 429 ? retryAfterMs(res, errorBody) : null;
      console.error(`[llm] ${this.provider} ${this.model} ${status}: ${errorBody.replace(/\s+/g, ' ').replace(/project_number:\d+/g, 'project_number:<hidden>').replace(/\borg_[a-z0-9]+/gi, 'org_<hidden>').slice(0, 260)}`);
      throw new AppError('LLM_ERROR', `The ${this.provider} model call failed: ${why}.`, { details: { status, ...(retryAfter !== null ? { retry_after_ms: retryAfter } : {}) } });
    }
    this.readBucket(res);

    let text = '';
    let finish = '';
    let usage = { inputTokens: 0, outputTokens: 0, cachedTokens: 0 };
    const calls = new Map<number, RawToolCall>();
    let streamError: any = null;

    const handle = (chunk: any) => {
      if (chunk.error) {
        streamError = chunk.error;
        return;
      }
      const u = chunk.usage ?? chunk.x_groq?.usage;
      if (u) {
        usage = {
          inputTokens: u.prompt_tokens ?? usage.inputTokens,
          outputTokens: u.completion_tokens ?? usage.outputTokens,
          cachedTokens: u.prompt_tokens_details?.cached_tokens ?? usage.cachedTokens,
        };
      }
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

    // ---- an error that arrived inside the stream --------------------------------------------------
    let recovered = false;
    if (streamError && calls.size === 0) {
      const salvaged = salvageToolCalls(streamError, req.tools);
      if (salvaged) {
        salvaged.forEach((c, i) => calls.set(i, c));
        finish = 'tool_calls';
        recovered = true;
      } else if (streamError.code !== 'tool_use_failed' && !text) {
        // Nothing was shown to the user, so another model may take this call.
        const status = Number(streamError.status_code) || 500;
        console.error(`[llm] ${this.provider} ${this.model} stream error ${status}: ${String(streamError.message ?? streamError.code ?? '').replaceAll(this.cfg.apiKey, '<key>').slice(0, 260)}`);
        throw new AppError('LLM_ERROR', `The ${this.provider} model call failed: ${String(streamError.code ?? `HTTP ${status}`)}.`, { details: { status } });
      }
      // A tool call that cannot be read comes back as an empty answer: the agent loop asks once more.
    }

    const raw = [...calls.entries()].sort((a, b) => a[0] - b[0]).map(([, c]) => c).filter((c) => c.function.name);
    // A response cut off by the token limit may carry half-written arguments: never run those.
    const runnable = finish !== 'length';
    const toolCalls: ToolCall[] = runnable ? raw.map((c) => ({ id: c.id, name: c.function.name, args: safeJson(c.function.arguments) })) : [];
    if (usage.inputTokens) this.tokensPerChar = Math.min(1, Math.max(0.1, usage.inputTokens / Math.max(1, bodyChars)));
    else if (!usage.outputTokens) usage = { inputTokens: promptEstimate, outputTokens: Math.ceil((text.length + JSON.stringify(raw).length) / 4), cachedTokens: 0 };
    // The stream's headers predate the answer: take what it cost off the bucket ourselves.
    if (this.bucket) this.bucket.remaining = Math.max(0, this.bucket.remaining - usage.outputTokens);

    this.log(
      `200 in=${usage.inputTokens}${usage.cachedTokens ? ` (cached ${usage.cachedTokens})` : ''} out=${usage.outputTokens} finish=${finish || '?'}` +
        ` tools=[${raw.map((c) => c.function.name).join(',')}] text=${text.length}ch waited=${waited}ms took=${Date.now() - started - waited}ms` +
        (streamError ? ` stream_error=${String(streamError.code ?? 'error')}${recovered ? ' (tool call recovered)' : ''}` : '') +
        (this.bucket ? ` bucket=${Math.round(this.bucket.remaining)}/${this.bucket.limit}` : '') +
        (res.headers.get('x-ratelimit-remaining-requests') ? ` requests_left=${res.headers.get('x-ratelimit-remaining-requests')}/${res.headers.get('x-ratelimit-limit-requests')}` : ''),
    );

    return {
      text,
      toolCalls,
      usage: { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, ...(usage.cachedTokens ? { cachedTokens: usage.cachedTokens } : {}), ...(waited ? { waitMs: waited } : {}) },
      stop: toolCalls.length ? 'tools' : finish === 'length' ? 'length' : finish === 'content_filter' ? 'refusal' : 'end',
      ...(toolCalls.length ? { provider: { name: this.tag, data: { tool_calls: raw } } } : {}),
    };
  }
}
