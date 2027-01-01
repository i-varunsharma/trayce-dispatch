// Creates one synthetic order on a LOCAL backend and walks it through delivery,
// so the dashboard's Live order tab has something real to follow.
//
//   npm run live-order              about 80 seconds
//   npm run live-order -- 3         three times faster
//
// It signs the mock payment with WEBHOOK_SECRET from the local .env, as the
// repository's own demo does. The secret is never printed.
import { client, near, sleep, until } from '../../backend/scripts/client.js';

const base = process.env.BASE_URL ?? `http://127.0.0.1:${process.env.PORT ?? 3000}`;
if (!['127.0.0.1', 'localhost', '[::1]'].includes(new URL(base).hostname)) {
  console.error('This script only runs against a backend on this computer.');
  process.exit(1);
}
const pace = Math.max(0.1, Number(process.argv[2] ?? 1) || 1);
const wait = (seconds) => sleep((seconds * 1000) / pace);
const c = client(base);

const origin = { lat: near.lat + 0.02 * Math.random(), lng: near.lng + 0.02 * Math.random() };
const drop = { lat: origin.lat + 0.011, lng: origin.lng + 0.013 };
const start = { lat: origin.lat - 0.006, lng: origin.lng - 0.004 };
const { riders: [rider], restaurants: [shop], customers: [customer] } = await c.actors(1, 1, 1, 2, origin);

async function ride(from, to, steps) {
  for (let i = 1; i <= steps; i++) {
    await c.ping(rider, {
      lat: from.lat + ((to.lat - from.lat) * i) / steps,
      lng: from.lng + ((to.lng - from.lng) * i) / steps,
    });
    await wait(2);
  }
}

const order = await c.create(customer, shop, undefined, {
  total: undefined,
  items: [{ name: 'Thali', quantity: 1, price: 180 }, { name: 'Lassi', quantity: 2, price: 60 }],
  delivery_location: drop,
});
console.log('\nOpen the dashboard, choose "Live order" and paste these.\n');
console.log(`Order ID\n${order.id}\n`);
console.log(`Customer token (synthetic, valid for 24 hours)\n${customer.token}\n`);

await wait(20);
await c.pay(order);
console.log('Paid');
await wait(4);
await c.set(order.id, shop, 'ACCEPTED');
console.log('Accepted by the restaurant');
await wait(6);
await c.ping(rider, start);
await c.set(order.id, shop, 'READY');
// A rider left online by an earlier run can be nearer and get the first offer. That
// offer lapses after 30 s, so keep this rider online and wait for the next one.
const offer = await until(async () => {
  await c.ping(rider, start);
  const found = (await c.offers(rider)).find((o) => o.order_id === order.id);
  if (!found) await sleep(1_000);
  return found;
}, 75_000).catch(() => {
  console.error('No offer reached this rider in 75 seconds. Wait a minute and run the script again.');
  process.exit(1);
});
await wait(3);
await c.accept(rider, offer);
console.log('Rider assigned');
await ride(start, origin, 8);
await c.set(order.id, rider, 'PICKED_UP');
console.log('Picked up');
await ride(origin, drop, 14);
await c.set(order.id, rider, 'DELIVERED');
console.log('Delivered');
