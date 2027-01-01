// A rider with a login: going offline by choice, and what they may know before and after accepting.
import test from 'node:test';
import assert from 'node:assert/strict';
import {AREA,browser,person,team} from './helpers.js';
import {until} from '../scripts/client.js';
import {drain} from '../api/dispatch.js';
import {NOW,sql} from '../api/common.js';
import {audit} from '../scripts/audit.js';

const HOME={lat:28.47731,lng:77.08123};
const away=(lat,lng=0)=>({lat:AREA.lat+lat,lng:AREA.lng+lng});
const code=r=>[r.status,r.body.error?.code];
/** One restaurant, one customer and two riders. Ravi is the nearer one. Nobody is online yet. */
async function crew(t,options={QUEUE_WORKERS:'0'}) {
  const all=await team(t,[['shop','restaurant'],['ravi','rider'],['meena','rider']],options);
  const {c,shop}=all,asha=browser(c);
  asha.id=(await asha.signUp(person('asha@x.test',{location:HOME}))).body.id;
  const ping=(b,at=AREA)=>b.json('POST',`riders/${b.id}/location`,at);
  const available=(b,on)=>b.json('POST',`riders/${b.id}/availability`,{available:on});
  const work=async b=>(await b.json('GET',`riders/${b.id}/offers`)).body;
  const offers=async b=>(await work(b)).offers;
  const accept=(b,offer)=>b.json('POST',`riders/${b.id}/offers/${offer.offer_id}/accept`,{});
  const set=(b,id,status)=>b.json('POST',`orders/${id}/status`,{status});
  const row=id=>sql(c.db,'SELECT status,rider_id,due_ms FROM orders WHERE id=?',id).first();
  async function ready() {
    const {id}=(await asha.order(shop.id)).body;
    await asha.json('POST',`orders/${id}/pay`,{});
    for(const status of ['ACCEPTED','READY']) assert.equal((await set(shop,id,status)).status,200);
    return id;
  }
  /** Every order that waits is due now, so each call is one full dispatch round. */
  const dispatch=()=>{
    sql(c.db,`UPDATE orders SET due_ms=${NOW} WHERE due_ms IS NOT NULL AND NOT EXISTS
      (SELECT 1 FROM offers p WHERE p.order_id=orders.id AND p.state='PENDING')`).all();
    return drain({DB:c.db});
  };
  /** Accepts the one offer this rider has. */
  async function take(b,id) {
    await dispatch();
    const [offer]=await offers(b);
    assert.equal(offer?.order_id,id);
    assert.equal((await accept(b,offer)).status,200);
  }
  return {...all,asha,ping,available,work,offers,accept,set,row,ready,dispatch,take};
}

test('a rider who goes offline gets nothing new at once, not even after a late ping',async t=>{
  const {c,ravi,ping,available,work,offers,ready,dispatch,row}=await crew(t);
  // Counted in the database, because the API hides every offer from an offline rider.
  const made=()=>sql(c.db,'SELECT count(*) AS n FROM offers').first().n;
  assert.equal((await ping(ravi)).body.online,true);
  assert.equal((await work(ravi)).online,true);
  assert.deepEqual((await available(ravi,false)).body,{id:ravi.id,available:false});
  const id=await ready();
  await dispatch();
  assert.deepEqual(await work(ravi),{online:false,offers:[]});
  // This ping was already on its way, or comes from another tab.
  assert.equal((await ping(ravi)).body.online,false);
  await dispatch();
  assert.equal(made(),0);
  assert.ok(row(id).due_ms>0);
  // Only the rider ends it.
  assert.equal((await available(ravi,true)).body.available,true);
  await dispatch();
  assert.deepEqual((await offers(ravi)).map(o=>o.order_id),[id]);
});

