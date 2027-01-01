// A rider with a login: going offline by choice, and what they may know before and after accepting.
import test from 'node:test';
import assert from 'node:assert/strict';
import {AREA,browser,person,team} from './helpers.js';
import {until} from '../scripts/client.js';
import {drain} from '../api/dispatch.js';
import {setAvailable} from '../api/actors.js';
import {changeStatus} from '../api/orders.js';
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

// ---- Going offline while holding work. No worker runs here, so nothing below may depend on one. ----

const count=(c,id,type)=>sql(c.db,'SELECT count(*) AS n FROM order_events WHERE order_id=? AND event_type=?',id,type).first().n;
/** Nobody shared an order or went over capacity, and the history tells the same story as the orders. */
function clean(c) {
  const {duplicates,capacity_violations,invalid,mismatches}=audit(c.db);
  assert.deepEqual([duplicates,capacity_violations,invalid,mismatches],[0,0,0,0]);
}
/** The same database, but something else commits just before the first write of this one. */
function interrupted(db,action) {
  let ran=false;
  const first=async()=>{ if(!ran) { ran=true; await action(); } };
  return {...db,batch:async statements=>{ await first(); return db.batch(statements); }};
}

test('going offline hands back everything except picked up food, in one step and only once',async t=>{
  const {c,ravi,ping,available,offers,accept,set,row,ready,dispatch,take}=await crew(t);
  sql(c.db,'UPDATE actors SET capacity=4 WHERE id=?',ravi.id).all();
  await ping(ravi);
  const carried=await ready();
  await take(ravi,carried);
  await set(ravi,carried,'PICKED_UP');
  const assigned=[];
  for(let i=0;i<2;i++) { assigned.push(await ready()); await take(ravi,assigned[i]); }
  const asked=await ready();
  await dispatch();
  const [offer]=await offers(ravi);
  assert.equal(offer.order_id,asked);

  assert.equal((await available(ravi,false)).status,200);
  for(const id of [...assigned,asked]) {
    assert.deepEqual([row(id).status,row(id).rider_id,row(id).due_ms>0],['READY',null,true]);
    // Too late to pick it up, although nobody else has it yet.
    assert.deepEqual(code(await set(ravi,id,'PICKED_UP')),[403,'FORBIDDEN']);
  }
  assert.deepEqual(code(await accept(ravi,offer)),[409,'OFFER_CONFLICT']);
  assert.deepEqual({...row(carried)},{status:'PICKED_UP',rider_id:ravi.id,due_ms:null});
  // Saying it again, and the worker's own check, find nothing more to hand back.
  const due=assigned.map(id=>row(id).due_ms);
  await available(ravi,false);
  await drain({DB:c.db});
  await drain({DB:c.db});
  for(const id of assigned) assert.equal(count(c,id,'RIDER_ASSIGNMENT_REVOKED'),1);
  assert.equal(count(c,asked,'OFFER_CANCELLED'),1);
  assert.equal(count(c,carried,'RIDER_ASSIGNMENT_REVOKED'),0);
  assert.ok(assigned.every((id,i)=>row(id).due_ms>=due[i]));
  assert.equal((await set(ravi,carried,'DELIVERED')).status,200);
  clean(c);
});

test('offline and straight back online does not bring old offers or orders back',async t=>{
  const {c,ravi,ping,available,offers,accept,set,row,ready,dispatch,take}=await crew(t);
  await ping(ravi);
  const taken=await ready();
  await take(ravi,taken);
  const asked=await ready();
  await dispatch();
  const [offer]=await offers(ravi);
  await available(ravi,false);
  // On its way before the switch, and too late to undo it.
  assert.equal((await ping(ravi)).body.online,false);
  await available(ravi,true);
  await ping(ravi);
  assert.deepEqual(await offers(ravi),[]);
  assert.deepEqual(code(await accept(ravi,offer)),[409,'OFFER_CONFLICT']);
  assert.deepEqual(code(await set(ravi,taken,'PICKED_UP')),[403,'FORBIDDEN']);
  assert.deepEqual([taken,asked].map(id=>row(id).rider_id),[null,null]);
  // The rider is free again, so both may come back, but only as new offers.
  await dispatch();
  const fresh=await offers(ravi);
  assert.deepEqual(fresh.map(o=>o.order_id).sort(),[taken,asked].sort());
  assert.ok(fresh.every(o=>o.offer_id!==offer.offer_id));
  for(const each of fresh) assert.equal((await accept(ravi,each)).status,200);
  assert.equal((await set(ravi,taken,'PICKED_UP')).status,200);
  clean(c);
});

test('a pickup that loses against going offline fails, also when the same rider has the order again',async t=>{
  for(const returns of [false,true]) {
    const {c,ravi,ping,available,offers,accept,set,row,ready,dispatch,take}=await crew(t);
    await ping(ravi);
    const id=await ready();
    await take(ravi,id);
    // The pickup has passed its checks and waits for the write lock.
    const db=interrupted(c.db,async()=>{
      await available(ravi,false);
      if(!returns) return;
      await available(ravi,true);
      await dispatch();
      await accept(ravi,(await offers(ravi))[0]);
    });
    await assert.rejects(changeStatus(db,{role:'rider',sub:ravi.id,account:true},id,{status:'PICKED_UP'}),
      {status:409,code:'STATE_CONFLICT'});
    assert.deepEqual([row(id).status,row(id).rider_id],['READY',returns?ravi.id:null]);
    if(returns) assert.equal((await set(ravi,id,'PICKED_UP')).status,200);
    clean(c);
  }
});

