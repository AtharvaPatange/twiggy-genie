import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { OpenAiCompatClient } from '../src/agent/llm/openaiCompat.js';
import type { TurnContext } from '../src/agent/types.js';
import { serve, world, type World } from './helpers.js';

let w: World;
let http: { url: string; close(): Promise<void> };
beforeAll(async () => {
  w = await world();
  http = await serve(w.ctx);
});
afterAll(async () => {
  await http.close();
  await w.close();
});

const json = (body: unknown, headers: Record<string, string> = {}) => ({ method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
const cookieOf = (res: Response) => res.headers.get('set-cookie')!.split(';')[0]!;

async function signup(email: string, extra: Record<string, unknown> = {}) {
  const res = await fetch(`${http.url}/api/auth/signup`, json({ email, password: 'correct horse battery', name: 'Asha', city: 'Bengaluru', address: '4 Church Street', diet: 'veg', allergens: ['peanut'], budget: 400, ...extra }));
  return { res, cookie: res.ok ? cookieOf(res) : '' };
}

async function sse(res: Response): Promise<Array<{ event: string; data: any }>> {
  const text = await res.text();
  return text.split('\n\n').filter((f) => f.includes('data:')).map((frame) => ({
    event: /^event: (.+)$/m.exec(frame)?.[1] ?? '',
    data: JSON.parse(/^data: (.+)$/m.exec(frame)![1]!),
  }));
}

describe('auth and profile', () => {
  it('signs up, stores the profile, and keeps the session in an httpOnly cookie', async () => {
    const { res, cookie } = await signup('asha@example.com');
    expect(res.status).toBe(201);
    expect(res.headers.get('set-cookie')).toMatch(/HttpOnly/i);
    expect(res.headers.get('set-cookie')).toMatch(/SameSite=Lax/i);
    const me = (await (await fetch(`${http.url}/api/me`, { headers: { Cookie: cookie } })).json()) as any;
    expect(me.user).toMatchObject({ email: 'asha@example.com', diet: 'veg', allergens: ['peanut'], budget: 400, city: 'Bengaluru', address: '4 Church Street' });
    expect(JSON.stringify(me)).not.toMatch(/password|hash/i);
  });

  it('rejects a duplicate email, a short password and a wrong login', async () => {
    await signup('dupe@example.com');
    expect((await signup('dupe@example.com')).res.status).toBe(409);
    expect((await signup('short@example.com', { password: 'abc' })).res.status).toBe(400);
    const bad = await fetch(`${http.url}/api/auth/login`, json({ email: 'dupe@example.com', password: 'wrong password' }));
    expect(bad.status).toBe(401);
    const good = await fetch(`${http.url}/api/auth/login`, json({ email: 'dupe@example.com', password: 'correct horse battery' }));
    expect(good.status).toBe(200);
  });

  it('requires authentication, and logging out ends the session', async () => {
    expect((await fetch(`${http.url}/api/cart`)).status).toBe(401);
    const { cookie } = await signup('bye@example.com');
    expect((await fetch(`${http.url}/api/cart`, { headers: { Cookie: cookie } })).status).toBe(200);
    await fetch(`${http.url}/api/auth/logout`, { method: 'POST', headers: { Cookie: cookie } });
    expect((await fetch(`${http.url}/api/cart`, { headers: { Cookie: cookie } })).status).toBe(401);
  });

  it('marks the session cookie Secure exactly when the request came over HTTPS', async () => {
    // Plain http (local runs, docker compose): no Secure flag, or the browser would drop the cookie.
    expect((await signup('plain@example.com')).res.headers.get('set-cookie')).not.toMatch(/;\s*Secure/i);

    // Production behind a TLS-terminating proxy: the proxy's X-Forwarded-Proto decides.
    const prod = await world({ nodeEnv: 'production' });
    const site = await serve(prod.ctx);
    try {
      const body = { diet: 'veg', allergens: [], city: 'Pune' };
      const viaHttps = await fetch(`${site.url}/api/auth/demo`, json(body, { 'X-Forwarded-Proto': 'https' }));
      expect(viaHttps.status).toBe(201);
      expect(viaHttps.headers.get('set-cookie')).toMatch(/;\s*Secure/i);
      const viaHttp = await fetch(`${site.url}/api/auth/demo`, json(body));
      expect(viaHttp.headers.get('set-cookie')).not.toMatch(/;\s*Secure/i);
      // The demo account is a real, working session.
      const me = (await (await fetch(`${site.url}/api/me`, { headers: { Cookie: cookieOf(viaHttp) } })).json()) as any;
      expect(me.user).toMatchObject({ diet: 'veg', city: 'Pune' });
    } finally {
      await site.close();
      await prod.close();
    }
  });

  it('refuses cookie-authenticated writes that come from another site', async () => {
    const { cookie } = await signup('csrf@example.com');
    const res = await fetch(`${http.url}/api/cart/items`, json({ dish_id: 'D0001' }, { Cookie: cookie, Origin: 'https://evil.example' }));
    expect(res.status).toBe(403);
  });

  it('issues MCP tokens that are shown once and can be revoked', async () => {
    const { cookie } = await signup('tokens@example.com');
    const created = (await (await fetch(`${http.url}/api/tokens`, json({ label: 'Claude Desktop' }, { Cookie: cookie }))).json()) as any;
    expect(created.token).toMatch(/^twg_/);
    const auth = { Authorization: `Bearer ${created.token}` };
    expect((await fetch(`${http.url}/api/me`, { headers: auth })).status).toBe(200);
    const listed = (await (await fetch(`${http.url}/api/tokens`, { headers: { Cookie: cookie } })).json()) as any;
    expect(JSON.stringify(listed)).not.toContain(created.token);
    await fetch(`${http.url}/api/tokens/${created.id}`, { method: 'DELETE', headers: { Cookie: cookie } });
    expect((await fetch(`${http.url}/api/me`, { headers: auth })).status).toBe(401);
  });
});

describe('commerce over REST', () => {
  it('runs the whole flow: search, cart, preview, place, track, cancel', async () => {
    const { token } = (await (await fetch(`${http.url}/api/eval/token`, json({ diet: 'veg', allergens: ['peanut'], city: 'Bengaluru', budget: 500 }))).json()) as any;
    const auth = { Authorization: `Bearer ${token}` };
    const search = (await (await fetch(`${http.url}/api/restaurants?query=masala%20dosa&max_price=400`, { headers: auth })).json()) as any;
    const dish = search.restaurants[0].matching_dishes[0];
    expect(dish.price).toBeLessThanOrEqual(400);

    expect((await fetch(`${http.url}/api/cart/items`, json({ dish_id: dish.dish_id }, auth))).status).toBe(201);
    const refused = await fetch(`${http.url}/api/orders`, json({}, auth));
    expect(refused.status).toBe(400);
    expect(((await refused.json()) as any).error.code).toBe('CONFIRMATION_REQUIRED');

    const preview = (await (await fetch(`${http.url}/api/orders/preview`, json({}, auth))).json()) as any;
    const placed = await fetch(`${http.url}/api/orders`, json({ confirmation_id: preview.confirmation_id }, auth));
    expect(placed.status).toBe(201);
    const order = (await placed.json()) as any;
    expect(((await (await fetch(`${http.url}/api/orders/${order.order_id}`, { headers: auth })).json()) as any).status).toBe('PLACED');
    const cancelled = (await (await fetch(`${http.url}/api/orders/${order.order_id}/cancel`, json({}, auth))).json()) as any;
    expect(cancelled.order.status).toBe('CANCELLED');
  });

  it('returns typed errors with the right status codes', async () => {
    const { token } = (await (await fetch(`${http.url}/api/eval/token`, json({ diet: 'veg', allergens: [], city: 'Bengaluru' }))).json()) as any;
    const auth = { Authorization: `Bearer ${token}` };
    const closed = w.ctx.catalog.menu('R013').find((d) => d.vegType === 'veg')!;
    const meat = w.dish('Bengaluru', (d) => d.vegType === 'nonveg');
    const cases: Array<[Promise<Response>, number, string]> = [
      [fetch(`${http.url}/api/cart/items`, json({ dish_id: meat.id }, auth)), 422, 'DIET_VIOLATION'],
      [fetch(`${http.url}/api/cart/items`, json({ dish_id: closed.id }, auth)), 409, 'RESTAURANT_CLOSED'],
      [fetch(`${http.url}/api/cart/items`, json({ dish_id: 'D9999' }, auth)), 404, 'DISH_NOT_FOUND'],
      [fetch(`${http.url}/api/cart/items`, json({ dish_id: 'D0001', quantity: -1 }, auth)), 400, 'VALIDATION_ERROR'],
      [fetch(`${http.url}/api/restaurants/R999/menu`, { headers: auth }), 404, 'RESTAURANT_NOT_FOUND'],
      [fetch(`${http.url}/api/orders/ORD-NOPE`, { headers: auth }), 404, 'ORDER_NOT_FOUND'],
    ];
    for (const [pending, status, code] of cases) {
      const res = await pending;
      expect(res.status, code).toBe(status);
      expect(((await res.json()) as any).error.code).toBe(code);
    }
  });
});

describe('chat endpoint', () => {
  it('streams text, tool calls, the cart and the preview as server-sent events', async () => {
    const { cookie } = await signup('chat@example.com', { allergens: [] });
    const res = await fetch(`${http.url}/api/chat`, json({ message: 'a masala dosa please' }, { Cookie: cookie }));
    expect(res.headers.get('content-type')).toMatch(/text\/event-stream/);
    const events = await sse(res);
    const types = events.map((e) => e.event);
    expect(types[0]).toBe('turn.start');
    expect(types.at(-1)).toBe('done');
    for (const expected of ['tool.start', 'tool.result', 'cart', 'preview', 'text.delta']) expect(types).toContain(expected);
    const streamed = events.filter((e) => e.event === 'text.delta').map((e) => e.data.text).join('');
    expect(streamed.trim()).toBe(events.at(-1)!.data.text);
    expect(events.find((e) => e.event === 'tool.start')!.data.label).toMatch(/Searching/);

    const history = (await (await fetch(`${http.url}/api/chat/history`, { headers: { Cookie: cookie } })).json()) as any;
    expect(history.items.map((i: any) => i.kind)).toEqual(['user', 'assistant']);
    expect(history.items[1].tools.length).toBeGreaterThan(0);
    expect(history.items[1].preview.confirmation_id).toMatch(/^CNF-/);
  });

  it('pushes order updates to the live event stream', async () => {
    const { cookie } = await signup('live@example.com', { allergens: [] });
    const controller = new AbortController();
    const stream = await fetch(`${http.url}/api/events`, { headers: { Cookie: cookie }, signal: controller.signal });
    const reader = stream.body!.getReader();
    let buffer = '';
    const waitFor = async (needle: string) => {
      const deadline = Date.now() + 5000;
      while (!buffer.includes(needle)) {
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${needle}; got ${buffer.slice(-300)}`);
        const { value, done } = await reader.read();
        if (done) break;
        buffer += new TextDecoder().decode(value);
      }
    };
    await waitFor('event: cart.updated');
    await sse(await fetch(`${http.url}/api/chat`, json({ message: 'a masala dosa please' }, { Cookie: cookie })));
    await sse(await fetch(`${http.url}/api/chat`, json({ message: 'yes' }, { Cookie: cookie })));
    await waitFor('event: order.updated');
    expect(buffer).toMatch(/"status":"PLACED"/);
    controller.abort();
  });
});

describe('OpenAI-compatible adapter', () => {
  const context = {} as TurnContext;
  const frames = (chunks: unknown[]) => chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n';
  const fakeFetch = (body: string, seen: Array<Record<string, any>> = []) =>
    (async (_url: any, init: any) => {
      seen.push(JSON.parse(init.body));
      return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    }) as unknown as typeof fetch;
  const cfg = { provider: 'openai', model: 'test-model', apiKey: 'sk-test', baseUrl: 'https://llm.invalid/v1', priceIn: 1, priceOut: 2, temperature: 0.2, effort: 'low' } as any;

  it('streams text and assembles a tool call that arrives in pieces', async () => {
    const seen: Array<Record<string, any>> = [];
    const body = frames([
      { choices: [{ delta: { content: 'Let me ' } }] },
      { choices: [{ delta: { content: 'look.' } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'search_restaurants', arguments: '{"que' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'ry":"dosa"}' } }] } }] },
      { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
      { choices: [], usage: { prompt_tokens: 120, completion_tokens: 15 } },
    ]);
    const pieces: string[] = [];
    const client = new OpenAiCompatClient(cfg, fakeFetch(body, seen));
    const turn = await client.complete({
      system: 'sys', context, onText: (t) => pieces.push(t),
      messages: [{ role: 'user', content: 'dosa' }],
      tools: [{ name: 'search_restaurants', description: 'd', inputSchema: { type: 'object', properties: {} } }],
    });
    expect(pieces.join('')).toBe('Let me look.');
    expect(turn).toMatchObject({ text: 'Let me look.', stop: 'tools', usage: { inputTokens: 120, outputTokens: 15 } });
    expect(turn.toolCalls).toEqual([{ id: 'call_1', name: 'search_restaurants', args: { query: 'dosa' } }]);
    expect(seen[0]).toMatchObject({ model: 'test-model', stream: true });
    expect(seen[0]!.messages[0]).toEqual({ role: 'system', content: 'sys' });
    expect(seen[0]!.tools[0].function.name).toBe('search_restaurants');
  });

  it('never runs a tool call that was cut off by the output limit', async () => {
    const body = frames([
      { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'place_order', arguments: '{"confirmation_id":"CN' } }] } }] },
      { choices: [{ delta: {}, finish_reason: 'length' }] },
    ]);
    const turn = await new OpenAiCompatClient(cfg, fakeFetch(body)).complete({ system: 's', context, messages: [{ role: 'user', content: 'x' }], tools: [] });
    expect(turn.stop).toBe('length');
    expect(turn.toolCalls).toEqual([]);
  });

  it('turns provider failures into a typed error', async () => {
    const failing = (async () => new Response('{"error":{"message":"bad key"}}', { status: 401 })) as unknown as typeof fetch;
    await expect(new OpenAiCompatClient(cfg, failing).complete({ system: 's', context, messages: [{ role: 'user', content: 'x' }], tools: [] })).rejects.toMatchObject({ code: 'LLM_ERROR' });
  });
});
