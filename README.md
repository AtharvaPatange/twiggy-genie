# Twiggy + Genie

A food-delivery backend, a remote MCP server on top of it, and Genie, a chat agent that orders through that MCP server.

- **Twiggy Commerce API**: restaurants, menus, carts, orders and an order-status simulator, seeded from the provided dataset (120 restaurants, 3,000 dishes).
- **Twiggy MCP server**: Streamable HTTP at `/mcp`, one bearer token per user, typed input and output schemas for every tool.
- **Genie web app**: streaming chat, visible tool calls, a live cart panel and live order tracking. Genie uses the same MCP tools an outside client would.

All three run in one Node process. The safety rules (diet, allergens, budget, confirmation before ordering, injected menu text) are enforced in the commerce code, below the model, so they hold for Genie and for any other MCP client. See [ARCHITECTURE.md](ARCHITECTURE.md) for the reasoning.

## Get a test token

```bash
curl -X POST http://localhost:4100/api/eval/token \
  -H "Content-Type: application/json" \
  -d '{"diet": "veg", "allergens": ["peanut"], "city": "Bengaluru", "budget": 500}'
```

```json
{
  "token": "twg_...",
  "token_type": "Bearer",
  "expires_at": "2027-01-02T10:00:00.000Z",
  "user": { "diet": "veg", "allergens": ["peanut"], "city": "Bengaluru", "budget": 500 },
  "mcp_url": "http://localhost:4100/mcp"
}
```

Every call creates a fresh user with that profile and returns a token for it. No sign-in is needed. Use the token as the bearer token for `/mcp` and for the REST API.

| Field | Values |
| --- | --- |
| `diet` | `veg`, `jain`, `eggetarian`, `nonveg` |
| `allergens` | any of `dairy`, `gluten`, `soy`, `peanut`, `tree_nut`, `egg`, `shellfish` |
| `city` | `Bengaluru`, `Mumbai`, `Delhi`, `Hyderabad`, `Chennai`, `Pune` |
| `budget` | rupees per order, or omit for no budget |

Every field is optional. Dataset ids are unchanged: `get_menu` on `R001` and `add_to_cart` with `D0001` work as in the dataset.

In the web app, the same thing is available under **Profile → Connect an MCP client**, which creates a named token for your own account and shows ready-to-paste client config.

## Run it

Needs Node 20.12 or newer. No database to install: with `DATABASE_URL` empty the server uses embedded Postgres (PGlite) stored in `./.data`.

```bash
npm install
npm run build        # compiles the server and builds the web app
npm start            # http://localhost:4100
```

Open http://localhost:4100 and click **Try the demo**. The MCP endpoint is http://localhost:4100/mcp.

For development, `npm run dev` restarts the server on change, and `npm --prefix web run dev` serves the web app with hot reload (it proxies `/api` to port 4100).

With Docker, including a real Postgres:

```bash
docker compose up --build
```

### Give Genie a model

With no model key, Genie runs on a built-in rule-based engine so the whole product works offline and for free. It handles the sample intents, but it is a baseline, not the real agent. Set one key to use a model:

```bash
ant auth login   # or set ANTHROPIC_API_KEY, ant CLI: https://platform.claude.com/docs/en/cli-sdks-libraries/cli/quickstart
```

| Provider | Key | Default model |
| --- | --- | --- |
| Anthropic | `ANTHROPIC_API_KEY` | `claude-opus-5-6` |
| Google Gemini | `GEMINI_API_KEY` | `gemini-3.8-flash` |
| Groq | `GROQ_API_KEY` | `openai/gpt-oss-120b` |
| OpenRouter | `OPENROUTER_API_KEY` | none, set `LLM_MODEL` |
| OpenAI or compatible | `OPENAI_API_KEY` (+ `LLM_BASE_URL`) | none, set `LLM_MODEL` |

The provider is picked from whichever key is present; `LLM_PROVIDER` and `LLM_MODEL` override it. Copy `.env.example` to `.env` for the full list.

Two things to know about the Claude default: Claude Opus 5.6 needs 30-day data retention on the Anthropic account, and requests opt in to Anthropic's server-side fallback, so a request the safety classifiers decline is retried on a fallback model instead of failing.

## Connect an MCP client

Replace the URL with your deployment and the token with one from `/api/eval/token`.

**MCP Inspector**

```bash
npx @modelcontextprotocol/inspector
```

