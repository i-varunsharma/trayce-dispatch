# Trayce

Order dispatch and live tracking backend for the Tomato Live challenge. This is a runnable evaluation build. Use synthetic data only.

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

## API contract

The test factory is enabled by local setup. It mints 24-hour bearer JWTs. Copy the correct actor token into the Authorize box in the API docs. Never publish a token, local environment file or database.

| Method | Path | Behavior |
| --- | --- | --- |
| POST | /api/eval/actors | Test fixture only. Provide riders, restaurants, customers, near with lat and lng, and rider_capacity. |
| POST | /api/orders | Customer JWT plus Idempotency-Key. Supply restaurant_id and either total or priced items. Optional delivery_location defaults to customer coordinates. |
| POST | /api/payments/webhook | Provider signature over exact request bytes. A success marks the order paid. |
| POST | /api/orders/{id}/status | Restaurant accepts paid orders and marks them READY. Assigned rider moves to PICKED_UP and DELIVERED. Admin can intervene. |
| POST | /api/riders/{id}/location | Own rider JWT, numeric lat and lng every five seconds. |
| GET | /api/riders/{id}/offers | Own rider JWT. Active offers have offer_id, order_id and expires_ms. |
| POST | /api/riders/{id}/offers/{offerId}/accept | Own rider JWT. Atomic acceptance, HTTP 409 when invalidated. |
| GET | /api/orders/{id} | Customer, assigned rider, restaurant or admin. Includes status, total, location and ETA when available. |
| GET | /api/orders/{id}/track | Customer or admin. Server-sent events, one current JSON snapshot per order event. |
| POST | /api/support/ask | Customer or admin. Supply order_id and question. |
| GET | /api/admin/delays | Up to 200 active orders with operational delay categories. Mint a local development admin token with npm run token. |

Start with POST /api/eval/actors and then POST /api/orders. Example bodies in that order follow.

```json
{"riders":2,"restaurants":1,"customers":1,"near":{"lat":28.61,"lng":77.21},"rider_capacity":2}
```

```json
{"restaurant_id":"REPLACE_WITH_RESTAURANT_ID","items":[{"name":"Thali","quantity":1,"price":180}],"delivery_location":{"lat":28.63,"lng":77.22}}
```

The payment event contains id, type payment.succeeded and data containing order_id and amount in the same units as the returned total. Send X-Signature as t=TIMESTAMP,v1=HEX where HEX is HMAC-SHA256 with WEBHOOK_SECRET over the timestamp in Unix seconds followed by a dot and the original body. See scripts/client.js for an independent Node implementation. The allowed clock skew is five minutes. Duplicate events are rejected with 409. Customer cancellation is allowed while PLACED or ACCEPTED. Restaurant and admin may also cancel READY before pickup. No refund integration is included.

Amounts must be positive numbers with at most two decimals, up to 10,000,000. An order accepts 1–100 items when supplied and 1–1,000 units per item. With all prices present, the supplied total must match the sum. With partial prices, the total must cover the priced subtotal. A valid signature with an unknown order returns 404 and a mismatched amount returns 422.

The first matching payment receipt returns 200 even after cancellation. In that case `paid` becomes true and the status stays `CANCELLED`. A second receipt returns 409. The local SQLite view `payment_reconciliation` lists paid cancellations for manual review, including the receipt ID, order ID, amount in minor units and time recorded. `LATE_PAYMENT` means cancellation committed first. `CANCELLED_AFTER_PAYMENT` means the payment committed first. Neither case starts dispatch or issues a refund.

The server limits requests in one-minute windows per process. Evaluation allows 60 requests and webhooks allow 2,400 per direct socket peer. Forwarding headers do not select a bucket. A reverse proxy can therefore share one quota across clients. Authenticated calls allow 2,400 per actor with a separate 30-call support limit. Quota exhaustion returns 429.

The error form is `{"error":{"code":"INVALID_INPUT","message":"..."}}`. Retrying an order with the same customer, key and payload returns the existing order. Reusing the key with different data returns 409.

For live tracking set CUSTOMER_TOKEN and ORDER_ID locally, then run the following in a terminal. Close it with Ctrl+C.

```sh
curl -N -H "Authorization: Bearer $CUSTOMER_TOKEN" "http://127.0.0.1:3000/api/orders/$ORDER_ID/track"
```

## How it works

- local/server.js serves HTTP and starts local/queue.js in a worker thread. The HTTP status change commits READY and a due time in the same database row. A partial index on due_ms forms a durable queue. No rider selection runs in the local HTTP route.
- worker/dispatch.js selects a nearby online rider. Pending offers reserve capacity. A unique index prevents two live offers on an order. The acceptance transaction checks the database clock, current offer, rider freshness, order status and remaining capacity before assignment. Competing operations serialize under SQLite's write lock. Expired offers rotate to an untried rider first.
- worker/actors.js replaces one location per rider. A latitude index narrows candidates and a 3D unit-sphere distance ranks them. Pings older than or equal to 60 seconds are excluded. The default radius is 5 km. Local setup allows up to 8 km for batches of at least ten due jobs.
- worker/tracking.js streams snapshots over SSE and checks for changes every 750 ms. ETA uses straight-line distances, a road-distance multiplier and assumed speed. It includes a pickup allowance and becomes unknown if the rider is stale. It does not use live traffic.
- worker/support.js uses a small local naive Bayes intent classifier and functions that retrieve the authorized order, tracking data and delay evidence. Responses use templates. There is no hosted LLM or API bill for this feature.
- This version uses a single persistent SQLite database with WAL, a local worker pool and per-process rate limits. It assumes a single host. A multi-host deployment would need coordinated storage, capacity checks, a shared limiter and push-based fan-out. The load test does not prove production scale.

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

## Deployment notes

See [operator checklist](docs/LAUNCH.md) before connecting a host. See [Hinglish walkthrough](docs/WALKTHROUGH.md) for a first trace and review questions.
