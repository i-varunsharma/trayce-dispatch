import {check, coords, field, int, money, str, sql, one, valid, uid, NOW, meters, travelSeconds} from './common.js';
import {accountOnly,allow,sameSide} from './auth.js';
import {onSale,priceOrder,restaurantExists,stillOnSale} from './menu.js';

function canonical(x,depth=0) {
  valid(depth<=64,'Order data nested too deeply');
  valid(typeof x!=='number' || Number.isFinite(x),'Invalid number');
  if (Array.isArray(x)) return x.map(v=>canonical(v,depth+1));
  if (x && typeof x==='object') return Object.fromEntries(Object.keys(x).sort().map(k=>[k,canonical(x[k],depth+1)]));
  return x;
}
/** A rider with a login knows the exact destination only while the order is theirs to deliver.
 *  Evaluation riders keep the published fields. */
const destinationHidden=(a,o)=>a?.role==='rider' && a.account &&
  !(o.rider_id===a.sub && ['READY','PICKED_UP'].includes(o.status));
/** `a` is who will read it. Pass it wherever that can be a rider. */
export function orderJson(o,a) {
  return {id:o.id,status:o.status,total:o.total/100,paid:!!o.payment_id,
    customer_id:o.customer_id,restaurant_id:o.restaurant_id,rider_id:o.rider_id,
    delivery_location:destinationHidden(a,o)?null:{lat:o.lat,lng:o.lng},items:JSON.parse(o.items),
    created_at:new Date(o.created_ms).toISOString(),updated_at:new Date(o.updated_ms).toISOString()};
}
export const SEARCH_RETRIES=3;
/** The food is ready, but dispatch stopped looking for a rider. Nothing more happens by itself. */
export const searchEnded=o=>o.status==='READY' && !o.rider_id && o.due_ms===null;
export function owner(a,o) {
  check(o && sameSide(a,o),404,'NOT_FOUND','Unknown order');
  check(a.role==='admin' || o[a.role+'_id']===a.sub,403,'FORBIDDEN','This order belongs to another actor');
  return o;
}
/** Evaluation orders state their own price, as the published API says. */
function statedPrice(body) {
  const items=body.items===undefined?[]:body.items;
  valid(Array.isArray(items) && items.length<=100 && (!('items' in body) || items.length>0),'Provide 1 to 100 items');
  let sum=0, allPriced=items.length>0;
  for(const item of items) {
    valid(item && typeof item==='object' && !Array.isArray(item),'Invalid item');
    str(item.name??item.item_id??item.id??item.menu_item_id??item.sku,'item name or id');
    const qty=int(field(item,'quantity','qty',1),1,1000,'quantity');
    const price=field(item,'price','unit_price');
    if(price===undefined) allPriced=false;
    else sum+=money(price)*qty;
  }
  const amount=field(body,'total','amount');
  valid(amount!==undefined || allPriced,'Provide total or priced items');
  const total=amount===undefined?int(sum,1,1000000000,'total'):money(amount);
  // Fees and tax can raise the total. The payment must still match it exactly.
  valid(sum<=total,'Total is below the item sum');
  return {items,total,sold:[]};
}
async function fingerprintOf(body) {
  const hash=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(canonical(body))));
  return Array.from(new Uint8Array(hash),x=>x.toString(16).padStart(2,'0')).join('');
}
const sameOrder=(o,fingerprint)=>check(o.fingerprint===fingerprint,409,'KEY_CONFLICT','This key has different order data');
export async function createOrder(db,a,body,key) {
  allow(a,'customer');
  str(key,'Idempotency-Key');
  valid(!('customer_id' in body) || body.customer_id===a.sub,'Customer must match token');
  const restaurant=str(body.restaurant_id,'restaurant_id');
  let price;
  if(a.account) {
    // The menu may have changed since the first attempt, so a retry looks for its order before the prices.
    // It reads the menu even earlier. If that one has changed already, the first attempt is over and can be found.
    const menu=(await onSale(db,restaurant).all()).results;
    const earlier=await one(db,'SELECT * FROM orders WHERE customer_id=? AND idem=?',a.sub,key);
    if(earlier) {
      sameOrder(earlier,await fingerprintOf(body));
      return {order:orderJson(earlier),created:false};
    }
    await restaurantExists(db,restaurant);
    price=priceOrder(menu,body);
  } else price=statedPrice(body);
  const {items,total,sold}=price;
  let p=null;
  for(const key of ['delivery_location','delivery_address','dropoff','customer_location','delivery']) {
    if(!Object.hasOwn(body,key)) continue;
    // Address text has no coordinates. Without another location the insert uses the customer's.
    if(key==='delivery_address' && typeof body[key]==='string') {
      valid(body[key].trim().length>0,'Invalid delivery_address');
      continue;
    }
    const point=coords(body[key]);
    valid(!p || (p.lat===point.lat && p.lng===point.lng),'Conflicting destinations');
    p=point;
  }
  const fingerprint=await fingerprintOf(body);
  const id=uid();
  // The unique constraint decides which request wins, even across servers.
  const [,lookup,menu]=await db.batch([
    sql(db,`INSERT INTO orders(id,customer_id,restaurant_id,idem,fingerprint,total,items,lat,lng,status,created_ms,updated_ms,account)
      SELECT ?,c.id,r.id,?,?,?,?,coalesce(?,c.lat),coalesce(?,c.lng),'PLACED',${NOW},${NOW},c.account
      FROM actors c JOIN actors r ON r.id=? AND r.role='restaurant' AND r.account=c.account
      WHERE c.id=? AND c.role='customer' AND ${stillOnSale} ON CONFLICT(customer_id,idem) DO NOTHING`,
      id,key,fingerprint,total,JSON.stringify(items),p?.lat??null,p?.lng??null,restaurant,a.sub,JSON.stringify(sold)),
    sql(db,'SELECT * FROM orders WHERE customer_id=? AND idem=?',a.sub,key),
    ...(a.account?[onSale(db,restaurant)]:[])
  ]);
  const o=lookup.results[0];
  if(!o && a.account) {
    // The menu changed after it was read. Its state in the same transaction says how.
    priceOrder(menu.results,body);
    check(false,409,'PRICE_CHANGED','A price on this menu has changed');
  }
  check(o,404,'NOT_FOUND','Unknown restaurant or customer');
  sameOrder(o,fingerprint);
  return {order:orderJson(o),created:o.id===id};
}

