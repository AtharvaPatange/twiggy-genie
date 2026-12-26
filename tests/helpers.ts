import type { AddressInfo } from 'node:net';
import { createGenie, type Genie } from '../src/agent/genie.js';
import { OfflineClient } from '../src/agent/llm/offline.js';
import type { LlmClient, LlmRequest, LlmTurn, ToolCall } from '../src/agent/types.js';
import { createApp, createContext } from '../src/app.js';
import { createEvalUser } from '../src/auth/service.js';
import { resolveLlmConfig, type Config } from '../src/config.js';
import type { AppContext } from '../src/context.js';
import type { Dish, User } from '../src/domain/types.js';

export interface World {
  ctx: AppContext;
  /** Moves the injected clock forward. */
  advance(ms: number): void;
  user(profile?: Record<string, unknown>): Promise<User>;
  /** First open-restaurant dish in a city matching the predicate. */
  dish(city: string, pick: (d: Dish) => boolean): Dish;
  close(): Promise<void>;
}

/** A complete app on a fresh in-memory Postgres, with a clock the test controls. */
export async function world(overrides: Partial<Config> = {}): Promise<World> {
  let offset = 0;
  // No test may reach a real model: the developer's .env can hold live keys.
  const ctx = await createContext(
    { databaseUrl: '', pgliteDir: 'memory', nodeEnv: 'test', weatherEnabled: false, genieLean: false, llm: resolveLlmConfig({ LLM_PROVIDER: 'offline' }), ...overrides },
    () => new Date(Date.now() + offset),
  );
  return {
    ctx,
    advance: (ms) => {
      offset += ms;
    },
    user: (profile = { diet: 'nonveg', allergens: [], city: 'Bengaluru' }) => createEvalUser(ctx, profile),
    dish(city, pick) {
      for (const d of ctx.catalog.dishes.values()) {
        const r = ctx.catalog.restaurant(d.restaurantId)!;
        if (r.city === city && r.isOpen && pick(d)) return d;
      }
      throw new Error(`no dish in ${city} matches`);
    },
    close: () => ctx.db.close(),
  };
}

/** Starts the HTTP app on a random port. */
export async function serve(ctx: AppContext, genie?: Genie): Promise<{ url: string; close(): Promise<void> }> {
  const app = createApp(ctx, { genie: genie ?? createGenie(ctx, { llm: new OfflineClient(0) }) });
  const server = await new Promise<import('node:http').Server>((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, close: () => new Promise((resolve) => server.close(() => resolve())) };
}

type Step = { text?: string; calls?: Array<{ name: string; args?: Record<string, unknown> }> };

/**
 * A scripted model: each call to complete() returns the next step. It lets a
 * test play a misbehaving model (one that tries to place an order too early,
 * invents a confirmation id, ...) and assert that the code-level gates hold.
 */
export class ScriptedLlm implements LlmClient {
  readonly provider = 'scripted';
  readonly model = 'test';
  readonly price = { input: 1, output: 2 };
  readonly requests: LlmRequest[] = [];
  private steps: Step[] = [];
  private n = 0;

  script(...steps: Step[]): this {
    this.steps.push(...steps);
    return this;
  }

  async complete(req: LlmRequest): Promise<LlmTurn> {
    this.requests.push({ ...req, messages: structuredClone(req.messages) });
    const step = this.steps.shift() ?? { text: 'Done.' };
    const toolCalls: ToolCall[] = (step.calls ?? []).map((c) => ({ id: `call_${this.n++}`, name: c.name, args: c.args ?? {} }));
    if (step.text) req.onText?.(step.text);
    return { text: step.text ?? '', toolCalls, usage: { inputTokens: 100, outputTokens: 20 }, stop: toolCalls.length ? 'tools' : 'end' };
  }
}

export async function errorCode(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
  } catch (err) {
    return (err as { code?: string }).code ?? `threw ${(err as Error).message}`;
  }
  return 'NO_ERROR';
}