test('a pickup that wins against going offline keeps the food with the rider',async t=>{
  const {c,ravi,ping,set,row,ready,take}=await crew(t);
  await ping(ravi);
  const id=await ready();
  await take(ravi,id);
  const db=interrupted(c.db,async()=>{ assert.equal((await set(ravi,id,'PICKED_UP')).status,200); });
  await setAvailable(db,{role:'rider',sub:ravi.id,account:true},{available:false});
  assert.deepEqual({...row(id)},{status:'PICKED_UP',rider_id:ravi.id,due_ms:null});
  await drain({DB:c.db});
  assert.equal(row(id).status,'PICKED_UP');
  assert.equal(count(c,id,'RIDER_ASSIGNMENT_REVOKED'),0);
  assert.equal((await set(ravi,id,'DELIVERED')).status,200);
  clean(c);
});

test('logging out in one browser takes the order from the other one, and only from riders with a login',async t=>{
  const {c,ravi,ping,offers,accept,set,row,ready,dispatch,take}=await crew(t);
  const phone=browser(c);
  await phone.logIn('ravi@x.test');
  phone.id=ravi.id;
  await ping(ravi);
  const taken=await ready();
  await take(ravi,taken);
  const asked=await ready();
  await dispatch();
  const [offer]=await offers(phone);
  const {cookie}=ravi;
  assert.equal((await ravi.logOut()).status,200);
  assert.equal((await ravi.json('GET','auth/me',undefined,{cookie})).status,401);
  assert.deepEqual(code(await set(phone,taken,'PICKED_UP')),[403,'FORBIDDEN']);
  assert.deepEqual(code(await accept(phone,offer)),[409,'OFFER_CONFLICT']);
  for(const id of [taken,asked]) assert.deepEqual([row(id).rider_id,row(id).due_ms>0],[null,true]);

  // For evaluation riders this route ends nothing, as published.
  const {riders:[rider],restaurants:[store],customers:[buyer]}=await c.actors(1,1,1,2,AREA);
  const theirs=await c.ready(buyer,store);
  await dispatch();
  await c.accept(rider,(await c.offers(rider))[0]);
  await c.request('auth/logout',rider,{});
  assert.equal(row(theirs.id).rider_id,rider.id);
  assert.equal((await c.set(theirs.id,rider,'PICKED_UP')).status,'PICKED_UP');
  clean(c);
});

test('if an order cannot be handed back, the rider does not go offline either',async t=>{
  const {c,ravi,ping,work,row,ready,take}=await crew(t);
  await ping(ravi);
  const id=await ready();
  await take(ravi,id);
  c.db.prepare(`CREATE TEMP TRIGGER fail_requeue BEFORE UPDATE ON orders
    WHEN NEW.rider_id IS NULL BEGIN SELECT RAISE(ABORT,'requeue failed'); END`).all();
  await assert.rejects(async()=>setAvailable(c.db,{role:'rider',sub:ravi.id,account:true},{available:false}),/requeue failed/);
  assert.deepEqual([row(id).rider_id,(await work(ravi)).online],[ravi.id,true]);
});

test('the customer sees the rider leave at once, and a running worker finds the next one',async t=>{
  for(const workers of ['0','1']) {
    const {c,asha,ravi,meena,ping,available,offers,accept,ready,take}=await crew(t,{QUEUE_WORKERS:workers});
    await ping(ravi);
    const id=await ready();
    if(workers==='0') await take(ravi,id);
    else await accept(ravi,(await until(async()=>{ const list=await offers(ravi); return list.length && list; }))[0]);
    const r=await asha.send('GET',`orders/${id}/track`,undefined,{},AbortSignal.timeout(10000));
    const riders=[];
    let started;
    for await(const chunk of r.body) {
      for(const [,data] of Buffer.from(chunk).toString().matchAll(/^data: (.+)$/gm)) riders.push(JSON.parse(data).rider_id);
      if(!started) { started=performance.now(); await ping(meena,away(.01)); await available(ravi,false); }
      if(riders.at(-1)===null) break;
    }
    // The stream also checks by itself every five seconds. This must not be that.
    assert.ok(performance.now()-started<3000);
    assert.deepEqual(riders,[ravi.id,null]);
    if(workers==='1') assert.equal((await until(async()=>{ const list=await offers(meena); return list.length && list; },3000))[0].order_id,id);
    clean(c);
  }
});

