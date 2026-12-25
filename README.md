# Trayce

Trayce coordinates food delivery from checkout to live tracking. The challenge models a city handling 50,000 orders a day. A READY order should reach a nearby online rider within seconds, with one owner at a time and no rider over capacity. Trayce also verifies mock payments, explains delays using recorded evidence and exposes a synthetic evaluation API. Use synthetic data only.

**Live** · [Dispatch dashboard](https://trayce-dispatch.vercel.app) · [API docs](https://trayce-dispatch-production.up.railway.app/docs) · [Health](https://trayce-dispatch-production.up.railway.app/health)

The dashboard opens on a simulated fleet that runs in your browser and is labelled as simulated. Its **Live order** tab follows one real order on this backend. See the [dashboard README](dashboard/README.md).

**Stack** · Node.js 24, JavaScript modules, built-in HTTP, Web Crypto, SQLite WAL, worker threads and server-sent events. No external runtime packages. Optional Gemini function calling.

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

See [performance and complexity](docs/PERFORMANCE.md) and the [Railway checklist](docs/LAUNCH.md).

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

### Configuration and migrations

Use [the environment template](.env.example) for a manual setup. Local setup enables evaluation and generates independent secrets once. Set real deployment values through the service environment.

| Setting | Purpose |
| --- | --- |
| JWT_SECRET, WEBHOOK_SECRET | Required distinct values. Use a random JWT signing key of at least 32 characters and the exact mock provider secret |
| HOST, PORT, DB_FILE | Local defaults 127.0.0.1, 3000 and data/trayce.sqlite. Explicit HOST wins. A Railway project, service or environment ID sets the default host to 0.0.0.0. A local PORT alone keeps loopback. Railway uses 0.0.0.0, its supplied port and /data/trayce.sqlite on persistent storage |
| EVAL_ENABLED | Only the string true enables test actors. The factory never creates admins |
| QUEUE_WORKERS | Default one. Zero is for manual worker tests and keeps readiness unhealthy |
| RADIUS_M, SURGE_RADIUS_M | Normal 5,000 m. Setup sets surge to 8,000 m. Omitting surge keeps the normal radius |
| DISPATCH_GIVE_UP_SECONDS | Default 300. Positive whole seconds before the queue stops looking for a rider. Invalid values fail startup |
| GEMINI_API_KEY, GEMINI_MODEL | Optional key and model, default gemini-3.5-flash-lite. Leave the key blank to stay local |
| GEMINI_TIMEOUT_MS | Total provider budget in milliseconds. Default 4000, range 100–8000 |

The server applies numbered files in [drizzle](drizzle) once in a transaction before worker startup. The sequence creates the schema, adds payment reconciliation, adds event triggers, indexes due and assigned work, then indexes active load and admin ordering. Use SQLite-aware backups before upgrading a persistent database. Never edit already applied migrations.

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

Start with POST /api/eval/actors and then POST /api/orders. Example bodies in that order follow.

```json
{"riders":2,"restaurants":1,"customers":1,"near":{"lat":28.61,"lng":77.21},"rider_capacity":2}
```

```json
{"restaurant_id":"REPLACE_WITH_RESTAURANT_ID","items":[{"name":"Thali","quantity":1,"price":180}],"delivery_location":{"lat":28.63,"lng":77.22}}
```

Coordinates accept latitude and longitude as aliases of lat and lng. Conflicting values return 400. A delivery_address can be coordinates or non-empty text. Text is not geocoded or stored, so without delivery_location the order uses the customer's coordinates.

The payment event contains id, type payment.succeeded and data containing order_id and amount in the same units as the returned total. Send X-Signature as t=TIMESTAMP,v1=HEX where HEX is HMAC-SHA256 with WEBHOOK_SECRET over the timestamp in Unix seconds followed by a dot and the original body. See scripts/client.js for an independent Node implementation. The allowed clock skew is five minutes. Duplicate events are rejected with 409. Customer cancellation is allowed while PLACED or ACCEPTED. Restaurant and admin may also cancel READY before pickup. No refund integration is included.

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

SQLite BEGIN IMMEDIATE serializes competing dispatch batches. A unique pending offer per order reserves a slot. A partial unique index on ACCEPTED offers enforces one winner. At 30 seconds an offer stops being acceptable even if the expiry worker runs later. Pending offers for offline riders are withdrawn. Offline assignment recovery before pickup cancels the exact old winner and requeues atomically. The former rider loses pickup rights. After pickup the rider retains the food and stale location becomes an operations alert.

The queue stops looking for a rider after DISPATCH_GIVE_UP_SECONDS, so old undeliverable orders cannot take the slots of new riders. The age counts from the last assignment revocation, otherwise from readiness. An unexpired offer is never interrupted. The order stays READY with no due time, and support says that no rider was found and the order needs manual help. The queue does not pick it up again. The restaurant or an admin can cancel it, and it stays in the admin delays view until then.

### Modules

- local/server.js serves HTTP and starts local/queue.js in a worker thread. The HTTP status change commits READY and a due time in the same database row. A partial index on due_ms forms a durable queue. No rider selection runs in the local HTTP route. local/writer.js serializes API mutations on a dedicated thread with at most 1,024 outstanding messages. HTTP reads use a WAL snapshot. Waits for a competing writer or disk commit stay off the HTTP thread.
- worker/dispatch.js selects a nearby online rider. Pending offers reserve capacity. A unique index prevents two live offers on an order. The acceptance transaction checks the database clock, current offer, rider freshness, order status and remaining capacity before assignment. Competing operations serialize under SQLite's write lock. Expired offers rotate to an untried rider first.
- worker/actors.js replaces one location per rider. A latitude index narrows candidates and a 3D unit-sphere distance ranks them. Pings older than or equal to 60 seconds are excluded. The default radius is 5 km. Local setup allows up to 8 km under supply pressure.
- worker/tracking.js sends an immediate snapshot and shares refreshes across subscribers on committed changes. A five-second safety read covers missed notifications. Heartbeats run after 15 idle seconds. Expired credentials and terminal orders close the stream. A slow consumer retains only its latest pending update. Offline coordinates represent the last observation with online=false. ETA uses straight-line distances, a road-distance multiplier and assumed speed. It includes a pickup allowance and becomes unknown if the rider is stale. It does not use live traffic.
- worker/support.js authorizes support requests, executes read-only functions and renders database facts. The optional provider never writes an answer to the customer.
- This version uses a single persistent SQLite database with WAL, a local worker pool and per-process rate limits. It assumes a single host. A multi-host deployment would need coordinated storage, capacity checks, a shared limiter and push-based fan-out. The load test does not prove production scale.

### Support and operational evidence

The server authenticates the customer or admin and verifies order access before any external request. With a key, [Gemini function calling](https://ai.google.dev/gemini-api/docs/function-calling) selects one parameterless function from get_order, get_tracking (including ETA), get_delay_evidence and get_order_history. The configurable [Flash-Lite model](https://ai.google.dev/gemini-api/docs/models/gemini-3.5-flash-lite) receives only allowlisted question words. Names, addresses, payment records, order identifiers, tokens and coordinates are excluded from the request by design. Filtering can lose context.

The server rejects unknown tools, arguments and multiple calls. It reads a fresh authorized snapshot after selection and executes the chosen function. Required status, tracking and delay fields are always computed. History is limited to six recent event types. The selected_tool field identifies the chosen operation. tool_calls records the common get_order read and any additional executed operation. Common response fields are projected from that same row. No model prose is rendered. The source field reports gemini or local. A 502 or 504 without Retry-After can trigger one retry if at least 1.5 seconds remain in the same four-second default budget. Missing credentials, timeouts, provider errors and malformed replies use local English, Hindi and Hinglish naive Bayes classification. Database errors return 503. In the latest three live probes, English and Hindi used Gemini, while the Hinglish request timed out and fell back to verified local facts. The standard test suite stays offline.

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
| assignment_wait_seconds | Current unassigned READY wait since FOOD_READY or the last RIDER_ASSIGNMENT_REVOKED. Pending offer expiry or withdrawal never resets it |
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

The backend suite now passes 104/104 tests. The benchmark numbers in this section come from the earlier full verification on 24 December 2026, when the suite had 90 tests, and predate the latest dispatch, order and tracking fixes. That local macOS arm64 run on Node 24.24.0 delivered all 300 orders with 100 moving riders, five restaurants, 25 streams and one dispatch worker. All reached READY in 119.616 seconds. The final delivery arrived at 122.428 seconds. The audit checked 2,400 events and found zero overlapping owners, overloads or row mismatches.

READY-to-offer p50/p95/p99 was 1/7/7 ms. READY-to-accept p95 was 802 ms including the simulated rider polling cycle. Capacity release to offer p95 was 4 ms in a separate one-rider test. The surge fixture used two riders inside 5 km and one additional rider beyond 5 km, pairing six orders into three compatible pickups. Strict nearest-rider preference still applies.

Location p99 improved from 91.26 to 9.09 ms in the same local workload. Peak RSS rose from 103 to 154 MiB, and the five-rider capacity burst still took 5.841 seconds at p95 to issue an offer. See [measurements and limits](docs/PERFORMANCE.md) for the actual workloads and sample sizes. Verify the public proxy, persistent storage, resource limits and provider behavior after an authorized deployment.

## Deployment notes

See [operator checklist](docs/LAUNCH.md) before connecting a host.

## AI use

Built with AI coding assistants (Codex and Claude Code). Design decisions,
trade-offs and known limits are documented in this README and docs/PERFORMANCE.md.
