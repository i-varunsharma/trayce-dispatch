# Trayce

Trayce coordinates food delivery from checkout to live tracking. The challenge models a city handling 50,000 orders a day. A READY order should reach a nearby online rider within seconds, with one owner at a time and no rider over capacity. Trayce also verifies mock payments, explains delays using recorded evidence and exposes a synthetic evaluation API. Use synthetic data only.

**Live** · [Dispatch dashboard](https://trayce-dispatch.vercel.app) · [API docs](https://trayce-dispatch-production.up.railway.app/docs) · [Health](https://trayce-dispatch-production.up.railway.app/health)

The dashboard opens on a simulated fleet that runs in your browser and is labelled as simulated. Its **Live order** tab follows one real order on this backend. See the [dashboard README](frontend/README.md).

People can **[sign up and log in](#sign-up-and-log-in)** as a customer, restaurant, rider or admin and take a real order from placing to delivery. **[Try live demo](#try-live-demo)** shows the same journey with one click and no account, on a local copy only. Neither is on the hosted page yet. See [what runs where](#what-runs-where).

**Stack** · Node.js 24, JavaScript modules, built-in HTTP, Web Crypto, SQLite WAL, worker threads and server-sent events. No external runtime packages in the backend. Optional Gemini function calling.

```mermaid
flowchart LR
  Client[Customer, rider, restaurant] --> API[HTTP and JWT checks]
  Provider[Mock payment provider] --> HMAC[Raw body verification] --> API
  API -->|Read snapshot| DB[(SQLite WAL, orders, offers and events)]
  API --> Writer[API writer thread] -->|Committed writes| DB
  API -. READY or slot released .-> Worker[Dispatch thread]
  Worker <-->|Durable due jobs and guarded writes| DB
  Worker -. Recovery notification .-> SSE[Tracking hub]
  API --> SSE
  SSE -->|Current snapshot| Client
  API --> Support[Authorized support tools]
  Support --> DB
  Support -. Filtered question only .-> Gemini[Optional Gemini selection]
```

See [architecture](ARCHITECTURE.md), [performance and complexity](docs/PERFORMANCE.md) and the [Railway checklist](docs/LAUNCH.md).

## Project structure

```text
trayce-dispatch/
├── frontend/           React dashboard, with its own package.json and tests
├── backend/
│   ├── server.js       HTTP server, started by npm start
│   ├── queue.js        Dispatch thread
│   ├── api/            Routes, accounts, menus, orders, dispatch, tracking and delay rules
│   ├── demo/           Local "Try live demo" runner
│   ├── scripts/        Setup, simulator, smoke test and benchmarks
│   └── tests/          Backend tests
├── ai/
│   ├── support.js      Support questions: access checks and lookups
│   ├── gemini.js       Optional Gemini call that picks a lookup
│   ├── answers.js      Fixed answer templates
│   └── tests/          AI support tests
├── database/
│   ├── db.js           SQLite connection and migration runner
│   ├── writer.js       Writer thread for API changes
│   └── migrations/     Numbered SQL files
└── docs/               Performance report and Railway checklist
```

Run the `npm` commands below from the repository root unless a step changes folder.

## Feature status

Done means the feature is built and the listed tests cover it. Partial means it covers only part of what the name suggests.

| Feature | Status | Main file | Tests | Limits |
| --- | --- | --- | --- | --- |
| M1 · JWT authentication, four roles, validation, one error format | Done | [auth.js](backend/api/auth.js), [common.js](backend/api/common.js) | [contract](backend/tests/contract.test.js), [api](backend/tests/api.test.js) | People use a password, see [Sign up and log in](#sign-up-and-log-in). API clients use tokens, see [Test logins](#test-logins) |
| M2 · Order steps, cancellation rules, safe retries | Done | [orders.js](backend/api/orders.js) | [contract](backend/tests/contract.test.js), [api](backend/tests/api.test.js), [orders](backend/tests/orders.test.js) | A customer cannot cancel once the order is READY |
| M3 · Rider locations, five-second pings, offline after 60 seconds | Done | [actors.js](backend/api/actors.js), [dispatch.js](backend/api/dispatch.js) | [dispatch](backend/tests/dispatch.test.js), [recovery](backend/tests/recovery.test.js), [release](backend/tests/release.test.js) | Uses a latitude index and an exact distance check, not a full spatial index. The ping interval is up to the client |
| M4 · Queue-based dispatch, 30-second offers, reassignment, no double assignment, capacity | Done | [dispatch.js](backend/api/dispatch.js), [queue.js](backend/queue.js) | [dispatch](backend/tests/dispatch.test.js), [recovery](backend/tests/recovery.test.js), [release](backend/tests/release.test.js), [giveup](backend/tests/giveup.test.js) | No decline endpoint, so an unwanted offer has to expire. After five minutes without a rider the search stops, and the restaurant or an admin has to act. On website orders they can search again, see below. An API order has to be cancelled |
| M5 · Live tracking over SSE with a changing ETA | Done | [tracking.js](backend/api/tracking.js) | [api](backend/tests/api.test.js), [sse](backend/tests/sse.test.js), [release](backend/tests/release.test.js) | The ETA is a straight-line estimate |
| M6 · Signed payment webhook, replay protection, payment before acceptance | Done | [auth.js](backend/api/auth.js), [orders.js](backend/api/orders.js) | [payments](backend/tests/payments.test.js), [api](backend/tests/api.test.js) | Mock provider, no refunds. Paid orders that were cancelled are listed for manual review |
| M7 · AI support from real order data, delay reasons | Done | [support.js](ai/support.js), [gemini.js](ai/gemini.js), [delays.js](backend/api/delays.js) | [gemini](ai/tests/gemini.test.js), [support-hardening](ai/tests/support-hardening.test.js), [delays](backend/tests/delays.test.js) | Gemini only chooses which lookup to run. The answer text comes from fixed templates. The tests use a fake Gemini. In local live checks on 24 December 2026 with the present four-second limit, five of seven questions used Gemini. One in Hindi and one in Hinglish timed out and used the local fallback |
| G1 · Integration tests for dispatch races | Done | [dispatch.test.js](backend/tests/dispatch.test.js), [recovery.test.js](backend/tests/recovery.test.js) | [Dispatch race tests](#dispatch-race-tests) | They run one server with up to three dispatch threads. Several servers are not supported, so that case is not tested |
| G2 · A simulator script that creates 200 orders and 100 moving riders | Done | [simulate.js](backend/scripts/simulate.js) | [sse](backend/tests/sse.test.js): "the simulator still follows every tracked order to delivery" | `npm run simulate` defaults to 200 orders, 100 riders and 120 seconds. It needs a running server with test logins on. A run with these defaults on 26 December 2026 delivered 200 of 200 orders. The command opens no live tracking streams. The automated test does, with 3 orders and 3 riders |
| Bonus · Batching | Partial | [dispatch.js](backend/api/dispatch.js) | [pressure](backend/tests/pressure.test.js), [release](backend/tests/release.test.js) | Groups two orders from the same shop with nearby drops. No route planning, no pairs across shops, and the nearest rider still wins each offer |
| Bonus · Surge | Done | [dispatch.js](backend/api/dispatch.js) | [pressure](backend/tests/pressure.test.js), [dispatch](backend/tests/dispatch.test.js) | Widens the search radius for a busy shop. Off unless SURGE_RADIUS_M is larger than RADIUS_M |
| Bonus · Rate limiting | Done | [auth.js](backend/api/auth.js) | [hardening](backend/tests/hardening.test.js), [contract](backend/tests/contract.test.js), [dispatch](backend/tests/dispatch.test.js) | Counts live in one process and reset on restart. Behind a proxy, callers can share the test-login and webhook limits |
| Local · Try live demo with four playable roles | Done, local only | [runner.js](backend/demo/runner.js), [session.js](backend/demo/session.js) | [demo](backend/tests/demo.test.js), [dashboard](frontend/tests/sample.test.tsx) | Needs `npm run demo:live`. At most four samples at once. Riders' GPS is synthetic and faster than real riding |
| Accounts · Sign up, log in and log out with four roles | Done. On the hosted backend, no page yet | [accounts.js](backend/api/accounts.js), [0006_accounts.sql](database/migrations/0006_accounts.sql) | [accounts](backend/tests/accounts.test.js), [dashboard](frontend/tests/account.test.tsx) | No email verification, password change or password reset. Payment is a test payment. Login limits reset on restart |
| Accounts · Kept apart from evaluation actors | Done. On the hosted backend, no page yet | [0007_account_side.sql](database/migrations/0007_account_side.sql), [dispatch.js](backend/api/dispatch.js) | [separation](backend/tests/separation.test.js) | One database holds both sides |
| Accounts · Restaurant menus, priced by the server | Done. On the hosted backend, no page yet | [menu.js](backend/api/menu.js) | [menu](backend/tests/menu.test.js), [dashboard](frontend/tests/account.test.tsx) | Names and prices only: no photos, categories, stock counts, tax or delivery fee. Up to 100 dishes |
| Accounts · Checkout that survives lost answers and a reload | Done. Server part on the hosted backend, no page yet | [checkout.ts](frontend/src/account/checkout.ts), [orders.js](backend/api/orders.js) | [dashboard](frontend/tests/account.test.tsx), [storage](frontend/tests/checkout.test.ts), [menu](backend/tests/menu.test.js) | Remembered for one day, in one browser. Another device starts a new order |
| Accounts · Search for a rider again, and cancel buttons | Done. On the hosted backend, no page yet | [dispatch.js](backend/api/dispatch.js) | [search](backend/tests/search.test.js), [dashboard](frontend/tests/account.test.tsx) | Three repeats for each order. A repeat is counted on the order but is not an event in its history |
| Accounts · Riders go offline by choice, and see the exact address only while they have the order | Done. On the hosted backend, no page yet | [actors.js](backend/api/actors.js), [dispatch.js](backend/api/dispatch.js) | [rider](backend/tests/rider.test.js), [dashboard](frontend/tests/account.test.tsx) | Distances are straight lines. No decline button, so an unwanted offer has to expire |

### Dispatch race tests

Each test starts the real server on a temporary SQLite database. `npm test` runs them all.

| File | Test | What must hold |
| --- | --- | --- |
| [dispatch](backend/tests/dispatch.test.js) | concurrent queue workers, duplicate acceptance and release | Ten accepts at once for each of two offers. One wins per offer, and the rider stays within capacity |
| [dispatch](backend/tests/dispatch.test.js) | two valid offers for the last slot after a capacity reduction | Two accepts at once for one free slot. One wins |
| [recovery](backend/tests/recovery.test.js) | reconnection wins before recovery takes the write lock | A rider who comes back in time keeps the order |
| [recovery](backend/tests/recovery.test.js) | reconnection and acceptance beat stale pending recovery | A rider who comes back and accepts keeps the order |
| [recovery](backend/tests/recovery.test.js) | cancellation between discovery and recovery cannot resurrect the job | A cancelled order never returns to the queue |
| [recovery](backend/tests/recovery.test.js) | pickup committed during recovery keeps the food with the original rider | Pickup beats recovery |
| [recovery](backend/tests/recovery.test.js) | a slower recovery worker cannot undo the replacement assignment | The new rider keeps the order |
| [recovery](backend/tests/recovery.test.js) | pickup authorized before revocation still fails if reassignment commits first | The old rider cannot pick up an order that has moved on |
| [recovery](backend/tests/recovery.test.js) | three queue workers recover two orders without exceeding the replacement rider capacity | One order moves and one waits |
| [pressure](backend/tests/pressure.test.js) | a delivery racing new readiness and a reconnect never overbook the released slot | One free slot gets one offer |
| [release](backend/tests/release.test.js) | cancel and accept serialize, releasing capacity for independent work | The order ends cancelled and the slot is free again |
| [history](backend/tests/history.test.js) | concurrent requests and three workers record one complete, durable Paneer Thali timeline | Eight identical creates return one order. Then six copies of each later step at once, including accept, and one of each succeeds |
| [rider](backend/tests/rider.test.js) | a pickup that loses against going offline fails, also when the same rider has the order again | The switch commits while a checked pickup waits. The pickup fails |
| [rider](backend/tests/rider.test.js) | riders who switch on and off while they accept and pick up never share or lose an order | Two riders and three workers. Every order is carried, delivered or back in the queue |
| [menu](backend/tests/menu.test.js) | a dish that changes between the menu read and the insertion is never sold as it was | The menu change commits while the checkout waits. No order exists afterwards |

## Run on your laptop

Use Node.js 24.x, Git and npm. There are no external runtime packages. The server, worker thread, SQLite driver and test runner are built into Node.

```sh
node -v
npm run setup
npm test
npm start
```

Setup writes local random secrets to an ignored .env once. The default API listens on 127.0.0.1 port 3000. In a second terminal, run the demo against the running server.

```sh
npm run demo
```

Visit [API docs](http://127.0.0.1:3000/docs), [OpenAPI JSON](http://127.0.0.1:3000/openapi.json) or [health](http://127.0.0.1:3000/health). The demo uses real HTTP endpoints with synthetic actors and shows a full order lifecycle. The optional Swagger UI uses a CDN. The page includes an offline schema reference.

### Try live demo

A visitor clicks **Try live demo** in the dashboard and follows a synthetic ₹180 order on a real Trayce server, with no token or account. Use two terminals.

```sh
npm run demo:live                              # 1. repository root
cd frontend && npm ci && npm run dev          # 2. then open http://127.0.0.1:5173
```

- It does not need `npm start` or `.env`. For each visitor the runner starts a separate copy of the backend with its own temporary database, random secrets and port.
- The API, the signed payment webhook, the dispatch worker, offers and the live stream are the real ones. The people, the payment provider and the riders' GPS are synthetic.
- Watch the whole order, or play the **customer**, **restaurant**, **rider** or **operations** role. The other roles stay automatic unless you turn that off.
- The browser gets one random key that opens only its own sample. Actor tokens and the payment secret stay in the runner.
- A sample ends when the visitor leaves, after a minute with nobody watching, or after 15 minutes. Its server stops and its database is deleted.
- Stop the runner with Ctrl+C. That also deletes every open sample.

`DEMO_PORT` changes the port (default 3100, also set `TRAYCE_DEMO_TARGET` for the dashboard). `DEMO_PACE=3` makes the automatic steps three times faster. Offers always last 30 real seconds.

### Sign up and log in

Accounts are part of the main backend. There is no extra server or library.

```sh
npm run setup && npm start                     # 1. the backend
npm run admin -- you@example.com               # 2. once, in a second terminal: creates your admin login
cd frontend && npm ci && npm run dev           # 3. then open http://127.0.0.1:5173 and choose "Log in"
```

| Who | How they get an account | What they can do |
| --- | --- | --- |
| Customer | Signs up on the website | Order from a menu, pay with a test payment, follow the order, ask support, cancel until the food is ready |
| Restaurant | An admin adds it on the website | Set its own menu and prices, accept its own orders, mark food ready, search for a rider again, cancel until pickup |
| Rider | An admin adds them on the website | Go online and offline, see the trip and accept offers, pick up and deliver |
| Admin | `npm run admin` on the server | See every website order with its delay check, search for a rider again, cancel until pickup, add restaurants and riders |

- Passwords are stored as scrypt hashes with a random salt. The `accounts` and `sessions` tables are in the same SQLite file as the orders.
- Logging in sets one HttpOnly, SameSite=Strict cookie for seven days. Page scripts cannot read it, and the database keeps only its hash. Logging out deletes the login on the server and closes its live streams.
- After that the cookie does the same job as a bearer token: the server turns it into a role and an ID, and every API rule applies as before. Tokens keep working for API clients.
- Ordering needs `TEST_PAYMENTS_ENABLED=true`, because the only payment is a test payment that moves no money. Setup writes it into a new `.env`. Add the line yourself to an older one. It does not open the evaluation API, and `EVAL_ENABLED` does not open the checkout. An order that was cancelled before it was paid can no longer be paid this way.
- A new restaurant has no dishes. It adds the first ones under "Add your first dish". The browser sends dishes and quantities, and the server works out the price. If a price changed or a dish sold out in the meantime, even while the order was being written, the order is refused and the page shows the new menu.
- If the answer to an order gets lost, the page says so. Ordering the same dishes again repeats the same request, so the food is not ordered twice, even after an order from another restaurant in between. The browser remembers an unfinished order for a day, also after a reload or a logout, and separately for each account. It stores dish IDs, quantities and the total, but no name, address or login. If the browser allows no storage, the page says that this works only until a reload.
- If the earlier try had already arrived and costs something else, or was paid or cancelled, the page says so and pays nothing. If only the answer to the payment got lost, the order stays in the list, with a Pay button if it is still unpaid.
- A rider who switches off "Go online", or logs out, gets no more offers at once. An open offer and an order that is not picked up yet go back to dispatch in the same step, so the rider can no longer accept or pick them up, not even after coming back online. Food already picked up stays with the rider, and the customer still sees it move. Closing the page is not the same: then the rider is offline after 60 silent seconds, as for API riders.
- An offer shows a rider the restaurant, both distances and the delivery area to about a kilometre. The exact destination appears once the order is theirs. After delivery or cancellation, or if they lose the order, the server no longer sends it. If the answer to a delivery gets lost, the page hides that address too, until the server says that the order is still on its way. It does not call the order delivered before the server does.
- People with a login and evaluation actors never meet. An order, an offer, a list or a support answer never crosses from one side to the other, and a bearer token cannot act for a person with a login.
- When no rider was free for five minutes, everyone on the order sees "No rider found". The restaurant or an admin can then start a new search, three times at most, or cancel.
- Logins are limited to ten a minute for one email. A browser that has logged in to that email before has its own count, so a stranger who keeps guessing cannot lock the owner out of it. A browser the owner has never used is still blocked while the guessing goes on.
- One browser holds one login. To play several people at once, use one browser profile for each. Private windows of the same browser share a login.
- Not built: email verification, "forgot password" and real payments. Each needs an outside service. A rider's position is the area on their account, not live GPS.

### Test logins

These are for API clients and graders. `POST /api/eval/actors` creates new synthetic actors and returns one token for each. It works only while `EVAL_ENABLED=true`, which `npm run setup` turns on locally. Otherwise it answers 404. It was on at the hosted backend on 26 December 2026.

```sh
curl -X POST http://127.0.0.1:3000/api/eval/actors \
  -H 'Content-Type: application/json' \
  -d '{"riders":1,"restaurants":1,"customers":1,"near":{"lat":28.61,"lng":77.21},"rider_capacity":2}'
```

For the hosted backend, replace `http://127.0.0.1:3000` with `https://trayce-dispatch-production.up.railway.app`.

The 201 response has this shape. The capital words stand for real values.

```json
{
  "riders": [{"id": "RIDER_ID", "capacity": 2, "token": "RIDER_TOKEN"}],
  "restaurants": [{"id": "RESTAURANT_ID", "token": "RESTAURANT_TOKEN"}],
  "customers": [{"id": "CUSTOMER_ID", "token": "CUSTOMER_TOKEN"}]
}
```

- Send a token as `Authorization: Bearer CUSTOMER_TOKEN`, or paste it into the Authorize box in the API docs. It lasts 24 hours and acts only as that one actor.
- A new rider counts as online for 60 seconds. After that, send location pings to keep getting offers.
- The endpoint never creates admins. An admin token needs the server's own `JWT_SECRET`. For local use, `npm run token` prints one that lasts an hour.
- Tokens alone cannot pay for an order, because the payment webhook is signed with `WEBHOOK_SECRET`. To see a full delivery, run `npm run demo` locally.

### Configuration and migrations

Use [the environment template](.env.example) for a manual setup. Local setup enables evaluation and generates independent secrets once. Set real deployment values through the service environment.

| Setting | Purpose |
| --- | --- |
| JWT_SECRET, WEBHOOK_SECRET | Required distinct values. Use a random JWT signing key of at least 32 characters and the exact mock provider secret |
| HOST, PORT, DB_FILE | Local defaults 127.0.0.1, 3000 and data/trayce.sqlite. Explicit HOST wins. A Railway project, service or environment ID sets the default host to 0.0.0.0. A local PORT alone keeps loopback. Railway uses 0.0.0.0, its supplied port and /data/trayce.sqlite on persistent storage |
| EVAL_ENABLED | Only the string true enables test actors. The factory never creates admins |
| TEST_PAYMENTS_ENABLED | Only the string true lets customers with a login pay with a test payment. Off means that the website takes no orders |
| QUEUE_WORKERS | Default one. Zero is for manual worker tests and keeps readiness unhealthy |
| RADIUS_M, SURGE_RADIUS_M | Normal 5,000 m. Setup sets surge to 8,000 m. Omitting surge keeps the normal radius |
| DISPATCH_GIVE_UP_SECONDS | Default 300. Positive whole seconds before the queue stops looking for a rider. Invalid values fail startup |
| GEMINI_API_KEY, GEMINI_MODEL | Optional key and model, default gemini-3.5-flash-lite. Leave the key blank to stay local |
| GEMINI_TIMEOUT_MS | Total provider budget in milliseconds. Default 4000, range 100–8000 |

The server applies numbered files in [database/migrations](database/migrations) once in a transaction before worker startup. The sequence creates the schema, adds payment reconciliation, adds event triggers, indexes due and assigned work, indexes active load and admin ordering, adds accounts, separates them from evaluation actors, then adds menus, repeated searches and the rider's offline switch. Use SQLite-aware backups before upgrading a persistent database. Never edit already applied migrations.

## API contract

The test factory is enabled by local setup. It mints 24-hour bearer JWTs. Copy the correct actor token into the Authorize box in the API docs. Never publish a token, local environment file or database.

| Method | Path | Behavior |
| --- | --- | --- |
| POST | /api/eval/actors | Test fixture only. Provide riders, restaurants, customers, near with lat and lng, and rider_capacity. |
| POST | /api/orders | Customer JWT plus Idempotency-Key. Supply restaurant_id and either total or priced items. Optional delivery_location defaults to customer coordinates. delivery_address may be plain text. |
| POST | /api/payments/webhook | Provider signature over exact request bytes. A success marks the order paid. |
| POST | /api/orders/{id}/status | Restaurant accepts paid orders and marks them READY. Assigned rider moves to PICKED_UP and DELIVERED. Admin can intervene. |
| POST | /api/riders/{id}/location | Own rider JWT, numeric lat and lng every five seconds. |
| GET | /api/riders/{id}/offers | Own rider JWT. Active offers have offer_id, order_id and expires_ms. |
| POST | /api/riders/{id}/offers/{offerId}/accept | Own rider JWT. Atomic acceptance, HTTP 409 when invalidated. |
| GET | /api/orders/{id} | Customer, assigned rider, restaurant or admin. Includes status, total, location and ETA when available. |
| GET | /api/orders/{id}/track | Customer or admin. Server-sent events. Each default message event (onmessage) carries one current JSON snapshot. |
| POST | /api/support/ask | Customer or admin. Supply order_id and question. |
| GET | /api/admin/delays | Up to 200 active orders with operational delay categories. Mint a local development admin token with npm run token. |

The website uses a few more endpoints, which need a login cookie. The API docs describe each one. The twelve above do not change for evaluation actors.

| Method | Path | Behavior |
| --- | --- | --- |
| POST, GET | /api/auth/signup, login, logout, me | Cookie login, see [Sign up and log in](#sign-up-and-log-in) |
| POST | /api/accounts | Admin adds a restaurant or rider |
| GET | /api/orders | The caller's own orders, up to 30. Those that found no rider come first |
| GET, POST | /api/restaurants/{id}/menu | Read a menu, or add a dish to your own |
| POST | /api/restaurants/{id}/menu/{itemId} | Change a price, or switch a dish on or off |
| POST | /api/orders/{id}/pay | Customer pays with a test payment. Answers 409 for a cancelled order |
| POST | /api/orders/{id}/search | Restaurant or admin searches for a rider again, after `search_ended` turns true |
| POST | /api/riders/{id}/availability | Rider goes online or offline with `{"available":false}` |

A customer with a login sends `{"restaurant_id":"...","items":[{"menu_item_id":"...","quantity":2}],"total":360}` to POST /api/orders. A line with a price is refused. `total` is optional. If it differs from the server's own, the answer is 409 PRICE_CHANGED. A dish that is sold out answers 409 ITEM_UNAVAILABLE. In both cases no order exists. Repeating a request that did create an order returns that order at its first price, whatever the menu says now.

Start with POST /api/eval/actors and then POST /api/orders. Example bodies in that order follow.

```json
{"riders":2,"restaurants":1,"customers":1,"near":{"lat":28.61,"lng":77.21},"rider_capacity":2}
```

```json
{"restaurant_id":"REPLACE_WITH_RESTAURANT_ID","items":[{"name":"Thali","quantity":1,"price":180}],"delivery_location":{"lat":28.63,"lng":77.22}}
```

Coordinates accept latitude and longitude as aliases of lat and lng. Conflicting values return 400. A delivery_address can be coordinates or non-empty text. Text is not geocoded or stored, so without delivery_location the order uses the customer's coordinates.

The payment event contains id, type payment.succeeded and data containing order_id and amount in the same units as the returned total. Send X-Signature as t=TIMESTAMP,v1=HEX where HEX is HMAC-SHA256 with WEBHOOK_SECRET over the timestamp in Unix seconds followed by a dot and the original body. See backend/scripts/client.js for an independent Node implementation. The allowed clock skew is five minutes. Duplicate events are rejected with 409. Customer cancellation is allowed while PLACED or ACCEPTED. Restaurant and admin may also cancel READY before pickup. No refund integration is included.

Amounts must be positive numbers with at most two decimals, up to 10,000,000. An order accepts 1–100 items when supplied and 1–1,000 units per item. A supplied total may exceed the sum of the priced items, for fees and tax, but never fall below it. The payment must equal the order total exactly. Without a total, every item needs a price and the total is their sum. A valid signature with an unknown order returns 404 and a mismatched amount returns 422.

The first matching payment receipt returns 200 even after cancellation. In that case `paid` becomes true and the status stays `CANCELLED`. A second receipt returns 409. The local SQLite view `payment_reconciliation` lists paid cancellations for manual review, including the receipt ID, order ID, amount in minor units and time recorded. `LATE_PAYMENT` means cancellation committed first. `CANCELLED_AFTER_PAYMENT` means the payment committed first. Neither case starts dispatch or issues a refund.

The server limits requests in one-minute windows per process. Evaluation allows 60 requests and webhooks allow 2,400 per direct socket peer. Forwarding headers do not select a bucket. A reverse proxy can therefore share one quota across clients. Authenticated calls allow 2,400 per actor with a separate 30-call support limit. Authenticated traffic also has a 60,000-request ceiling per direct peer per minute to bound rotating identities. Quota exhaustion returns 429. The first 10,000 distinct counters are exact. Later keys use a fixed-size conservative counting sketch. Collisions can reject a caller early under extreme load. New identities no longer fail simply because the exact table filled. No extra evaluation token is required.

The error form is `{"error":{"code":"INVALID_INPUT","message":"..."}}`. Retrying an order with the same customer, key and payload returns the existing order. Reusing the key with different data returns 409.

For live tracking set CUSTOMER_TOKEN and ORDER_ID locally, then run the following in a terminal. Close it with Ctrl+C.

```sh
curl -N -H "Authorization: Bearer $CUSTOMER_TOKEN" "http://127.0.0.1:3000/api/orders/$ORDER_ID/track"
```

## Order lifecycle and dispatch

A customer creates PLACED with an idempotency key scoped to that customer. A matching receipt sets paid. The restaurant advances PLACED → ACCEPTED → READY. A rider accepts an offer while status stays READY, then advances PICKED_UP → DELIVERED. Cancellation before pickup follows the role rules above. Only authorized participants can read the order. Customer tracking and support additionally check ownership. Admin access uses a separately issued token.

SQLite BEGIN IMMEDIATE serializes competing dispatch batches. A unique pending offer per order reserves a slot. A partial unique index on ACCEPTED offers enforces one winner. At 30 seconds an offer stops being acceptable even if the expiry worker runs later. Pending offers for offline riders are withdrawn. Offline assignment recovery before pickup cancels the exact old winner and requeues atomically. The former rider loses pickup rights. A rider with a login who goes offline or logs out gives up offers and assignments in that same transaction. After pickup the rider retains the food and stale location becomes an operations alert.

The queue stops looking for a rider after DISPATCH_GIVE_UP_SECONDS, so old undeliverable orders cannot take the slots of new riders. The age counts from the last assignment revocation, otherwise from readiness. An unexpired offer is never interrupted. The order stays READY with no due time, and support says that no rider was found and the order needs manual help. The queue does not pick it up again by itself. The restaurant or an admin can cancel it, and it stays in the admin delays view until then. On orders between people with a login they can also start another full search, three times at most. The age then counts from that moment. One guarded update restarts it, so two clicks at once start one search.

### Modules

- backend/server.js serves HTTP and starts backend/queue.js in a worker thread. The HTTP status change commits READY and a due time in the same database row. A partial index on due_ms forms a durable queue. No rider selection runs in the local HTTP route. database/writer.js serializes API mutations on a dedicated thread with at most 1,024 outstanding messages. HTTP reads use a WAL snapshot. Waits for a competing writer or disk commit stay off the HTTP thread.
- backend/api/dispatch.js selects a nearby online rider. Pending offers reserve capacity. A unique index prevents two live offers on an order. The acceptance transaction checks the database clock, current offer, rider freshness, order status and remaining capacity before assignment. Competing operations serialize under SQLite's write lock. Expired offers rotate to an untried rider first.
- backend/api/actors.js replaces one location per rider. A latitude index narrows candidates and a 3D unit-sphere distance ranks them. Pings older than or equal to 60 seconds are excluded. The default radius is 5 km. Local setup allows up to 8 km under supply pressure.
- backend/api/tracking.js sends an immediate snapshot and shares refreshes across subscribers on committed changes. A five-second safety read covers missed notifications. Heartbeats run after 15 idle seconds. Expired credentials and terminal orders close the stream. A slow consumer retains only its latest pending update. Offline coordinates represent the last observation with online=false. ETA uses straight-line distances, a road-distance multiplier and assumed speed. It includes a pickup allowance and becomes unknown if the rider is stale. It does not use live traffic.
- ai/support.js authorizes support requests, executes read-only functions and renders database facts. The optional provider never writes an answer to the customer.
- backend/api/accounts.js signs people up, logs them in and out, and turns the login cookie into the same role and ID that a token gives.
- backend/api/menu.js keeps each restaurant's dishes and is the only place where an order from a person with a login gets its price. The order stores its own copy of names and prices.
- backend/demo is an optional local runner for "Try live demo". It does not start with `npm start`.
- This version uses a single persistent SQLite database with WAL, a local worker pool and per-process rate limits. It assumes a single host. A multi-host deployment would need coordinated storage, capacity checks, a shared limiter and push-based fan-out. The load test does not prove production scale.

### Support and operational evidence

The server authenticates the customer or admin and verifies order access before any external request. With a key, [Gemini function calling](https://ai.google.dev/gemini-api/docs/function-calling) selects one parameterless function from get_order, get_tracking (including ETA), get_delay_evidence and get_order_history. The configurable [Flash-Lite model](https://ai.google.dev/gemini-api/docs/models/gemini-3.5-flash-lite) receives only allowlisted question words. Any word with a digit in it is dropped first, so no part of an order ID is sent. Names, addresses, payment records, order identifiers, tokens and coordinates are excluded from the request by design. Filtering can lose context.

The server rejects unknown tools, arguments and multiple calls. It reads a fresh authorized snapshot after selection and executes the chosen function. Required status, tracking and delay fields are always computed. History is limited to six recent event types. The selected_tool field identifies the chosen operation. tool_calls records the common get_order read and any additional executed operation. Common response fields are projected from that same row. No model prose is rendered. The source field reports gemini or local. A 502 or 504 without Retry-After can trigger one retry if at least 1.5 seconds remain in the same four-second default budget. Missing credentials, timeouts, provider errors and malformed replies use local English, Hindi and Hinglish naive Bayes classification. Database errors return 503. In three live probes on 24 December 2026, English and Hindi used Gemini, while the Hinglish request timed out and fell back to verified local facts. In a second check that day, three of four questions used Gemini and one in Hindi timed out. The standard test suite stays offline.

### Dispatch preferences and limits

**Capacity release.** After delivery, cancellation, rider provisioning or reconnection, one worker gets a hint to reconsider up to 12 unreserved jobs, including future retries. An expired reservation also schedules a pass. Revocations requeue atomically. Early scans preserve the original retry deadline if nobody qualifies. Normal 1.5-second retries remain durable. Duplicate acceptance continues to return 409 so concurrent attempts have exactly one successful response.

**Surge.** The worker samples up to 128 unreserved queued jobs, including sleeping retries, and counts demand per restaurant. If at least three are waiting and demand exceeds available normal-radius slots, it uses the configured surge radius for that shop in this batch. The estimate subtracts active assignments and unexpired reservations from online rider capacity. The worker recomputes pressure on the next batch and rechecks eligibility inside the write transaction.

**Pairing.** A worker can sequence two same-restaurant pickups together if their ready times differ by at most 30 seconds and their drops are within 0.004 degrees in the coordinate plane. It also considers up to 24 current assignments or reservations. This bounds the extra straight-line drop leg to about 445 m. No order waits for a partner. The nearest eligible rider still wins each initial offer. The earlier equal-distance preference remains. Cancellation, pickup, payment and delivery remain independent. No road routing or detour-aware ETA is implied.

## Order history and delay evidence

On startup the local server applies pending SQL migrations. Migration 0003 adds order_events and a nullable pickup estimate. SQLite triggers record the event inside the original write. Events retain rider and offer IDs when applicable. A failed transaction rolls back the changes and events together. Existing orders gain history from their next transition onwards. There is no backfill or public timeline endpoint.

For an internal audit, bind one authorized order ID to the following query. Use the event ID to break millisecond ties.

```sql
SELECT event_type, occurred_ms, rider_id, offer_id
FROM order_events WHERE order_id = ? ORDER BY occurred_ms, id;
```

`POST /api/support/ask` and each row of `GET /api/admin/delays` share the same rules. Existing `delay_reason` values remain available and admin `age_seconds` still measures time since the last order update. New fields use whole seconds. Missing or inapplicable durations are null.

| Field | Meaning |
| --- | --- |
| stage, stage_age_seconds | Current operational step and time since it began, including time since closure for a closed order |
| order_age_seconds | Time since order creation |
| food_ready_seconds | Time from food readiness until pickup, cancellation or now, including all assignment attempts |
| assignment_wait_seconds | Current unassigned READY wait since FOOD_READY, the last RIDER_ASSIGNMENT_REVOKED or the last repeated search, whichever came last. Pending offer expiry or withdrawal never resets it |
| last_ping_age_seconds | Age of the active assigned rider's latest recorded location |
| expired_offers | Count of offers the worker marked EXPIRED for this order |
| is_delayed, delay_category, threshold_seconds | Current operational assessment and its threshold. UNKNOWN has a null assessment. CLOSED has no active delay |
| verified_root_cause | Null until independent evidence of a cause exists |

The operational defaults below are configurable with positive whole seconds in the server environment. Restart for changes. Invalid settings fail startup. Reaching the exact threshold counts as delayed.

| Setting | Default | Measurement and category |
| --- | ---: | --- |
| DELAY_PAYMENT_SECONDS | 120 | Creation until payment, PAYMENT_DELAY |
| DELAY_RESTAURANT_SECONDS | 180 | Confirmed payment until acceptance, RESTAURANT_ACCEPTANCE_DELAY |
| DELAY_PREPARATION_SECONDS | 1200 | Acceptance until READY, PREPARATION_DELAY |
| DELAY_DISPATCH_SECONDS | 180 | Current assignment search, DISPATCH_DELAY |
| DELAY_PICKUP_SECONDS | 420 | Current assignment until pickup, PICKUP_DELAY |
| DELAY_TRANSIT_BUFFER_SECONDS | 300 | Time in transit compared with the estimate saved at pickup plus this buffer, IN_TRANSIT_DELAY |

ON_TRACK applies to the current step only. For example, after 15 minutes of food readiness a new 10-second search can still be within its threshold. A missing search start on a legacy order stays unknown even when ready_ms exists. A fresh rider location at pickup supplies the initial transit estimate. Later pings change the live ETA only. There is no guaranteed arrival time. A rider silent for at least 60 seconds takes priority as LOCATION_STALE, an operational alert that does not establish the cause of any delay. The 60-second rule and 30-second offer lifetime are fixed.

## Tests and simulation

```sh
npm test
npm run simulate
npm run simulate -- 300 100 115
```

Tests use independent temporary databases. The simulator needs a running test service. Its arguments are orders, riders and order-submission seconds. Defaults are 200, 100 and 120. Run it against an isolated database with no other live riders. In a new terminal you can use `DB_FILE=data/run-$(date +%s).sqlite QUEUE_WORKERS=3 npm start` after stopping the previous server. Completion can extend past the submission window. Review the printed counts and latency before claiming a result.

### Isolated release verification

```sh
npm run verify
npm run benchmark -- 300 100 120
npm run benchmark:sse
npm run benchmark:geo
npm run benchmark:lock
npm run benchmark:capacity
npm run benchmark:routes
npm run smoke
```

The first command includes tests, the idle queue, geo, SSE, lock, capacity-release and route benchmarks, a one-minute real expiry and offline scenario, a capacity burst, dense and distributed fixtures and the full 300-order run. The other commands run individual checks. With no arguments, npm run benchmark launches 200 orders and 100 moving riders. These commands start isolated services or use private in-memory databases. The older npm run simulate command targets an already running service and cannot inspect its event history.

### Measured local results

The backend suite now passes 188/188 tests, 18 of them for the live demo and 64 for accounts, menus, separation, repeated searches and riders. The benchmark numbers in this section come from the earlier full verification on 24 December 2026, when the suite had 90 tests, and predate the latest dispatch, order and tracking fixes. That local macOS arm64 run on Node 24.24.0 delivered all 300 orders with 100 moving riders, five restaurants, 25 streams and one dispatch worker. All reached READY in 119.616 seconds. The final delivery arrived at 122.428 seconds. The audit checked 2,400 events and found zero overlapping owners, overloads or row mismatches.

READY-to-offer p50/p95/p99 was 1/7/7 ms. READY-to-accept p95 was 802 ms including the simulated rider polling cycle. Capacity release to offer p95 was 4 ms in a separate one-rider test. The surge fixture used two riders inside 5 km and one additional rider beyond 5 km, pairing six orders into three compatible pickups. Strict nearest-rider preference still applies.

Location p99 improved from 91.26 to 9.09 ms in the same local workload. Peak RSS rose from 103 to 154 MiB, and the five-rider capacity burst still took 5.841 seconds at p95 to issue an offer. See [measurements and limits](docs/PERFORMANCE.md) for the actual workloads and sample sizes. Verify the public proxy, persistent storage, resource limits and provider behavior after an authorized deployment.

## What runs where

State on 2 January 2027, after pull request #5 was merged. The hosted backend and the hosted page run different versions, so a feature in this repository is not always a feature of the hosted service.

| Part | Version | What it has |
| --- | --- | --- |
| Hosted backend on Railway | `main` at c792947, deployed on 2 January 2027. Every merge to `main` deploys by itself | The published API, plus accounts, menus, repeated searches and the offline switch, with the dispatch, checkout and privacy fixes of 2 January. Checked there by reading only: it is healthy, its API description is the same as in this repository, and the account endpoints ask for a login. Sign-up, orders and deliveries with accounts were tested on local copies only |
| Hosted dashboard on Vercel | `main` at 37032ff, built on 26 December 2026 | Browser simulation and Live order. No login, and no live demo. The builds of c1e5302 and c792947 failed, so the page did not change. The Vercel project must build from `frontend`, which was called `dashboard` before. See the [release checklist](docs/LAUNCH.md#before-publication) |
| Live demo | Not hosted | Runs on a local copy only, with `npm run demo:live` |

## Deployment notes

See [operator checklist](docs/LAUNCH.md) before connecting a host.

## AI usage log

Built with AI assistants. This log uses the Git history, the local handover notes, the earlier Claude Code sessions in this project and the owner's own statements. The owner's statements are the source for the tool name in the Codex rows, and for the whole of the ChatGPT and Claude (chat) rows. Commits carry the owner's name whichever tool was used.

| Date | Tool | What it did | How it was checked |
| --- | --- | --- | --- |
| 23 Dec 2026 | Codex | Generated the starter project, ran it locally and saved it as the first commit (89ca60e) | 7 of 7 tests passed and one demo order was delivered |
| 23 Dec 2026 | Claude Code | Reviewed the starter, read-only | 7 of 7 tests passed, and a local run delivered 300 of 300 orders with no double assignment. Six tests reproduced problems, such as an order stuck with an offline rider and a late payment that was not recorded |
| 23 Dec 2026 | Codex | Took orders back from riders who go offline before pickup (bc7cbd6) | 9 of the first 10 new tests failed before the fix. Then 19 of 19 passed |
| 23 Dec 2026 | Codex | Recorded late payments and tightened token checks, input checks and request limits (0e43f09) | 7 of the first 13 new tests failed before the fixes. Then 37 of 37 passed |
| 23 Dec 2026 | Claude Code | Reviewed the first three commits before publishing, read-only | 37 of 37 tests passed, 300 of 300 orders were delivered with no double assignment, and no secret was found in the history. The weak AI support was still open |
| 24 Dec 2026 | Codex | Added order history and delay rules (d51fe8c) | The first eight new tests failed before the change. Then 52 of 52 passed |
| 24 Dec 2026 | Codex | Made dispatch wake faster, added Gemini with a local fallback, shared live tracking reads, and added audit scripts, benchmarks and CI (cdd05d3, 764fa68, f6d4047, 83b70fe, 6752861) | 75 of 75 tests passed. A local run delivered 300 of 300 orders with no double assignment and no rider over capacity |
| 24 Dec 2026 | Codex | Wrote up the measurements, corrected benchmark timing and tried Gemini live (b4164a9, a44bad1, 6dac004) | Load runs were repeated after the timing fix. English, Hindi and Hinglish test questions each used Gemini, and another customer got a 403 |
| 24 Dec 2026 | Claude Code | Reviewed the code at a44bad1, read-only | 75 of 75 tests passed, and 300 of 300 orders were delivered with no double assignment and no rider over capacity. It found no critical fault and five serious risks: the default network address on Railway, a lockout after 10,000 callers in a minute, batching and surge that rarely or never took effect, and Gemini timeouts |
| 24 Dec 2026 | Codex | Kept request limits bounded, sped up offers when a slot frees, made surge depend on waiting orders and free riders, grouped nearby pickups from the same shop, moved API writes to their own thread and capped Gemini time (82f53e2, 9075f89, a7bdc0e, 01e9fe5, 9bc201d) | 90 of 90 tests passed and 300 of 300 orders were delivered. Live Gemini worked in English and Hindi. Hinglish timed out and used the local fallback |
| 24 Dec 2026 | Claude Code | Reviewed those changes up to 9bc201d, read-only | 90 of 90 tests passed and 300 of 300 orders were delivered with no double assignment. Killing the writer thread under load lost none of the 205 confirmed writes. One Hindi question to live Gemini timed out and used the local fallback. It found nothing that should block publishing |
| 25 Dec 2026 | Claude Code | Built the dashboard with a simulated demo and one-order live tracking (e03b8ea) | 107 of 107 dashboard tests and 90 of 90 backend tests passed. Also tried in Chromium, and separate Claude Code agents reviewed it in three read-only rounds |
| 25 Dec 2026 | Claude Code | Put the dashboard online on Vercel, linked it in the README and recorded the hosted checks (e533918) | The hosted files matched the tested build. One unpaid synthetic order was followed live and cancelled |
| 26 Dec 2026 | Claude (chat) | Reviewed the repository, found the dispatch, validation and SSE issues and wrote the fix prompts | A 300-order test with five parallel accepts per offer had no double assignment |
| 26 Dec 2026 | Claude Code | Stopped endless searches for a rider, accepted address text and totals with fees, and sent tracking as default SSE messages (d0afb55, e523a2e, 29889a1) | Each fix began with a failing test. Then 104 of 104 backend and 110 of 110 dashboard tests passed, and 300 of 300 orders were delivered |
| 26 Dec 2026 | Claude Code | Took local AI tool settings (5fce983) and internal notes (28bf08f) out of the repository, recorded the fixes (27ef557) and updated the test count (5031b95) | Both suites were rerun on merged main. 104 of 104 and 110 of 110 passed |
| 26 Dec 2026 | Claude Code | Kept every part of an order ID away from Gemini, which also ended a randomly failing test (b5edfea) | A new test with a fixed ID failed before the fix. Then the Gemini tests passed in 60 of 60 runs, and 105 of 105 backend tests passed |
| 26 Dec 2026 | Claude Code | Wrote ARCHITECTURE.md, the feature status, the test logins section and this log | Statements were compared with the code, the tests and the sources named above. Then 105 of 105 backend and 110 of 110 dashboard tests passed |
| 30 Dec 2026 | Claude Code | Added sign-up and login for four roles, and the local live demo. Sorted the code into frontend, backend, ai and database folders | 131 of 131 backend and 161 of 161 dashboard tests passed. Full orders were also run in Chromium on desktop and phone sizes, on the production build |
| 1 Jan 2027 | Claude Code | Kept evaluation actors apart from people with a login, moved prices to the server, made a failed rider search visible and repeatable, stopped strangers locking people out of their login, gave test payments their own setting, fixed a randomly failing demo test and added the dashboard to CI | Each fix began with a failing test. Then 156 of 156 backend and 176 of 176 dashboard tests passed. The same 58 requests were sent to this version and to main, and all had the same status and error code. Four people also took an order to delivery in Chromium |
| 1 Jan 2027 | Claude Code | After an independent review: stopped test payments on cancelled orders, let riders go offline by choice and see the trip, made checkout retries safe across restaurants, and limited the demo's cleanup to its own files | Each fix began with a failing test, and guards were broken on purpose to check that a test notices. Then 169 of 169 backend and 187 of 187 dashboard tests passed. A database written by main, with an order in every state, was upgraded and each open order delivered |
| 2 Jan 2027 | Claude Code | After a second review: going offline hands back open work in the same transaction, a menu change during checkout refuses the order, a repeated search starts its own wait, checkouts survive a reload, and riders lose the exact address after delivery | Each problem was first shown by failing tests. 47 guards were then broken one at a time, and the tests that missed four of them were strengthened. Then 187 of 187 backend and 224 of 224 dashboard tests passed |
| 2 Jan 2027 | Claude Code | After the fixes were reviewed again: a lost answer to a delivery, to going offline or to logging out now also removes the address from the rider's page | Reproduced in Chromium first. 9 of the 11 new tests failed before the fix, the other two check that an address is kept when nothing changed. Then 187 of 187 backend and 235 of 235 dashboard tests passed |
| 2 Jan 2027 | OpenAI Codex (ChatGPT) | Read the failed CI run of c792947, reproduced the race behind it in the live demo, and wrote the fix with a test | Passed on by the owner as a tested patch. The next row has the second check |
| 2 Jan 2027 | Claude Code | Reviewed and applied that patch, so a sample that ends always gives its real reason, and corrected the hosted versions in this README | The new test fails without the fix, with the same message as in CI. 28 answers from before and after have the same status and error code. Then 188 of 188 backend and 235 of 235 dashboard tests passed |
| Date not recorded | ChatGPT | Helped write prompts and read the review reports | No separate check is recorded |
