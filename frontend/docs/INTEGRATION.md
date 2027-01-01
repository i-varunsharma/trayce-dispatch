# Integration report

What the dashboard uses from the Trayce backend, how the hosted page reaches it, and what the backend would need before a real fleet view is possible. **No backend file was modified.** Every suggested backend change is a proposal for after the competition deadline. The current dashboard needs none of them.

Written on 25 December 2026. Since then the backend gained accounts and menus, and `vercel.json` now also forwards their endpoints. The [dashboard README](../README.md#deploy-on-vercel) has the current list.

## Used today

| Endpoint | Role | Used for |
| --- | --- | --- |
| `GET /health` | None | "Backend ready", "unreachable" or a dispatch problem, every 30 seconds while the live tab is visible |
| `GET /api/orders/{id}/track` | Customer | Live status, payment, items, rider position, ETA |
| `POST /api/support/ask` | Customer | Support answers and delay evidence |

## How the hosted page reaches the backend

**Direct browser calls do not work, and no backend change is needed to fix that.** The production backend at `https://trayce-dispatch-production.up.railway.app` sends no `Access-Control-*` headers. Its answer to a preflight `OPTIONS` request on `/track` is 401 without them, so a browser on another domain blocks the call. Both were checked on 25 December 2026.

The dashboard therefore calls its own domain, and [`vercel.json`](../vercel.json) forwarded three paths at the time of this report:

| Path on the dashboard | Backend path |
| --- | --- |
| `/backend/health` | `/health` |
| `/backend/api/orders/{id}/track` | `/api/orders/{id}/track` |
| `/backend/api/support/ask` | `/api/support/ask` |

| Requirement | How it is met | State |
| --- | --- | --- |
| Nothing else is reachable | No wildcard. The order ID must be 36 characters of hex and dashes | Tested with Vercel's routing library. 16 other paths, including actor creation, the payment webhook, admin and order creation, were not forwarded |
| Responses are never cached or shared | `x-vercel-enable-rewrite-caching: 0` and `Cache-Control: private, no-store, no-transform` on `/backend` | Checked on the hosted page: every `/backend` response carried `private, no-store, no-transform` |
| `Authorization` reaches the backend | The browser sends it on a same-origin request | Checked on the hosted page with a test customer's token |
| Live updates stream | `no-transform`, and the backend already sends `X-Accel-Buffering: no` | Checked on the hosted page. A cancellation appeared 1.6 seconds after it was sent |
| Dropped streams recover | Client retries with backoff, and treats 40 silent seconds as a dead link | Tested by killing and restarting a local backend. On the hosted page, a stream cut by a network fault was back in 1.4 seconds |

Two side effects:

- **Shared quotas.** The backend counts per-peer limits by socket address. Behind a proxy, many visitors look like one peer and share its limit of 60,000 authenticated requests a minute. The limits per customer (2,400 requests and 30 support questions a minute) are unaffected. Logins from browsers that are new to an email share 120 a minute, and sign-ups another 120.
- **Long streams.** Vercel documents a 120-second limit on proxied requests and does not say how it treats streams. If it ends one, the client reconnects and the header reads "Reconnecting" for about a second. Still unproved: the longest single stream so far ran for about 86 seconds.

### Check after the first deployment

Run on 25 December 2026 against [trayce-dispatch.vercel.app](https://trayce-dispatch.vercel.app). All five requests below answered as shown, and one test order was followed until it was cancelled. Point 2 is the only one left open. Repeat the checks after changing `vercel.json`.

Replace the host with the dashboard's own address.

```sh
D=https://YOUR-DASHBOARD.vercel.app
ID=00000000-0000-4000-8000-000000000000

curl -i $D/backend/health                               # 200 and {"ok":true,...}
curl -i $D/backend/api/orders/$ID/track                 # 401 from the backend, cache-control has no-store
curl -i -X POST $D/backend/api/eval/actors              # 404 from Vercel, never the backend
curl -i -X POST $D/backend/api/payments/webhook         # 404 from Vercel
curl -i $D/backend/api/admin/delays                     # 404 from Vercel
```

The rest needs one open order. `npm run live-order` refuses any backend that is not local, so create the order by hand from the repository root. **This writes to the production database:** one synthetic restaurant, one synthetic customer and one unpaid order, which the command cancels after three minutes. It works only while the backend has `EVAL_ENABLED=true`, and needs no secret.

```sh
BASE_URL=https://trayce-dispatch-production.up.railway.app node --input-type=module -e "
import { client, sleep } from './backend/scripts/client.js';
const c = client();
const { restaurants: [shop], customers: [me] } = await c.actors(0, 1, 1);
const order = await c.create(me, shop);
console.log('Order ID\n' + order.id + '\n\nCustomer token\n' + me.token);
await sleep(180_000);
await c.set(order.id, me, 'CANCELLED');
console.log('Cancelled');
"
```

Connect to it in **Live order** straight away and leave the page open until the command ends:

1. "Live" in the header and "Awaiting payment" on the order prove that the `Authorization` header gets through and that the stream is not held back. "The token is missing, invalid or expired." means the header was lost.
2. Note whether it reconnects at about 120 seconds. One short "Reconnecting" is expected and not a fault.
3. "Order cancelled" should appear within a few seconds of the command printing "Cancelled". That proves updates still arrive after three minutes.

### If the proxy ever has to go

CORS in the backend is the alternative. It would have to answer `OPTIONS`, allow one exact origin (never `*`), and allow the `Authorization` and `Content-Type` headers. The backend's address would also need adding to `connect-src` in `vercel.json`.

## Needed for a real fleet view

The demo's map, table and metrics have no live version, because the API has nothing to feed them. `GET /api/admin/delays` comes closest, but it has no coordinates or riders, stops at 200 rows and needs an admin token, which must never reach a public page.

| Missing | Smallest useful addition |
| --- | --- |
| Operator sign-in | A separate read-only `operator` role with short-lived tokens issued by a server. Do not reuse `admin`, which can change orders |
| Active orders | `GET /api/ops/orders?status=&cursor=` with ID, status, paid, restaurant, rider, drop-off and updated time |
| Fleet | `GET /api/ops/riders` with position, last seen, capacity, active and held slots |
| Metrics | `GET /api/ops/metrics`, counted in SQL so the browser never downloads every order |
| Live changes | `GET /api/ops/stream`, sending `order_events` rows with the row ID as the SSE `id:`, so a client can resume with `Last-Event-ID` |

`order_events` already stores the history that the timeline and feed would need.

## Smaller gaps

| Gap | Effect on the dashboard | Possible change |
| --- | --- | --- |
| No history for one order | The live timeline starts when you connect | `GET /api/orders/{id}/events` for the order's owner |
| Orders carry `restaurant_id` only | No restaurant name or pickup marker in live mode | Add `restaurant: { name, lat, lng }` |
| Rider capacity is not exposed | Shown as "Not provided by the API" | None. It is reasonable to hide this from customers |
| No `Retry-After` on 429 | The client waits a full minute | Send the seconds left in the window |
| No currency field | ₹ is assumed | Add `currency` |

Adding fields or endpoints leaves the published contract intact. Renaming or removing fields would not.

## Before exposing the backend more widely

`POST /api/eval/actors` creates accounts without a login whenever `EVAL_ENABLED=true`. The competition's graders may need it, so leave it alone until judging ends, then consider turning it off. The dashboard's proxy does not forward it.

## Deployment side effects

- The backend tests run `backend/tests` and `ai/tests`, so they do not pick up the dashboard's tests. CI runs both, as two separate jobs.
- Railway deploys automatically from `main`, so every push redeploys the backend, even when only documentation or `frontend/` changed. A watch path that excludes `frontend/` would avoid that.
- The Railway service was seen to stop after some minutes without traffic, and its first answer after waking was a 503 from `/health`. An external cron job now requests `/health` every two minutes. After 13 minutes with no other traffic from us, the first request answered 200.