test('an open offer is withdrawn and goes to the next rider, without waiting for its 30 seconds',async t=>{
  const {c,ravi,meena,ping,available,offers,accept,ready,dispatch,row}=await crew(t);
  await ping(ravi);
  const id=await ready();
  await dispatch();
  const [offer]=await offers(ravi);
  await ping(meena,away(.01));
  await available(ravi,false);
  // Before the worker has even looked: the offer is not listed and cannot be accepted.
  assert.deepEqual(await offers(ravi),[]);
  assert.deepEqual(code(await accept(ravi,offer)),[409,'OFFER_CONFLICT']);
  await drain({DB:c.db});
  const [next]=await offers(meena);
  assert.equal(next.order_id,id);
  assert.equal(sql(c.db,'SELECT state FROM offers WHERE id=?',offer.offer_id).first().state,'CANCELLED');
  // Coming back does not bring the old offer back.
  await available(ravi,true);
  assert.deepEqual(code(await accept(ravi,offer)),[409,'OFFER_CONFLICT']);
  assert.equal((await accept(meena,next)).status,200);
  assert.equal(row(id).rider_id,meena.id);
  assert.equal(audit(c.db).invalid,0);
});

test('an order not picked up yet is passed on, and one already picked up stays with the rider',async t=>{
  const {c,asha,ravi,meena,ping,available,work,offers,set,row,ready,dispatch,take}=await crew(t);
  await ping(ravi);
  const carried=await ready();
  await take(ravi,carried);
  assert.equal((await set(ravi,carried,'PICKED_UP')).status,200);
  const waiting=await ready();
  await take(ravi,waiting);

  await available(ravi,false);
  await ping(meena,away(.01));
  await drain({DB:c.db});
  assert.deepEqual({...row(carried)},{status:'PICKED_UP',rider_id:ravi.id,due_ms:null});
  assert.equal(row(waiting).rider_id,null);
  assert.deepEqual((await offers(meena)).map(o=>o.order_id),[waiting]);
  assert.equal((await set(ravi,waiting,'PICKED_UP')).status,403);

  // The customer still sees the food move, and the free place on the bike is not filled.
  await ping(ravi,away(.005));
  const {rider_location}=(await asha.json('GET','orders/'+carried)).body;
  assert.deepEqual([rider_location.online,rider_location.lat],[true,AREA.lat+.005]);
  const another=await ready();
  await dispatch();
  assert.deepEqual(await work(ravi),{online:false,offers:[]});
  assert.deepEqual((await offers(meena)).map(o=>o.order_id).sort(),[waiting,another].sort());
  assert.equal((await set(ravi,carried,'DELIVERED')).status,200);
  assert.equal(audit(c.db).invalid,0);
});

test('a running worker passes the offer on within a moment',async t=>{
  const {ravi,meena,ping,available,offers,ready}=await crew(t,{QUEUE_WORKERS:'1'});
  await ping(ravi);
  const id=await ready();
  await until(async()=>(await offers(ravi)).length);
  await ping(meena,away(.01));
  await available(ravi,false);
  // An offer lasts 30 seconds, so this can only be the withdrawal.
  const [offer]=await until(async()=>{ const list=await offers(meena); return list.length && list; },3000);
  assert.equal(offer.order_id,id);
});

test('logging out also means going offline, and the other browser sees it',async t=>{
  const {c,ravi,ping,work,available,ready,dispatch,row}=await crew(t);
  const phone=browser(c);
  await phone.logIn('ravi@x.test');
  phone.id=ravi.id;
  await ping(ravi);
  assert.equal((await work(phone)).online,true);
  await ravi.logOut();
  assert.equal((await work(phone)).online,false);
  const id=await ready();
  await dispatch();
  assert.ok(row(id).due_ms>0);
  await ravi.logIn('ravi@x.test');
  assert.equal((await ravi.json('GET','auth/me')).body.online,false);
  await available(ravi,true);
  assert.equal((await ravi.json('GET','auth/me')).body.online,true);
});

test('silence still means offline after 60 seconds, and the next ping ends it',async t=>{
  const {c,ravi,ping,work,ready,dispatch}=await crew(t);
  assert.equal((await work(ravi)).online,false);
  await ping(ravi);
  const id=await ready();
  const silent=ms=>sql(c.db,`UPDATE actors SET seen_ms=${NOW}-? WHERE id=?`,ms,ravi.id).all();
  silent(61000);
  await dispatch();
  assert.deepEqual(await work(ravi),{online:false,offers:[]});
  await ping(ravi);
  await dispatch();
  const {online,offers}=await work(ravi);
  assert.deepEqual([online,offers[0].order_id],[true,id]);
});

