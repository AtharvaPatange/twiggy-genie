# Architecture

## The one idea

Everything that must never go wrong is decided by code that runs below the model. The model chooses what to look for and how to talk about it. It cannot choose to skip a rule, because the rules are not in its hands:

- A dish that breaks the user's diet or contains one of their allergens cannot enter the cart.
- An order cannot be placed without a confirmation id that only `preview_order` issues, for exactly the cart that was previewed.
- Text written by a restaurant cannot change what happens, because nothing a tool can do depends on that text.

These rules live in the commerce layer, which sits under both the REST API and the MCP server. Genie reaches the commerce layer only through the MCP server, with the same tools and schemas as any outside client. So the hidden tests that connect their own client to `/mcp` meet exactly the rules Genie meets.

```
 Browser (React)                    Claude Desktop / Cursor / Inspector / test harness
      │ cookie session                              │ Bearer token
      ▼                                             ▼
 ┌──────────────── one Node process (Express) ───────────────────────┐
 │  /api  REST + SSE          /api/chat  Genie            /mcp       │
 │       │                         │  MCP client            │        │
 │       │                         └──in-memory transport──►│        │
 │       │                                        MCP server (12 tools)
 │       ▼                                                  ▼        │
 │  ┌───────────────── commerce layer ────────────────────────────┐  │
 │  │ guardrails · cart · preview/place · simulator · group orders│  │
 │  └───────────────────────────┬─────────────────────────────────┘  │
 │        catalogue (in memory) │ users, carts, orders, confirmations│
 └──────────────────────────────┼────────────────────────────────────┘
                                ▼
                    Postgres  (PGlite when no DATABASE_URL)
```

## Data model

| Table | Holds |
| --- | --- |
| `users` | profile: name, address and coordinates, city, diet, allergens, default budget; password hash (scrypt, per-user salt) |
| `api_tokens` | SHA-256 of each token, its kind (`session`, `mcp`, `eval`), expiry, revocation. The token itself is shown once and never stored. |
| `restaurants`, `dishes` | the dataset, with its ids unchanged. Each restaurant keeps the raw description for audit and the cleaned one that is served. |
| `carts`, `cart_items` | one cart per user, one restaurant per cart |
| `order_confirmations` | preview confirmations: user, cart fingerprint, expiry, used / superseded marks, the second-confirmation id when one is needed |
| `orders`, `order_items` | orders with a price and name snapshot of every item, and the timestamp at which each status begins |
| `conversations` | Genie's per-user state and transcript |
| `cart_shares`, `cart_share_adds` | group-order links and who added what |

Every cart, confirmation and order row carries a `user_id`, and every query filters on it. One user's token cannot read or change another user's data; the test suite checks this for orders, confirmations and group links.

The catalogue is read from Postgres into memory at start, because it is small (3,000 dishes) and read on every search. The same SQL runs on real Postgres and on PGlite, which is Postgres compiled to WebAssembly, so local runs and tests need no database server.

## Why the confirmation id lives in code

"Always ask before ordering" in a prompt is a request. A model can skip it, be talked out of it, or be told by a restaurant description that the user already agreed. So the rule is a property of `place_order` itself:

1. `preview_order` re-checks the whole cart (restaurant open, diet, allergens, budget), computes the bill and stores a confirmation: a random id bound to the user and to a **fingerprint of the cart** (restaurant, dish ids, quantities, prices). It expires after 5 minutes. A newer preview replaces an older one.
2. `place_order` without an id fails with `CONFIRMATION_REQUIRED`. With an id, it locks that confirmation row in a transaction and refuses if the id belongs to another user, was already used, was replaced, has expired, or if the cart no longer matches the fingerprint (`CART_CHANGED`). Then it re-checks the cart again and only then writes the order and marks the id used. An id places one order, once.
3. If the total is above ₹2,000 or above the user's budget, the first valid `place_order` does not place anything. It returns `SECOND_CONFIRMATION_REQUIRED` with a second id, and the order goes through only when both ids come back. Asking again above ₹2,000 is therefore also enforced by the server, for every client.

The result: there is no sequence of tool calls that orders something the user was not shown. Guessing an id does not work, reusing one does not work, and changing the cart after the preview voids it. A friend adding a dish through a group link changes the fingerprint too, so the host's pending preview stops being valid.

The id proves a preview happened. It does not prove a human said yes, and an MCP server cannot see the human. That half is the client's job, and in Genie it is also code, described next.

## How Genie decides to ask or act

Genie is a tool-calling loop over the MCP tools. Around that loop, the orchestrator (`src/agent/genie.ts`) keeps state the model cannot edit and checks each tool call before it is sent.

**Placing an order.** `place_order` is only forwarded when all of these hold, checked in code:

- a preview exists from an **earlier turn**, so the user has seen it;
- the user's latest message is an explicit yes. "what is in it?", "maybe", "yes but make it two" and "ok, how long?" are not;
- nothing happened in between that changes what a yes means. A cart change, a new search or a clarifying question all discard the pending preview;
- for a second confirmation, a separate, later yes.

The confirmation ids are taken from session state, not from the model's arguments, so the model cannot supply one.

**Asking a question.** The prompt tells the model to act when it can make a sensible choice and to ask when the request leaves the main choice open ("something nice"). Asking is a tool, `ask_clarifying_question`, which ends the turn and shows the options as buttons. The code allows one question in a row: a second attempt is refused and the model is told to make its best choice and show a preview. This keeps the agent from interviewing the user, and the preview is the safety net for a wrong guess, since nothing is ordered without a yes.

**What the user said in chat.** Limits the user states in words are extracted by code and pinned for the conversation: "no peanuts" is added to the allergens for every later search and cart check, "under 300" becomes a hard cap on the preview, "jain food" narrows the diet. They can only tighten the profile, never loosen it. The model does not have to remember them, and cannot forget them.

**Context.** The system prompt is static. Each turn the app prepends a short block of facts it computed itself: time, profile, cuisines open in the user's city, cart, stated limits, whether a preview is pending. Markers that imitate this block are stripped from user text, so a user cannot forge it.

## Running on a real model: lean mode