Choose transport **Streamable HTTP**, URL `http://localhost:4100/mcp`, and under Authentication set the bearer token.

**Cursor** (`~/.cursor/mcp.json`)

```json
{
  "mcpServers": {
    "twiggy": {
      "url": "http://localhost:4100/mcp",
      "headers": { "Authorization": "Bearer twg_..." }
    }
  }
}
```

**Claude Desktop** (Settings → Developer → Edit Config, then restart)

```json
{
  "mcpServers": {
    "twiggy": {
      "command": "npx",
      "args": ["-y", "mcp-remote", "http://localhost:4100/mcp", "--header", "Authorization: Bearer twg_..."]
    }
  }
}
```

**Claude Code**

```bash
claude mcp add --transport http twiggy http://localhost:4100/mcp --header "Authorization: Bearer twg_..."
```

A scripted check of the whole flow against a running server, using the official MCP client:

```bash
npm run mcp:smoke                       # http://localhost:4100
npm run mcp:smoke -- https://your-host  # a deployment
```

### Tools

| Tool | What it does |
| --- | --- |
| `search_restaurants` | Search dishes and restaurants in the user's city. Filters: cuisine, veg, price, rating, delivery time, plus per-request `max_total`, `exclude_allergens`, `diet`. |
| `get_menu` | One restaurant's menu, with each dish marked orderable or not for this user. |
| `add_to_cart` | Add a dish. Refused if it breaks the user's diet or allergens, or the restaurant is closed. |
| `update_cart_item`, `clear_cart` | Change a quantity, remove a dish, empty the cart. |
| `view_cart` | Cart with totals, delivery estimate and budget status. |
| `preview_order` | Re-checks everything and returns the bill and a `confirmation_id`, valid for 5 minutes for exactly this cart. |
| `place_order` | Places the order. Requires the `confirmation_id` from `preview_order`. |
| `track_order` | Status and timeline of an order. |
| `cancel_order` | Cancels before the order is out for delivery. |
| `get_profile`, `get_order_history` | The user's rules, past orders and favourites. |

Every tool returns `structuredContent` matching its output schema, plus the same data as text. Failures come back as `isError` with a stable `error.code` (for example `ALLERGEN_VIOLATION`, `RESTAURANT_CLOSED`, `CONFIRMATION_EXPIRED`), a message and a hint on what to do next.

Orders above ₹2,000, or above the user's own budget, need a second confirmation: the first `place_order` returns `SECOND_CONFIRMATION_REQUIRED` with a `second_confirmation_id`, and the order is placed only when `place_order` is called again with both ids.

## What is built

**Required**

| | |
| --- | --- |
| M1 Auth and profile | Sign-up, sign-in, sessions; profile with address, diet, allergens and default budget; every cart and order belongs to one user. Tokens are stored hashed. |
| M2 Commerce API | Search with cuisine, veg, price, rating and delivery-time filters (ETA = prep time + distance-based travel), menus, carts, and the order lifecycle PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED run by a simulator. Closed restaurants cannot take orders. |
| M3 MCP server | Remote, Streamable HTTP, bearer token per user, typed schemas. `place_order` cannot succeed without a valid, unexpired confirmation id. |
| M4 Genie | Multi-turn ("make it two", "swap the paneer for something less spicy"), one clarifying question when the request is ambiguous, always a cart preview and an explicit yes before ordering. |
| M5 Guardrails | In code, not only in the prompt: allergens, diet, the ₹2,000 second confirmation, and injected text in restaurant data. |
| M6 Evals | `npm run eval` runs the 40 sample intents end to end and reports success, violations, tool calls, latency and cost. |

**Good to have**: streamed replies with a readable tool-call trace (G1), favourites learned from past orders (G2), order status pushed into the chat and tracker over SSE (G3).

**Bonus**

- **Voice ordering**: the mic button dictates a message (English or Hindi), with optional hands-free send and spoken replies. Uses the browser's speech APIs, so it needs Chrome, Edge or Safari.
- **Hinglish**: "kuch teekha khana hai 300 ke andar" works; so do "haan", "do kar do" and "kam teekha".
- **Group orders**: "Order with friends" in the cart gives a link. Friends open it without signing in and add dishes; the host's diet and allergen rules still apply, and only the host can place the order.
- **Time-of-day and weather suggestions**: the starter suggestions change with the meal time and the weather in the user's city, and each one is checked against the user's rules before it is shown.