/** A signed receipt can arrive after the order was cancelled. That money is real, so it is
 *  recorded for reconciliation. A test checkout passes late=false and never pays such an order. */
export async function pay(db,b,late=true) {
  const event=str(b.id,'payment id');
  valid(b.type==='payment.succeeded','Unsupported payment event');
  const order=str(b.data?.order_id,'order_id');
  const amount=money(b.data?.amount);
  // Check status at write time. A cancellation that won the race stays terminal.
  // The unique payment_id and the NULL guard cover both replay and double payment.
  // Narrow the conflict check to replay. OR IGNORE can also suppress a history constraint.
  const paid=await one(db,`UPDATE orders SET payment_id=?,updated_ms=${NOW},
      late_payment_ms=CASE WHEN status='CANCELLED' THEN ${NOW} END
    WHERE id=? AND total=? AND payment_id IS NULL
      AND (status='PLACED' OR (status='CANCELLED' AND ?=1))
      AND NOT EXISTS (SELECT 1 FROM orders WHERE payment_id=?) RETURNING *`,
    event,order,amount,+late,event);
  if (!paid) {
    const current=await one(db,'SELECT total FROM orders WHERE id=?',order);
    check(current,404,'NOT_FOUND','Unknown order');
    check(current.total===amount,422,'AMOUNT_MISMATCH','Amount must match order total');
    check(false,409,'PAYMENT_CONFLICT','Event already processed, order paid or closed');
  }
  return {received:true,...orderJson(paid)};
}
/** Checkout for the website while there is no real payment provider. No money moves.
 *  Its own setting, because EVAL_ENABLED also opens the public actor factory. */
export async function payTest(env,a,id) {
  const db=env.DB;
  allow(a,'customer');
  accountOnly(a);
  check(env.TEST_PAYMENTS_ENABLED==='true',403,'TEST_PAYMENTS_OFF','Test payments are off on this server');
  const order=owner(a,await one(db,'SELECT * FROM orders WHERE id=?',id));
  // A repeated click finds the order already paid.
  if(order.payment_id) return orderJson(order);
  return pay(db,{id:'test-'+id,type:'payment.succeeded',data:{order_id:id,amount:order.total/100}},false);
}
const transitions={
  ACCEPTED:['PLACED','restaurant'], READY:['ACCEPTED','restaurant'],
  PICKED_UP:['READY','rider'], DELIVERED:['PICKED_UP','rider']
};
export async function changeStatus(db,a,id,b) {
  const target=str(b.status,'status');
  const cancel=target==='CANCELLED';
  valid(cancel || Object.hasOwn(transitions,target),'Unknown target status');
  const pickup=target==='PICKED_UP';
  const before=owner(a,await one(db,pickup
    ? `SELECT o.*,r.lat AS rider_lat,r.lng AS rider_lng,r.seen_ms FROM orders o
       LEFT JOIN actors r ON r.id=o.rider_id WHERE o.id=?`
    : 'SELECT * FROM orders WHERE id=?',id));
  if(cancel) allow(a,'customer','restaurant','admin');
  else allow(a,transitions[target][1],'admin');
  const from=cancel ? (a.role==='customer'?['PLACED','ACCEPTED']:['PLACED','ACCEPTED','READY'])
    : [transitions[target][0]];
  check(from.includes(before.status),409,'INVALID_TRANSITION','Illegal transition from '+before.status);
  check(cancel || before.payment_id,409,'PAYMENT_REQUIRED','Confirm payment before accepting');
  const ready=target==='READY';
  const estimate=pickup && before.rider_id
    ? travelSeconds(meters({lat:before.rider_lat,lng:before.rider_lng},before)) : null;
  // Setting due_ms and READY is one write. A process crash cannot lose a committed job.
  const changes=[sql(db,`UPDATE orders SET status=?,updated_ms=${NOW},
    ready_ms=CASE WHEN ?=1 THEN ${NOW} ELSE ready_ms END,
    pickup_estimate_seconds=CASE WHEN ?>${NOW}-60000 THEN ? ELSE pickup_estimate_seconds END,
    due_ms=CASE WHEN ?=1 THEN ${NOW} ELSE NULL END
    WHERE id=? AND status=? AND (?!='PICKED_UP' OR (rider_id IS NOT NULL AND accepted_offer IS ?))
      AND (?='admin' OR ?!='rider' OR rider_id=?) RETURNING *`,
    target,+ready,before.seen_ms??null,estimate,+ready,id,before.status,target,before.accepted_offer,a.role,a.role,a.sub)];
  if(cancel) changes.push(sql(db,`UPDATE offers SET state='CANCELLED' WHERE order_id=? AND state='PENDING'
    AND EXISTS (SELECT 1 FROM orders WHERE id=? AND status='CANCELLED')`,id,id));
  const [out]=await db.batch(changes);
  check(out.results.length,409,'STATE_CONFLICT','Order changed or has no assigned rider');
  return orderJson(out.results[0],a);
}