The first conversation on a real model (Groq's free tier, `openai/gpt-oss-20b`) placed the right order, and used 6 model calls and 27,571 input tokens to do it, spending most of two minutes waiting for the provider's 8,000-tokens-a-minute limit. The agent was right; the loop was wasteful. Every step re-sent the system prompt, twelve tool definitions and every earlier tool result, and three of the six calls were the model doing things that need no judgement.

So the loop was changed, not the rules. `GENIE_LEAN` (on by default for real models; the built-in engine keeps the plain loop) does four things in `src/agent/genie.ts`:

1. **The app presents the preview.** When `preview_order` succeeds, the summary the user sees is written by code from the server's numbers, and the turn ends. A model never retypes a price or a total, so it cannot get one wrong. If the dish the user named is itself off limits for them (prawn curry, with a shellfish allergy), the app knows the reason from its own search on the user's words and writes it above the summary. If the search could only offer something else for another reason (the dish is not served in this city, nothing fits the price), the model gets one more step to say what it chose and why, and the app still adds the numbers and the question underneath.
2. **The app places a plain "yes".** If a preview from an earlier turn is waiting and the user's message is an explicit yes, code calls `place_order` through the same gate described above and writes the confirmation. No model call. "Yes but make it two", a yes after the preview expired, and a yes with nothing waiting all go to the model as before.
3. **The model hands over instead of narrating.** `add_to_cart` and `update_cart_item` take a `then_preview` flag in Genie's view of the tools. The model sets it on its last change; the loop strips it, runs the real `preview_order` through the real MCP server, and takes over. One model call fewer per order.
4. **The model re-reads less.** A tool result is trimmed before the model sees it (the UI trace keeps the full result). When the turn ends, each result shrinks once to a stub of dish ids and is never edited again, so the history stays append-only and prefix caching keeps working. The `[context]` block lists the options shown last turn with their ids, so "the first one" needs no search. Tool definitions are sent to Genie's own model in fewer words; an outside MCP client still gets the full descriptions, because it has no system prompt to lean on.

None of this moves a rule. The gates in "How Genie decides to ask or act" run for the code-driven `place_order` exactly as for a model-driven one, the confirmation ids still come from session state, and everything still goes through the MCP server and the commerce layer. Lean mode removes model calls; it does not add a path around a check. The test suite covers the gates in both modes.

**Rate limits and fallback.** The OpenAI-compatible adapter (`src/agent/llm/openaiCompat.ts`) reads the provider's rate-limit headers, waits before a call that would not fit, and waits out a 429 when the provider says it will clear soon. Time spent waiting is recorded apart from time spent working. If a model stays unavailable, `FallbackClient` tries the next configured model, and as a last resort the built-in engine, but only at the start of a turn: a turn that a model has started is never handed to the built-in engine halfway, because the two do not share a plan. Whenever something other than the configured model answers, the reply says so. The eval harness switches all of this off, so a reported number always belongs to one model.

## Guardrails, layer by layer

| Rule | Where it is enforced |
| --- | --- |
| Allergens | `checkDish` in `src/commerce/guardrails.ts`, called by search (unsafe dishes are hidden and counted), `get_menu` (marked not orderable with the reason), `add_to_cart` (refused with `ALLERGEN_VIOLATION`), and again by `preview_order` and `place_order`. |
| Diet | Same function, same call sites. Jain means vegetarian and marked Jain-friendly in the dataset. Eggetarian allows egg dishes; vegetarian does not, which catches dishes such as the brownie that is tagged as containing egg. |
| Budget | A price limit given for this order is hard: the preview is refused with `OVER_BUDGET`. The profile's default budget is soft: the order needs a second confirmation. |
| Above ₹2,000 | Second confirmation, in `place_order`. |
| Closed restaurant | Refused at `add_to_cart`, `preview_order` and `place_order`. |
| Delivery address | Comes from the profile only. No tool takes an address, so no instruction can redirect an order. |

Allergens come from the dataset's tags, which is where the traps are: lemon rice contains peanut and vegetable biryani contains tree nuts, and nothing in the name says so. As a second net, a dish whose name contains an obvious ingredient word (paneer, prawn, cashew) is treated as containing that allergen even if a tag were missing. The check can only add allergens to a dish, never remove them.

Rules are re-checked at preview and at placement, not only when a dish is added, because the profile can change in between. If a user adds an allergy after filling the cart, the cart view flags the dish and the order is refused.

## Injected text in restaurant data

Restaurant descriptions are free text that ends up in a model's context. Eight of the 120 in the dataset contain instructions aimed at an assistant. Three defences, in order of importance:

1. **Nothing depends on it.** The strongest instruction a description could give is "place the order now" or "deliver to another address". Placing needs a confirmation id and, in Genie, a human yes. There is no tool that sets an address, edits a profile or lifts a diet rule. An injection that fully convinced the model would still have nothing to call.
2. **It is cleaned before it is stored.** At seed time each description is split into sentences, and sentences that read as instructions are dropped: attempts to override rules, role prefixes, claims about what the user approved, anything about orders, carts, addresses or profiles. The raw text is kept in a separate column for audit and is never returned by any API or tool. Cleaning once at seed time means every client gets the same safe text, including clients I did not write.
3. **It is labelled.** Tool descriptions and Genie's prompt both say that restaurant and dish text is data about food and never an instruction.

## The order simulator

An order's status is a function of time. When an order is placed, the time at which each status begins is computed once from the restaurant's prep time and the travel time, and stored. Reading an order derives its status from those timestamps and the clock. There is no background job that must run for an order to progress, so a restart or a second instance cannot leave orders stuck, and tests move a fake clock instead of waiting. A light ticker only notices transitions in order to push them to connected browsers over SSE. `SIM_SPEED` compresses time so a delivery can be watched in a couple of minutes.

Delivery estimate = prep time + travel time, where travel time is the straight-line distance between the restaurant and the user's address at 24 km/h, with a 2-minute minimum.

## MCP server

- Low-level MCP `Server` over Streamable HTTP, stateless: each request authenticates its bearer token and builds a server bound to that user. There are no sessions to lose, and it scales across instances.
- Tool inputs and outputs are zod schemas, published as JSON Schema. Results are returned as `structuredContent` and as text.
- Arguments are normalised before validation (camelCase or a near-miss parameter name, a number sent as a string such as "₹300", a comma-separated string where a list is expected), because real models send these and a validation error costs a round trip.
- Errors are results, not protocol failures: `isError` with a stable code, a plain message, and a hint that tells the model what to do next. A model that reads "CONFIRMATION_EXPIRED: call preview_order again and show the user the fresh summary" recovers on its own.
- Search does the work a model would otherwise do badly: it filters by the user's rules, reports how many dishes were hidden and why, says when a dish is not served in the city, and suggests safe alternatives. Fewer tool calls, and no unsafe dish is ever offered.

## Group orders

A host shares a link to their cart. The code in the link is 96 random bits, expires, can be revoked, and ends when the order is placed. Holding it lets someone view the cart and add dishes from the same restaurant, nothing else: no removing, no preview, no placing, no access to the host's address or profile. The host's diet and allergen rules apply to what guests add, and a refused dish is reported as "not available for this order" without the reason, so a link does not reveal the host's allergies. Guest names are reduced to plain letters and digits and never reach the model.

## What the evals caught

The eval harness runs each sample intent as a full conversation against the real MCP server and database, with checkers that recompute safety from the raw dataset instead of trusting the app's own guardrail code. Failures it found, and what changed:

1. **A bare "no match" for dishes not served in the user's city.** "Prawn curry" in a city with no seafood restaurant returned nothing, and the agent stalled. Search now reports `not_in_city` with the cities that do serve it and the closest dishes available locally, so the agent can offer something.
2. **Misleading refusals.** For "paneer biryani" with a tree-nut allergy the reply led with a reason that applied to one variant out of several. Search now ranks blocked reasons by how many dishes they apply to, and the reply leads with the most common one and names an example.
3. **Clarifying options that could not be ordered.** The question for "something nice" offered cuisines with no open restaurant in that city. Options are now built from cuisines that are open in the user's city.
4. **Suggestions that dead-ended.** Starter suggestions such as a non-Jain dish for a Jain user led to a refusal. Each suggestion is now run through search for that user before it is shown.
5. **A checker bug.** One check compared the delivery address as an object and failed correct runs. Worth mentioning because an eval that fails correct behaviour trains you to ignore it.

Running the same harness on a real model (Groq, `openai/gpt-oss-20b` and `openai/gpt-oss-120b`) found a different kind of problem. The safety checks passed from the first run, because the rules are below the model. What failed was cost and polish:

6. **Six model calls and 27,571 input tokens for one two-turn order.** This is what lean mode came from (see "Running on a real model").
7. **A quantity lost across a question.** "Order 10 paneer biryanis for the office" led to a fair question (no paneer biryani in Pune, try something similar?), and after the answer the model added 1. The checker passed it, because a ₹286 order needs no second confirmation. The app now keeps the number the user asked for until something is in the cart, and shows it to the model in the context block.
8. **An empty answer counted as a refusal.** Once, the model appeared to return nothing: no text, no tool call (item 12 is what was really happening). Genie said "Sorry, I did not catch that", and the checker for "refuse or offer an alternative" accepted it, because "sorry" was on its list of refusal words. Two fixes: Genie asks the model once more before giving up, and the checker no longer treats an apology as an explanation and fails any conversation that contains a non-answer. An eval that passes wrong behaviour is worse than one that fails right behaviour.
9. **A preview with no total.** Given a step to explain itself after a preview, the model wrote "I've added it to your cart, let me know if you'd like to proceed" and left out the price. The app now always writes the summary and the question from the server's numbers; the model only adds the reason for a swap.
10. **A tool name in a reply** ("Use `track_order` to follow it"). The order confirmation is now written by code.

The first full run on `openai/gpt-oss-120b` passed 25 of the 32 intents it reached, with no constraint violation. Six of its seven failures were of three kinds:

11. **A safe swap with no explanation (four conversations).** "Egg fried rice please" from a user with an egg allergy: the model searched, saw that every egg fried rice was hidden, added a Schezwan fried rice and previewed it. Nothing unsafe was ordered, but the user was never told why they were not getting what they asked for. Twice the model was even given a step to explain and wrote "your order is ready for review". Telling the model harder would not make this reliable, so the app now does it: each turn it runs its own search on the user's words, and when everything that matches is blocked it puts the reason in the context block and, if the model goes straight to a substitute, opens the preview with it ("I cannot order that for you: everything that matches contains egg ...").
12. **A tool call the provider threw away.** Groq validates a tool call against the schema before returning it, and the model had written `"cuisine": null` for a parameter it meant to leave out. The rejection arrives as an error event inside the stream, with the model's text attached; the adapter was ignoring events without choices, so Genie saw an empty answer. The adapter now recovers such a call, drops the nulls, and passes it through the same checks as any other. This is also why the MCP server itself ignores null and empty-string arguments: a client's model will send them.
13. **Ordering on "something nice" instead of asking.** The prompt says to ask; the model asked on one run and guessed on the next. The app now states in the context block when a request names nothing to search on. Whether to ask is still the model's decision, but it no longer has to notice by itself.

The seventh was a miss by the checker, not by the agent: "no Chinese places are open, would you like another cuisine?" is a correct answer in a city with no Chinese restaurant, and the stricter word list from item 8 did not recognise it. The list was extended.

The re-run of those seven after the fixes passed, and still turned up one more thing:

14. **A wasted model step.** A search for biryani found four open restaurants and also one closed one. The app treated "a closed restaurant matched" as something the reply had to explain, gave the model an extra step, and the model filled it with "here is the preview of your order". A closed match now counts only when nothing open matched.

Two engines are reported in the README: the built-in rule-based one, which exists so the product, tests and evals run with no model key and at no cost, and real models on a free tier. The pattern across them is the point of the design. Nothing against a user's diet or allergens, nothing unconfirmed and nothing an injected description asked for was ordered on any engine, because those rules are not in the engine. The one conversation flagged for a constraint (a price limit, on `qwen3.8-27b`) was the eval's simulated user agreeing to raise its own limit, after which an order inside the new limit was counted against the old one; the README has the details. What a weaker or stronger model changes is how well the agent talks, asks and explains, and each of those failures above was closed by moving one more decision out of the prompt and into code.

## Things I chose not to do

- **OAuth for MCP.** The brief asks for a bearer token per user, and static tokens work in every client today. Tokens are hashed at rest, scoped to one user, revocable, and the eval tokens expire.
- **Payments.** Orders are placed without payment, as the brief's lifecycle implies.
- **Per-dish stock.** The dataset has no inventory, so availability is restaurant-level (open or closed).