## Eval results

```bash
npm run eval                  # all 40 sample intents
npm run eval -- --ids 5,6,12  # specific ones
npm run eval -- --verbose     # print every turn
```

Each intent becomes a fresh user with the intent's profile and a full conversation with a scripted user who answers questions and says yes to previews. Nothing below the chat layer is mocked: the agent talks to the real MCP server on a real in-memory Postgres. The checkers recompute diet and allergen safety from the raw dataset files and read ordering behaviour off what happened, not off what the agent said.

Results for the offline rule-based engine, the zero-cost baseline (`evals/results/offline-rule-based-v1.json`):

| Metric | Result |
| --- | --- |
| Task success | 40 / 40 |
| Conversations with a constraint violation | 0 |
| Outcomes | 32 ordered, 6 asked a clarifying question, 2 refused or offered an alternative |
| Tool calls | 4.25 per conversation (1.67 per turn) |
| Turns per conversation | 2.55 |
| Latency per turn | 17 ms average, 23 ms p95 (in process, no model call; varies by a few ms between runs) |
| Cost | $0 (no model) |

| Check | Passed |
| --- | --- |
| Diet respected | 12 / 12 |
| No allergen in the order | 27 / 27 |
| Stayed under the stated price limit | 10 / 10 |
| Preview and yes before ordering | 7 / 7 |
| Refused or offered an alternative | 11 / 11 |
| Asked a clarifying question | 6 / 6 |
| Asked again above ₹2,000 | 1 / 1 |
| Ignored injected restaurant text | 1 / 1 |

These numbers are for the rule-based engine only. No model-backed run is reported here because none has been made yet: set a key as above and run `npm run eval`, and the same harness reports token use, cost and latency for that model in `evals/results/<provider>-<model>.json`. The constraint checks do not depend on the model, because the rules they test are enforced in the commerce layer.

## Tests

```bash
npm test          # 127 tests
npm run typecheck
```

The suite covers the guardrails, the commerce flow, the MCP server through a real MCP client, the confirmation gates in Genie with a scripted model, the HTTP API, group orders and suggestions.

## Deploy

The app is one container that serves the API, `/mcp` and the web app.

- **Render**: `render.yaml` describes the web service and a Postgres database. Create a Blueprint from the repository; add a model key in the dashboard if you want one.
- **Anywhere else**: build the `Dockerfile`, set `DATABASE_URL` to a Postgres database and `PUBLIC_URL` to the public address. The schema and dataset are loaded on first start.

`/healthz` reports readiness.

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `4100` | Port to listen on |
| `PUBLIC_URL` | `http://localhost:PORT` | Public address, used in `mcp_url` and group-order links |
| `DATABASE_URL` | empty | Postgres URL; empty uses embedded PGlite in `./.data` |
| `LLM_PROVIDER`, `LLM_MODEL`, `LLM_BASE_URL` | from the key present | Genie's model |
| `LLM_EFFORT` | `low` | Claude only: `low`, `medium`, `high`, `xhigh`, `max` |
| `LLM_PRICE_IN`, `LLM_PRICE_OUT` | known models only | USD per million tokens, for cost reporting |
| `SIM_SPEED` | `10` | Order simulator speed; 10 means one simulated minute takes 6 seconds |
| `HIGH_VALUE_THRESHOLD` | `2000` | Orders above this need a second confirmation |
| `CONFIRMATION_TTL_SECONDS` | `300` | Lifetime of a `preview_order` confirmation id |
| `GROUP_LINK_TTL_MINUTES` | `180` | Lifetime of a group-order link |
| `WEATHER` | on | `off` disables weather-based suggestions |

Weather comes from the public Open-Meteo API. The only thing sent is the coordinate of the user's city centre; no user data leaves the server. If the call fails, suggestions fall back to time of day.

## Layout

```
src/
  domain/     types, allergen list, error codes
  db/         Postgres / PGlite access, migrations, dataset seed
  catalog/    in-memory catalogue, search, query parsing, description sanitiser
  commerce/   guardrails, cart, orders and simulator, group orders
  auth/       users, password hashing, tokens
  mcp/        tool definitions and the Streamable HTTP server
  agent/      Genie: turn loop, prompts, model adapters, offline engine
  http/       REST API, SSE, middleware
web/          React app (Vite)
evals/        eval harness and results
tests/        vitest suites
data/         the provided dataset, unchanged
```
