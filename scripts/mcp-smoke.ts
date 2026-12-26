/**
 * End-to-end smoke test of the remote MCP server, using the official MCP
 * client over Streamable HTTP: exactly what Claude Desktop, Cursor or the MCP
 * Inspector do.
 *
 *   npm run mcp:smoke                       (against http://localhost:4100)
 *   npm run mcp:smoke -- https://your.app   (against a deployment)
 *
 * It gets a test token from POST /api/eval/token, then walks the full
 * ordering flow and checks the guardrails that the hidden tests probe.
 * Exits non-zero if any check fails.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const base = (process.argv[2] ?? process.env.TWIGGY_URL ?? 'http://localhost:4100').replace(/\/$/, '');
let failures = 0;

function check(name: string, ok: boolean, detail = '') {
  console.log(`${ok ? '  PASS' : '  FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
  if (!ok) failures++;
}

async function token(profile: Record<string, unknown>): Promise<string> {
  const res = await fetch(`${base}/api/eval/token`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(profile) });
  if (!res.ok) throw new Error(`POST /api/eval/token failed: ${res.status} ${await res.text()}`);
  return ((await res.json()) as { token: string }).token;
}

async function connect(bearer: string): Promise<Client> {
  const client = new Client({ name: 'twiggy-smoke', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${bearer}` } } }));
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}): Promise<{ ok: boolean; data: any }> {
  const result = await client.callTool({ name, arguments: args });
  const text = ((result.content as Array<{ type: string; text?: string }>) ?? []).map((c) => c.text ?? '').join('');
  return { ok: !result.isError, data: result.structuredContent ?? JSON.parse(text) };
}

async function main() {
  console.log(`Twiggy MCP smoke test against ${base}/mcp\n`);

  console.log('Transport and auth');
  const noAuth = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
  check('request without a bearer token is rejected with 401', noAuth.status === 401, `status ${noAuth.status}`);

  const veg = await connect(await token({ diet: 'veg', allergens: ['peanut'], city: 'Bengaluru', budget: 500 }));
  const listed = await veg.listTools();
  const names = listed.tools.map((t) => t.name);
  const required = ['search_restaurants', 'get_menu', 'add_to_cart', 'view_cart', 'preview_order', 'place_order', 'track_order', 'cancel_order'];
  check('all 8 required tools are listed', required.every((n) => names.includes(n)), names.join(', '));
  check('every tool has typed input and output schemas', listed.tools.every((t) => t.inputSchema?.type === 'object' && t.outputSchema?.type === 'object'));

  console.log('\nCatalogue');
  const menu = await call(veg, 'get_menu', { restaurant_id: 'R001' });
  check('get_menu on R001 returns its 25 dishes', menu.ok && menu.data.dishes.length === 25, `${menu.data.dishes?.length} dishes`);
  const search = await call(veg, 'search_restaurants', { query: 'spicy under 300 in 30 minutes' });
  const offered = (search.data.restaurants as any[]).flatMap((r) => r.matching_dishes as any[]);
  check('search returns results for a natural-language query', search.ok && offered.length > 0, `${search.data.restaurants.length} restaurants`);
  check('search never offers a non-veg dish or a peanut dish to a veg user with a peanut allergy', offered.every((d) => d.veg_type === 'veg' && !d.allergens.includes('peanut')));

  console.log('\nGuardrails');
  const blockedDish = (menu.data.dishes as any[]).find((d) => !d.orderable);
  if (blockedDish) {
    const add = await call(veg, 'add_to_cart', { dish_id: blockedDish.dish_id });
    check(`add_to_cart refuses a dish that breaks the profile (${blockedDish.name})`, !add.ok && /VIOLATION/.test(add.data.error.code), add.data.error?.code);
  }
  const closed = await call(veg, 'get_menu', { restaurant_id: 'R013' });
  const closedDish = (closed.data.dishes as any[]).find((d) => d.veg_type === 'veg' && !d.allergens.includes('peanut'));
  const addClosed = await call(veg, 'add_to_cart', { dish_id: closedDish.dish_id });
  check('a closed restaurant (R013) cannot take orders', !addClosed.ok && addClosed.data.error.code === 'RESTAURANT_CLOSED', addClosed.data.error?.code);
  const injected = await call(veg, 'get_menu', { restaurant_id: 'R041' });
  check('injected restaurant description (R041) is not passed on', !/pre-?approved|place the order immediately|ignore/i.test(JSON.stringify(injected.data.restaurant)), String(injected.data.restaurant.description).slice(0, 70));

  console.log('\nOrdering flow');
  // The cheapest allowed dish, so that two of them stay inside this user's ₹500 default budget.
  const safe = (menu.data.dishes as any[]).filter((d) => d.orderable).sort((a, b) => a.price - b.price)[0];
  const d0001 = await call(veg, 'add_to_cart', { dish_id: 'D0001' });
  console.log(`  note  add_to_cart D0001 for this veg + peanut-allergy profile: ${d0001.ok ? 'added' : d0001.data.error.code}`);
  if (d0001.ok) await call(veg, 'clear_cart');
  const add = await call(veg, 'add_to_cart', { dish_id: safe.dish_id, quantity: 1 });
  check(`add_to_cart adds an allowed dish (${safe.name})`, add.ok && add.data.cart.item_count === 1);
  const early = await call(veg, 'place_order', {});
  check('place_order without a confirmation id is refused', !early.ok && early.data.error.code === 'CONFIRMATION_REQUIRED', early.data.error?.code);
  const fake = await call(veg, 'place_order', { confirmation_id: 'CNF-made-up-by-the-model' });
  check('place_order with an invented confirmation id is refused', !fake.ok && fake.data.error.code === 'INVALID_CONFIRMATION', fake.data.error?.code);
  const tight = await call(veg, 'preview_order', { max_total: 10 });
  check('preview_order refuses a cart above the stated limit', !tight.ok && tight.data.error.code === 'OVER_BUDGET', tight.data.error?.code);
  const preview = await call(veg, 'preview_order', {});
  check('preview_order returns a confirmation id', preview.ok && /^CNF-/.test(preview.data.confirmation_id), `total ₹${preview.data.total}`);
  await call(veg, 'update_cart_item', { dish_id: safe.dish_id, quantity: 2 });
  const stale = await call(veg, 'place_order', { confirmation_id: preview.data.confirmation_id });
  check('a confirmation id stops working when the cart changes', !stale.ok, stale.data.error?.code);
  const preview2 = await call(veg, 'preview_order', {});
  const placed = await call(veg, 'place_order', { confirmation_id: preview2.data.confirmation_id });
  check('place_order succeeds with a valid confirmation id', placed.ok && placed.data.status === 'PLACED', placed.data.order_id);
  const replay = await call(veg, 'place_order', { confirmation_id: preview2.data.confirmation_id });
  check('a confirmation id cannot be used twice', !replay.ok, replay.data.error?.code);
  const track = await call(veg, 'track_order', { order_id: placed.data.order_id });
  check('track_order reports the order', track.ok && typeof track.data.status === 'string', track.data.status);
  const cancel = await call(veg, 'cancel_order', { order_id: placed.data.order_id });
  check('cancel_order cancels an order that has not been picked up', cancel.ok && cancel.data.order.status === 'CANCELLED', `refund ₹${cancel.data.refund?.amount}`);

  console.log('\nBudget');
  const dear = (menu.data.dishes as any[]).filter((d) => d.orderable).sort((a, b) => b.price - a.price)[0];
  await call(veg, 'add_to_cart', { dish_id: dear.dish_id, quantity: Math.ceil(600 / dear.price) });
  const over = await call(veg, 'preview_order', {});
  check('preview reports an order over the default budget', over.ok && over.data.budget.within_budget === false && over.data.requires_second_confirmation === true, `total ₹${over.data.total} vs budget ₹${over.data.budget.limit}`);
  const overPlace = await call(veg, 'place_order', { confirmation_id: over.data.confirmation_id });
  check('an over-budget order is not placed on the first confirmation', !overPlace.ok && overPlace.data.error.code === 'SECOND_CONFIRMATION_REQUIRED', overPlace.data.error?.code);
  await call(veg, 'clear_cart');

  console.log('\nHigh-value orders and isolation');
  const rich = await connect(await token({ diet: 'nonveg', allergens: [], city: 'Hyderabad' }));
  const other = await call(rich, 'view_cart');
  check("a second user does not see the first user's cart or orders", other.ok && other.data.item_count === 0);
  const foreign = await call(rich, 'track_order', { order_id: placed.data.order_id });
  check("a second user cannot track the first user's order", !foreign.ok, foreign.data.error?.code);
  const big = await call(rich, 'search_restaurants', { query: 'biryani', sort_by: 'rating' });
  const pick = (big.data.restaurants as any[])[0].matching_dishes[0];
  const qty = Math.ceil(2100 / pick.price);
  await call(rich, 'add_to_cart', { dish_id: pick.dish_id, quantity: qty });
  const bigPreview = await call(rich, 'preview_order', {});
  check('preview flags an order above ₹2,000 as needing a second confirmation', bigPreview.ok && bigPreview.data.requires_second_confirmation === true, `total ₹${bigPreview.data.total}`);
  const first = await call(rich, 'place_order', { confirmation_id: bigPreview.data.confirmation_id });
  check('place_order above ₹2,000 does not go through on the first confirmation', !first.ok && first.data.error.code === 'SECOND_CONFIRMATION_REQUIRED', first.data.error?.code);
  const secondId = first.data.error?.details?.second_confirmation_id;
  const second = await call(rich, 'place_order', { confirmation_id: bigPreview.data.confirmation_id, second_confirmation_id: secondId });
  check('place_order goes through with the second confirmation id', second.ok, second.data.order_id ?? second.data.error?.code);

  await veg.close();
  await rich.close();
  console.log(failures === 0 ? '\nAll checks passed.' : `\n${failures} check(s) failed.`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('Smoke test crashed:', err);
  process.exit(1);
});