test('an offline rider does not hide a shortage from the wider search',async t=>{
  const {c,ravi,meena,ping,available,offers,ready}=await crew(t);
  await ping(ravi);
  // Enough places for every order, if they counted.
  sql(c.db,'UPDATE actors SET capacity=10 WHERE id=?',ravi.id).all();
  await available(ravi,false);
  // Meena is outside the normal radius and inside the wider one.
  await ping(meena,away(.055));
  for(let i=0;i<3;i++) await ready();
  await drain({DB:c.db,RADIUS_M:'5000',SURGE_RADIUS_M:'8000'});
  assert.deepEqual((await offers(meena)).map(o=>o.radius_m),[8000,8000]);
});

test('only the rider has this switch, and evaluation riders keep the published rules',async t=>{
  const {c,admin,shop,asha,ravi,meena}=await crew(t);
  const path=`riders/${ravi.id}/availability`;
  for(const who of [admin,shop,asha,meena])
    assert.deepEqual(code(await who.json('POST',path,{available:false})),[403,'FORBIDDEN']);
  assert.equal((await browser(c).json('POST',path,{available:false})).status,401);
  for(const body of [{},{available:'false'},{available:0}])
    assert.deepEqual(code(await ravi.json('POST',path,body)),[400,'INVALID_INPUT']);

  const {riders:[rider],restaurants:[store],customers:[buyer]}=await c.actors(1,1,1,2,AREA);
  await assert.rejects(c.request(`riders/${rider.id}/availability`,rider,{available:false}),{status:403});
  await c.request('auth/logout',rider,{});
  await c.ready(buyer,store);
  await drain({DB:c.db});
  const answer=await c.request(`riders/${rider.id}/offers`,rider);
  assert.deepEqual(Object.keys(answer),['offers']);
  assert.deepEqual(Object.keys(answer.offers[0]).sort(),['expires_ms','offer_id','order_id','radius_m']);
});

test('an offer names the restaurant and the rough delivery area, never the address',async t=>{
  const {shop,ravi,ping,offers,ready,dispatch}=await crew(t);
  await ping(ravi,away(.009));
  const id=await ready();
  await dispatch();
  const [offer]=await offers(ravi);
  assert.equal(offer.order_id,id);
  assert.deepEqual(offer.restaurant,{id:shop.id,name:'shop',location:AREA});
  assert.ok(Math.abs(offer.pickup_distance_m-1001)<=1);
  // About one kilometre of precision. The distance is measured to this point too, so it tells nothing more.
  assert.deepEqual(offer.delivery_area,{lat:28.48,lng:77.08});
  assert.ok(Math.abs(offer.delivery_distance_m-2009)<=1,String(offer.delivery_distance_m));
  assert.doesNotMatch(JSON.stringify(offer),/28\.477|77\.081|Asha|asha@/);
});

test('the exact destination opens with the assignment and closes with its loss',async t=>{
  const {c,shop,ravi,meena,ping,available,offers,accept,set,ready,dispatch}=await crew(t);
  await ping(ravi);
  const id=await ready();
  await dispatch();
  const see=async b=>{
    const one=await b.json('GET','orders/'+id),list=(await b.json('GET','orders')).body.orders;
    return [one.status,list.find(o=>o.id===id)?.delivery_location];
  };
  // An offer alone is not an assignment.
  for(const b of [ravi,meena]) assert.deepEqual(await see(b),[403,undefined]);
  const [offer]=await offers(ravi);
  const taken=await accept(ravi,offer);
  assert.deepEqual(taken.body.delivery_location,HOME);
  assert.deepEqual(await see(ravi),[200,HOME]);
  assert.deepEqual(await see(meena),[403,undefined]);
  const {restaurant}=(await ravi.json('GET','orders/'+id)).body;
  assert.deepEqual(restaurant,{id:shop.id,name:'shop',location:AREA});

  await available(ravi,false);
  await drain({DB:c.db});
  assert.deepEqual(await see(ravi),[403,undefined]);
  assert.equal((await set(ravi,id,'PICKED_UP')).status,403);
});