test('riders who switch on and off while they accept and pick up never share or lose an order',async t=>{
  const {c,ravi,meena,ping,available,offers,accept,set,row,ready}=await crew(t,{QUEUE_WORKERS:'3'});
  await Promise.all([ping(ravi),ping(meena,away(.001))]);
  const ids=[];
  for(let i=0;i<6;i++) ids.push(await ready());
  const work=async b=>{
    for(let i=0;i<12;i++) {
      const open=await offers(b);
      await Promise.all([...open.map(o=>accept(b,o)),...ids.map(id=>set(b,id,i%3?'PICKED_UP':'DELIVERED')),
        ...(i%2?[available(b,false),available(b,true)]:[])]);
    }
  };
  await Promise.all([work(ravi),work(meena)]);
  await Promise.all([available(ravi,false),available(meena,false)]);
  for(const id of ids) {
    const {status,rider_id,due_ms}=row(id);
    // Either somebody carries or delivered it, or it waits in the queue.
    assert.ok(status==='READY'?rider_id===null && due_ms>0:rider_id!==null && due_ms===null,status);
  }
  clean(c);
});

// ---- The exact destination belongs to the delivery, not to the rider. ----

test('a rider has the exact destination from accepting until delivery, in every answer',async t=>{
  const {c,admin,shop,asha,ravi,meena,ping,available,offers,accept,set,ready,dispatch}=await crew(t);
  const EXACT=/28\.4773|77\.0812/;
  /** Every answer about this order that the rider can get, and what the others still see. */
  async function look(b,id,expected) {
    // An open stream and support share what the customer sees, so neither is for riders.
    assert.equal((await b.send('GET',`orders/${id}/track`)).status,403);
    assert.equal((await b.json('POST','support/ask',{order_id:id,question:'where is my order'})).status,403);
    const one=await b.json('GET','orders/'+id),{orders}=(await b.json('GET','orders')).body;
    const listed=orders.find(o=>o.id===id);
    if(expected==='nothing') return assert.deepEqual([one.status,listed],[403,undefined]);
    for(const order of [one.body,listed]) hidden(order,expected==='hidden');
    for(const who of [asha,shop,admin]) {
      assert.deepEqual((await who.json('GET','orders/'+id)).body.delivery_location,HOME);
      assert.deepEqual((await who.json('GET','orders')).body.orders.find(o=>o.id===id).delivery_location,HOME);
    }
  }
  function hidden(order,yes) {
    // The field stays, so that a client can tell "not for you" from a broken answer.
    assert.deepEqual(order.delivery_location,yes?null:HOME,order.status);
    if(yes) assert.doesNotMatch(JSON.stringify(order),EXACT);
  }
  const take=async(b,id)=>{
    await dispatch();
    const open=(await offers(b)).find(o=>o.order_id===id);
    assert.doesNotMatch(JSON.stringify(open),EXACT);
    const {status,body}=await accept(b,open);
    assert.equal(status,200);
    hidden(body,false);
  };
  const step=async(who,id,status)=>{ const r=await set(who,id,status); assert.equal(r.status,200); return r.body; };

  await ping(ravi);
  const delivered=await ready();
  await look(ravi,delivered,'nothing');
  await take(ravi,delivered);
  await look(ravi,delivered,'exact');
  hidden(await step(ravi,delivered,'PICKED_UP'),false);
  await look(ravi,delivered,'exact');
  hidden(await step(ravi,delivered,'DELIVERED'),true);
  await look(ravi,delivered,'hidden');
  // A second click is refused and tells nothing either.
  assert.doesNotMatch(JSON.stringify((await set(ravi,delivered,'DELIVERED')).body),EXACT);

  // The restaurant cancels while the rider is on the way to it. The order stays in the rider's list.
  const cancelled=await ready();
  await take(ravi,cancelled);
  assert.deepEqual((await step(shop,cancelled,'CANCELLED')).delivery_location,HOME);
  await look(ravi,cancelled,'hidden');

  // An admin who delivers it in the rider's name keeps the full answer. The rider does not.
  const helped=await ready();
  await take(ravi,helped);
  await step(ravi,helped,'PICKED_UP');
  hidden(await step(admin,helped,'DELIVERED'),false);
  await look(ravi,helped,'hidden');

  // Passed on to the next rider.
  const passed=await ready();
  await take(ravi,passed);
  await available(ravi,false);
  await look(ravi,passed,'nothing');
  await ping(meena,away(.001));
  await take(meena,passed);
  await look(ravi,passed,'nothing');
  await look(meena,passed,'exact');
  clean(c);
});

test('evaluation riders keep the published order fields after delivery and cancellation',async t=>{
  const {c,ping,ravi}=await crew(t);
  await ping(ravi);
  const {riders:[rider],restaurants:[store],customers:[buyer]}=await c.actors(1,1,1,2,AREA);
  for(const last of ['DELIVERED','CANCELLED']) {
    const {id,delivery_location}=await c.ready(buyer,store);
    await drain({DB:c.db});
    await c.accept(rider,(await c.offers(rider))[0]);
    if(last==='DELIVERED') {
      await c.set(id,rider,'PICKED_UP');
      assert.deepEqual((await c.set(id,rider,'DELIVERED')).delivery_location,delivery_location);
    } else await c.set(id,store,'CANCELLED');
    assert.deepEqual((await c.request('orders/'+id,rider)).delivery_location,delivery_location);
  }
});
