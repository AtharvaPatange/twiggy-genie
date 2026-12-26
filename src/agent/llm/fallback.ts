/**
 * A chain of models: when one is rate limited or down, the next one answers.
 *
 * Free tiers run out (Groq allows a fixed number of requests a day per model),
 * and a chat that answers "the model call failed" is a broken product. So:
 *
 *   - a model that fails before streaming anything is skipped, and stays
 *     skipped for as long as the provider said (or a short default);
 *   - the next model in LLM_FALLBACK_MODELS takes the call;
 *   - if none can, and the turn has not started yet, the built-in rule-based
 *     engine answers the turn, and the reply says so.
 *
 * Evals never use this: their numbers must belong to exactly one model.
 */
import { AppError } from '../../domain/errors.js';
import type { LlmClient, LlmRequest, LlmTurn } from '../types.js';

const MIN_COOLDOWN_MS = 15_000;
const MAX_COOLDOWN_MS = 15 * 60_000;

export class FallbackClient implements LlmClient {
  readonly provider: string;
  readonly model: string;
  readonly price: { input: number; output: number };
  private readonly skipUntil: number[];

  constructor(
    private readonly clients: LlmClient[],
    private readonly offline: LlmClient | null,
    private readonly now: () => number = () => Date.now(),
  ) {
    if (clients.length === 0) throw new Error('FallbackClient needs at least one model');
    this.provider = clients[0]!.provider;
    this.model = clients[0]!.model;
    this.price = clients[0]!.price;
    this.skipUntil = clients.map(() => 0);
  }

  private async viaOffline(req: LlmRequest): Promise<LlmTurn> {
    const turn = await this.offline!.complete(req);
    return { ...turn, servedBy: { provider: this.offline!.provider, model: this.offline!.model, price: this.offline!.price } };
  }

  async complete(req: LlmRequest): Promise<LlmTurn> {
    // A turn the rule-based engine started is finished by it: its steps follow its own script.
    if (req.preferOffline && this.offline) return this.viaOffline(req);

    let lastError: AppError | undefined;
    for (let i = 0; i < this.clients.length; i++) {
      if (this.skipUntil[i]! > this.now()) continue;
      const client = this.clients[i]!;
      let streamed = false;
      try {
        const turn = await client.complete({
          ...req,
          onText: (delta) => {
            streamed = true;
            req.onText?.(delta);
          },
        });
        return i === 0 ? turn : { ...turn, servedBy: { provider: client.provider, model: client.model, price: client.price } };
      } catch (err) {
        // Only a failed model call moves on, and only if the user has not been shown half an answer.
        if (!(err instanceof AppError) || err.code !== 'LLM_ERROR' || streamed || req.signal?.aborted) throw err;
        lastError = err;
        const status = Number(err.details?.status);
        const asked = Number(err.details?.retry_after_ms);
        const wait = Number.isFinite(asked) && asked > 0 ? asked : status === 401 || status === 403 ? MAX_COOLDOWN_MS : 30_000;
        this.skipUntil[i] = this.now() + Math.min(MAX_COOLDOWN_MS, Math.max(MIN_COOLDOWN_MS, wait));
        console.error(`[llm] ${client.provider} / ${client.model} is unavailable (${err.message}) - trying the next option`);
      }
    }
    if (this.offline && req.canSwitchEngine !== false) return this.viaOffline(req);
    throw lastError ?? new AppError('LLM_ERROR', 'The AI model is busy right now. Please try again in a minute.', { details: { status: 429 } });
  }
}
