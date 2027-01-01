# Trayce Dispatch Control Center

**Live: [trayce-dispatch.vercel.app](https://trayce-dispatch.vercel.app)**

Real-time delivery intelligence for the [Trayce dispatch backend](../README.md). A React dashboard with separate modes that are never mixed. The strip under the header always names the source.

- **Browser simulation** runs an invented delivery fleet inside the browser. It needs no backend and no account. An amber "Simulated data" strip stays pinned under the header.
- **Live order** follows one real order on a running Trayce backend, using that customer's own token. Its strip is green and reads "Real backend data" once an order has loaded.
- **Try live demo** takes one sample order through a private backend on this computer. You can watch, or play the customer, restaurant, rider and operations. Its strip reads "Live backend · Sample order". Local only.
- **Log in** is for real accounts. Customers sign up here and order from a menu, restaurants edit theirs, riders go online and accept trips, and each role sees its own orders. Its strip reads "Live backend · Account".

![Browser simulation with the fleet map, metrics, event feed and orders table](docs/screenshots/demo-desktop.jpg)

| | |
| --- | --- |
| ![Capacity rush: 20 orders ready at one restaurant while every rider slot is taken](docs/screenshots/capacity-rush.jpg) | ![Offer timeout: the first rider's offer expires after 30 seconds and the next rider accepts](docs/screenshots/offer-timeout.jpg) |
| **Simulated.** 20 orders become ready at once and no rider goes over two slots | **Simulated.** An unanswered offer expires and the next rider accepts |
| ![Live order: tracking, delay check and events for one order](docs/screenshots/live-order.jpg) | ![Live support: two answers with the backend tool each one used](docs/screenshots/live-support.jpg) |
| **Real backend data.** One order followed over the live stream | **Real backend data.** Support answers and the tool behind each |

![Live demo as the rider: an open offer with 27 seconds left, the map and the order panel](docs/screenshots/live-demo.jpg)

**Live backend, sample order.** Playing the rider in a live demo.

The live screenshots show synthetic test orders on a backend running locally, not a customer's order in production. The older ones predate the current header. There is also a [phone layout](docs/screenshots/mobile.jpg).

## Run it

Needs Node.js 24, version 24.15 or newer. The backend uses the same major version.

```sh
cd frontend
npm ci
npm run dev        # http://127.0.0.1:5173
```

The simulation works straight away. For **Try live demo**, also run `npm run demo:live` in the repository root. For **Log in**, follow [sign up and log in](../README.md#sign-up-and-log-in).

To follow an order by hand in **Live order**, use three terminals:

```sh
npm run setup && npm start             # 1. repository root. Creates .env if missing, then starts the backend on port 3000
cd frontend && npm run dev            # 2. the dashboard
cd frontend && npm run live-order     # 3. creates one synthetic order and prints its ID and token
```

Open **Live order** and paste the two values. The script waits 20 seconds so you can connect, then takes the order from payment to delivery in about a minute. Allow up to 75 seconds more if riders from an earlier run are still online. The script refuses any backend that is not on your own computer.

| Command | What it does |
| --- | --- |
| `npm run check` | Type check, lint, tests and production build |
| `npm test` | Tests only |
| `npm run build` then `npm run preview` | Serves the production build at http://127.0.0.1:4173 with the production security headers |

## What is live and what is simulated

| Part of the screen | Browser simulation | Live order |
| --- | --- | --- |
| Orders, riders, restaurants, metrics, charts | Simulated | Not shown. The API has no fleet endpoint, and its only order list is for admins and has no positions |
| Status, payment, items, ETA, rider position | Simulated | Real, from `GET /api/orders/{id}/track` |
| Event feed and timeline | Full simulated history | Changes seen since you connected. The API has no history endpoint |
| Offers | Simulated | Not shown. The API reveals offers only to the rider |
| Support answers | Built in the browser from simulated facts, labelled "Simulated" | Real, from `POST /api/support/ask`. The label says whether Gemini or the local classifier chose the tool |
| Delay check | Simulated | Real, taken from the latest support answer |
| Map background | OpenStreetMap tiles from OpenFreeMap | Same |

**Live demo.** Same sources as Live order, plus the restaurant, both riders, offers and the order's recorded events with their own times. The demo runner reads those from the sample's own backend, because the public API has no endpoint for them. People, payments and GPS are synthetic. Delay limits are shorter than normal, so a step can become late while you watch.

**Account.** Same sources as Live order, plus a list of the orders that account may see. Customers see the menu of the restaurant they chose, restaurants their own. Prices come from the backend, which refuses an order whose total is out of date. An order that is sent but not yet paid is remembered in `localStorage`, so the same cart does not become a second order after a reload. Riders also see their own offers, with the restaurant, both distances and the rough delivery area. "Go online" sends the area on the rider's account, not live GPS. Switching it off tells the backend at once, and the switch always shows what the backend thinks.

Lines on the map are straight. They are not road routes, and the legend says so.

## Architecture

```text
Demo    SimEngine ── snapshot, 5 times a second ──▶ SimulationStore ──┐
        (seeded, virtual clock)                                       ├─▶ React panels
Live    fetch stream ─▶ SseParser ─▶ parseOrder ─▶ LiveSession ───────┘   MapScene (MapLibre)
        (bearer header)              (validation)
```

`SampleStore` (live demo) and `AccountStore` (log in) add their own requests around the same `LiveSession`. See [accounts](../ARCHITECTURE.md#accounts) and [local live demo](../ARCHITECTURE.md#local-live-demo).

| Folder | Responsibility |
| --- | --- |
| `src/domain` | Types and formulas shared by both modes: statuses, distance, ETA, delay rules |
| `src/sim` | The simulated world. No React, no network, no real clock |
| `src/live` | API client, response validation, event stream, reconnection, token checks |
| `src/sample` | Live demo client and state. Holds the sample's key in memory only |
| `src/account` | Sign-up, login, menu and order requests. `checkout.ts` remembers unsettled orders. The login cookie is HttpOnly, so this code cannot read it |
| `src/map` | MapLibre scene, updated directly instead of through React |
| `src/state` | View models and hooks. Both modes produce the same `OrderDetail`, so one inspector serves both |
| `src/components` | The interface |

The simulator follows the backend's dispatch rules: nearest eligible rider, riders already offered the order go last, one open offer per order, 30-second offers, two slots per rider, reassignment after 60 seconds of GPS silence, and a wider radius under pressure. `tests/parity.test.ts` runs the ported distance, delay and support code against the real modules in `../backend/api` and `../ai`, so a change there that the dashboard has not followed fails a test. The dispatcher itself is a reimplementation and is tested separately. It leaves out pairing of nearby drops, idempotency keys, webhook signatures and the instant wake-up when a slot frees. Freed slots wait for the 1.5-second retry instead.

## Configuration

Nothing is required. To change a value, copy `.env.example` to `.env.local`. Every `VITE_` value is compiled into public JavaScript, so none of them may hold a secret.

| Variable | Default | Purpose |
| --- | --- | --- |
| `VITE_API_BASE_URL` | `/backend` | Where the browser reaches the backend. Setting it to blank turns live mode and login off. Login needs a path on the page's own address |
| `VITE_DEMO_BASE_URL` | `/live-demo` on localhost, otherwise off | Where the browser reaches the live demo runner. Setting it to blank hides "Try live demo" |
| `VITE_API_DOCS_URL` | `https://trayce-dispatch-production.up.railway.app/docs` | Target of the "API docs" link |
| `VITE_GITHUB_URL` | This repository | Target of the "GitHub" link |
| `TRAYCE_PROXY_TARGET` | `http://127.0.0.1:3000` | Which backend `/backend` reaches on your own computer. Read by Vite only and never bundled |
| `TRAYCE_DEMO_TARGET` | `http://127.0.0.1:3100` | Which runner `/live-demo` reaches. Read by Vite only |

## API integration

- `GET /api/orders/{id}/track` is read with `fetch`, because `EventSource` cannot send an `Authorization` header and a token must not go in a URL.
- Every response is checked field by field before use. A malformed one becomes a visible error, not a broken screen.
- A dropped stream retries after 1, 2, 4 and up to 30 seconds, with random jitter. After 40 silent seconds the client assumes the link is dead, because the backend sends a keepalive after 15 idle seconds.
- It does not retry 400, 401, 403 or 404. After a 429 it waits a minute. It stops when the order closes or the token expires.
- The token stays in memory. It is never written to storage, a URL or a log, and it is dropped on disconnect, on switching to the demo and on reload.
- The only thing the page writes to browser storage is an unsettled order of a logged-in customer: its idempotency key, the restaurant, dish IDs, quantities, the total, the time and the order ID. It is removed when the payment is confirmed, and ignored after a day.
- An order without a destination is valid only if the backend sends `null` for it. Then the page shows a dash and draws no drop-off.
- A rider's page drops an address after a delivery, going offline or logging out, also when the answer got lost. The status stays as it was until the backend confirms a new one. A list that was asked for earlier cannot bring the address back.
- Only customer tokens are accepted. Admin, rider and restaurant tokens are refused in the browser before any request.

Endpoints the dashboard would need in order to show a real fleet are listed in the [integration report](docs/INTEGRATION.md).

## Performance decisions

- One timer drives the simulation. It publishes at most five snapshots a second at any speed, however many steps ran in between.
- Records are replaced, never mutated. Unchanged rows keep their identity, so `React.memo` skips them.
- Riders move on the map through one animation loop outside React. The loop stops when nothing is moving.
- Memory is bounded: 300 events (80 drawn), 60 closed orders, 120 chart samples and 40 open orders before new arrivals pause.
- The map (270 kB gzipped, plus a 144 kB worker) and chart (115 kB) load separately from the main bundle (122 kB).
- A background tab does not catch up on lost time. At most one real second is simulated on return.

## Deploy on Vercel

The hosted copy at [trayce-dispatch.vercel.app](https://trayce-dispatch.vercel.app) redeploys on every push to `main`. On 2 January 2027 it still shows the version of 26 December 2026, without login, because the project's Root Directory is still `dashboard`. See [what runs where](../README.md#what-runs-where). To host your own:

1. Import the repository and set **Root Directory** to `frontend`. Leave "Include source files outside of the Root Directory" at its default. The build does not need them.
2. Deploy. No environment variables are needed, because the defaults already point at the production backend. To state them explicitly, set:

   ```text
   VITE_API_BASE_URL=/backend
   VITE_API_DOCS_URL=https://trayce-dispatch-production.up.railway.app/docs
   ```

3. Run the [first-deployment checks](docs/INTEGRATION.md#check-after-the-first-deployment). They cover what cannot be proved before the page is hosted.

**How the proxy works.** The backend sends no CORS headers, so a browser on another domain cannot call it. The dashboard calls its own domain instead, and [`vercel.json`](vercel.json) forwards only these paths:

| Path on the dashboard | Forwarded to the backend as |
| --- | --- |
| `/backend/health` | `/health` |
| `/backend/api/auth/signup`, `login`, `logout`, `me` | The same under `/api/auth` |
| `/backend/api/accounts`, `/backend/api/orders` | `/api/accounts`, `/api/orders` |
| `/backend/api/orders/{id}/track`, `status`, `pay`, `search` | The same under `/api/orders/{id}`, only when the ID has the shape of a UUID |
| `/backend/api/restaurants/{id}/menu`, `menu/{id}` | The same under `/api/restaurants/{id}`, with the same check |
| `/backend/api/riders/{id}/location`, `availability`, `offers`, `offers/{id}/accept` | The same under `/api/riders/{id}`, with the same check |
| `/backend/api/support/ask` | `/api/support/ask` |

Every other `/backend` path answers 404. That includes evaluation actor creation, the payment webhook and the admin delay list. Every forwarded path except health, sign-up and login needs a login or a token. `npm run dev` and `npm run preview` build their proxy from the same list, and `tests/deploy.test.ts` fails if the list grows. The live demo has no rule in `vercel.json`, and the page offers it only on localhost.

Responses under `/backend` belong to one customer, so `vercel.json` turns off Vercel's caching for them and marks them `private, no-store`. Vercel [limits proxied requests to 120 seconds](https://vercel.com/docs/limits) and does not say how that applies to streams. If it cuts one, the dashboard reconnects.

**Previews use production.** A preview of a branch also talks to the production backend, which runs `main`. New account features therefore work on a preview only after the backend has them. Until then the login page says that this server does not have accounts yet, and the other views work.

To point a fork at another backend, change the host in the `destination` lines. To publish the demo alone, set `VITE_API_BASE_URL` to blank.

## Known limitations

- The live demo works only on a local copy. The hosted page does not show it.
- Sign-up and login were tested on a local production build, not yet on the hosted page.
- Live order tracks one order at a time, because of what the API exposes.
- The stream sends the current state and not a history. Steps that happen while disconnected are inferred from the difference, or missed.
- The API does not state a currency. The interface shows ₹.
- The hosted page was checked with one unpaid test order on 25 December 2026. The token, live updates and support answers got through. No single stream has been watched past Vercel's documented 120-second limit yet. The longest ran for about 86 seconds.
- A visitor to the hosted page needs an order ID and that customer's token to use live mode. Nothing in the page creates them. The [integration report](docs/INTEGRATION.md#check-after-the-first-deployment) shows how the owner can create one test order.
- Live answers chosen by Gemini have not been tested through the dashboard. Local-classifier answers have.
- Map tiles come from a free public service with no uptime guarantee. Without them the map keeps its markers on a plain background and says so.
- Simulated figures come from an invented fleet. They say nothing about the backend's performance. For measured results see [PERFORMANCE.md](../docs/PERFORMANCE.md).
