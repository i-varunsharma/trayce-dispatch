# Architecture

The Trayce backend is one Node.js 24 process with one SQLite file. It uses no external packages, message broker or cache. The [dashboard](frontend/README.md) is a separate React app. The code is in `backend/`, `ai/`, `database/` and `frontend/`, as shown in the [project structure](README.md#project-structure). See the [README](README.md) for setup and [PERFORMANCE.md](docs/PERFORMANCE.md) for measurements.

```mermaid
flowchart LR
  Apps[Customer, restaurant and rider apps]
  Pay[Mock payment provider]
  Gemini[Gemini, optional]
  subgraph Node[One Node.js process]
    API[HTTP thread: checks, reads, live tracking]
    Writer[Writer thread: API writes]
    Dispatch[Dispatch thread: picks riders]
  end
  DB[(SQLite file, WAL mode)]
  Apps -->|Requests with a token| API
  API -->|Live order updates| Apps
  Pay -->|Signed webhook| API
  API -->|Reads| DB
  API --> Writer
  Writer -->|Saves| DB
  API -. Wake-up hint .-> Dispatch
  Dispatch <-->|Due orders and offers| DB
  API -. Known question words only .-> Gemini
```

## Data model

| Table | Key columns | Unique indexes |
| --- | --- | --- |
| `actors`: customers, restaurants, riders | `role`, `account`, `capacity`, `lat`, `lng`, `seen_ms`, `available` | `id` |
| `orders` | `status`, `account`, `total`, `rider_id`, `due_ms`, `search_retries` | `(customer_id, idem)`, `payment_id`, `accepted_offer` |
| `offers`: every offer to a rider | `order_id`, `rider_id`, `state`, `expires_ms` | `one_open`: one PENDING per order. `one_winner`: one ACCEPTED per order |
| `accounts`: people who can log in | `role`, `name`, `password` hash | `email` |
| `menu_items`: what a restaurant sells | `restaurant_id`, `name`, `price`, `available` | `(restaurant_id, name)` |
| `sessions`: open logins | `account_id`, `expires_ms` | `token_hash` |
| `order_events`: order history | `order_id`, `event_type`, `occurred_ms` | `once_per_order`: one-time events. `once_per_offer`: each type once per offer |

`due_ms` is the dispatch queue. It is set only while an order is READY without a rider, so the queue survives a restart. Triggers in the [schema](database/migrations) write each event in the same transaction as the change.

## The path of one order

1. **Create.** Retrying with the same `Idempotency-Key` and data returns the same order.
2. **Pay.** The webhook signature must be valid and at most five minutes old, and the amount must equal the total. Each payment ID works once.
3. **Prepare.** The restaurant can accept only a paid order. Marking it READY sets `due_ms` in the same update.
4. **Offer.** The dispatch thread picks the nearest rider who was seen in the last 60 seconds and has a free slot, within 5 km of the restaurant or further when that shop is busy. Riders not yet offered this order come first.
5. **Accept.** The rider has 30 seconds, then the offer moves on. If nobody is free, dispatch retries after 1.5 seconds. After five minutes it stops. The restaurant or an admin can then cancel the order or, on website orders, search again up to three times.
6. **Deliver.** The rider marks PICKED_UP, then DELIVERED. The customer sees status, location and ETA through server-sent events.

## Stopping double assignment and late accepts

- **One writer at a time.** An accept runs in a `BEGIN IMMEDIATE` transaction, and SQLite allows one writer, so two accepts cannot overlap.
- **Everything is checked inside it.** The offer is this rider's, still PENDING and not expired. The rider is online and below capacity. The order is READY with no rider. Otherwise nothing changes and the rider gets an error, usually 409.
- **Late accepts lose.** The time is read after the lock is held, and exactly 30 seconds is too late.
- **Unique indexes are the safety net.** Even a code bug cannot give an order two accepted offers.
- **Capacity.** Active orders and open offers both use a slot when a new offer is made.
- **Silent riders.** After 60 seconds without a ping, a rider loses open offers and orders not yet picked up. Those orders return to the queue.
- **Riders who switch off.** A rider with a login can also go offline by choice, which sets `available` to 0. The same transaction cancels their open offers and takes back orders they have not picked up, so those are due for dispatch at once. If a pickup commits first, the food stays with the rider. If going offline commits first, the pickup fails, and it still fails after they come back online. A late ping cannot undo it, because pings never write this column. Logging out does the same and deletes the session in that transaction.

See [dispatch.js](backend/api/dispatch.js) and the [race tests](README.md#dispatch-race-tests).

## How location writes scale

- A ping updates the rider's one row and keeps no old positions. A hundred riders pinging every five seconds make 20 updates a second.
- A writer thread saves pings, so the HTTP thread does not wait for a lock. When 1,024 writes are waiting, the API answers 503.
- The index `nearby(role, lat, seen_ms)` narrows riders to a latitude band before an exact distance check. It is not a full spatial index.
- In a local run with 300 orders and 100 riders, 99% of pings finished within 9.09 ms.
- All writes share one SQLite writer. With many more riders, live locations would move out first, for example to Redis.

## Accounts

The API accepts two kinds of proof. An API client sends a signed token. The website sends a login cookie. [accounts.js](backend/api/accounts.js) turns the cookie into the same role and ID that a token holds, so there is one set of rules for both.

1. **Sign up.** One transaction writes the account and its row in `actors`. The password is stored as a scrypt hash.
2. **Log in.** The server creates a random key, puts its hash in `sessions` and sends the key as an HttpOnly cookie.
3. **Every request.** The server looks up the hash. No row, or an expired one, means 401. A change must also come from our own page.
4. **Log out.** The row is deleted, so a copied cookie stops working, and open live streams of that login close.

Anyone can sign up as a customer. Only an admin adds restaurants and riders, and the first admin is created on the server.

**Two sides.** Anyone can create evaluation actors while `EVAL_ENABLED=true`, so they must not reach real people. `account` is 1 for a person with a login and 0 for an evaluation actor, and an order copies it from its customer. Creating, offering, accepting, reading and support all compare it. A token whose ID belongs to a person with a login is refused.

**Prices.** An evaluation order states its own price, as the published API says. A person with a login sends dish IDs and quantities, and the server adds up its own menu. The total on the customer's screen travels along only to be compared. The `INSERT` itself checks once more that every dish is still on sale at the price just used. A menu change that commits in between therefore refuses the order, and no order is ever stored at an old price.

**Lost answers.** The browser stores the idempotency key, the cart and the total before it sends an order, and forgets them once the payment is confirmed. The same cart then repeats the same request, also after a reload, and the server answers with the order it already has. The server looks for that order before it looks at prices, so PRICE_CHANGED always means that there is none. The record is kept per account for a day and gives no access to anything.

**What a rider may see.** `delivery_location` is sent only to the customer, the restaurant, an admin and the rider who has the order. After delivery or cancellation the rider gets null instead, and so does a page that is still open. The page also drops the address by itself when the answer to a delivery, to going offline or to logging out is lost, because the change may have been saved. Only a list that it asked for afterwards brings the address back. Evaluation riders keep the field, because the published API has it. An offer carries the restaurant, and the destination rounded to 0.01 degrees, about a kilometre. The delivery distance is measured to that rounded point, so it gives nothing more away.

**Payments.** A signed webhook is real money, so it is recorded even after a cancellation. A test payment is not, so its single UPDATE accepts only a PLACED order.

**Login limits.** Ten attempts a minute for one email stop guessing, but a stranger could use them up on purpose. After a successful login the browser therefore also gets a signed device cookie for that email. It opens nothing. It only gives that browser its own count.

## Local live demo

"Try live demo" is a small extra server ([demo](backend/demo)) for your own computer. It listens on 127.0.0.1 only, does not start with `npm start` and is not on the hosted service. Each visitor gets a private backend process with a temporary database. The runner holds every token, signs the mock payment and plays the roles the visitor has not taken. It moves an order only through the public API, so every rule still applies. One queue per sample handles automatic steps and clicks, so they cannot race. It reads the sample's history through a read-only database connection. At the end a sample deletes its own database files by name and then the empty folder. Its backend refuses to start in any folder that the runner did not make.

## Trade-offs

- **SQLite, not Postgres and Redis.** One transaction covers the order, offer, capacity and queue, with no other service to run. The cost is one writer and one machine.
- **Nearest rider, not batch matching.** Each order gets a quick, simple decision. The cost is uneven work: only 16 of 100 riders got orders in the 300-order run.
- **Straight-line ETA.** It needs no map service, but it ignores roads and traffic. It uses distance plus 25%, at 20 km/h, plus two minutes before pickup.
- **Single server.** There is nothing to coordinate, but if it stops, the service stops. Orders, offers and the queue stay in the database.

A second server would need a shared database, shared rate limits and shared tracking updates. None of that is built.
