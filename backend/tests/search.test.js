// An order that is ready but finds no rider. The people on it must see that, and be able to act.
import test from 'node:test';
import assert from 'node:assert/strict';
import {NOW,sql} from '../api/common.js';
import {drain} from '../api/dispatch.js';
import {classifyDelay} from '../api/delays.js';
import {AREA,browser,person,team} from './helpers.js';

const code=r=>[r.status,r.body.error?.code];
/** A restaurant, a rider who is offline until asked, a customer, and orders moved to READY. */
async function waiting(t,options={QUEUE_WORKERS:'0'}) {
  const all=await team(t,[['shop','restaurant'],['other','restaurant'],['ravi','rider']],options);
  const {c,shop,ravi}=all,asha=browser(c);
  await asha.signUp(person('asha@x.test'));
  async function order(...statuses) {
    const {id}=(await asha.order(shop.id)).body;
    await asha.json('POST',`orders/${id}/pay`,{});
    for(const status of statuses) assert.equal((await shop.json('POST',`orders/${id}/status`,{status})).status,200);
    return id;
  }
  const see=async(who,id)=>{
    const {body}=await who.json('GET','orders/'+id);
    return [body.search_ended,body.search_retries_left];
  };
  /** The food has been ready for ten minutes, twice the search limit. */
  const late=id=>sql(c.db,`UPDATE orders SET ready_ms=${NOW}-600000,search_started_ms=search_started_ms-600000 WHERE id=?`,id).all();
  const dispatch=()=>{
    sql(c.db,`UPDATE orders SET due_ms=${NOW} WHERE due_ms IS NOT NULL`).all();
    return drain({DB:c.db});
  };
  const ended=async id=>{ late(id); await dispatch(); };
  const again=(who,id)=>who.json('POST',`orders/${id}/search`,{});
  const online=()=>ravi.json('POST',`riders/${ravi.id}/location`,AREA);
  return {...all,asha,order,see,ended,dispatch,again,online};
}

test('everyone on the order sees that the search ended, and it comes first in the lists',async t=>{
  const {admin,shop,asha,order,see,ended,dispatch}=await waiting(t);
  const id=await order('ACCEPTED','READY');
  await dispatch();
  for(const who of [asha,shop,admin]) assert.deepEqual(await see(who,id),[false,3]);
  await ended(id);
  for(const who of [asha,shop,admin]) assert.deepEqual(await see(who,id),[true,3]);
  // Newer orders must not push the stuck one down, or off a list of thirty.
  await order('ACCEPTED');
  await order();
  for(const who of [asha,shop,admin]) {
    const {orders}=(await who.json('GET','orders')).body;
    assert.deepEqual(orders.map(o=>o.search_ended),[true,false,false]);
    assert.equal(orders[0].id,id);
  }
});

test('a live stream reports the end of the search by itself',async t=>{
  const {asha,order}=await waiting(t,{DISPATCH_GIVE_UP_SECONDS:'1'});
  const id=await order('ACCEPTED','READY');
  const r=await asha.send('GET',`orders/${id}/track`,undefined,{},AbortSignal.timeout(15000));
  let text='';
  for await(const chunk of r.body) {
    text+=Buffer.from(chunk);
    if(text.includes('"search_ended":true')) break;
  }
  assert.match(text,/"search_ended":true/);
});

test('the restaurant or an admin starts a new full search, three times at most',async t=>{
  const {c,admin,shop,ravi,asha,order,see,ended,dispatch,again,online}=await waiting(t);
  const id=await order('ACCEPTED','READY');
  assert.deepEqual(code(await again(shop,id)),[409,'SEARCH_ACTIVE']);
  await ended(id);
  const clock=()=>({...c.db.prepare('SELECT ready_ms,search_started_ms FROM orders WHERE id=?',[id]).first()});
  const before=clock(),pressed=Date.now();
  // Two people press the button at the same time.
  const both=await Promise.all([again(shop,id),again(admin,id)]);
  assert.deepEqual(both.map(r=>r.status).sort(),[200,409]);
  // The search starts over. The food does not get fresher.
  assert.equal(clock().ready_ms,before.ready_ms);
  assert.ok(clock().search_started_ms>=pressed);
  assert.deepEqual(await see(asha,id),[false,2]);
  // No rider is near yet. The new search goes on instead of ending at once.
  await dispatch();
  assert.deepEqual(await see(asha,id),[false,2]);
  await ended(id);
  assert.equal((await again(admin,id)).body.search_retries_left,1);
  await ended(id);
  assert.equal((await again(shop,id)).status,200);
  await ended(id);
  assert.deepEqual(await see(shop,id),[true,0]);
  for(const who of [shop,admin]) assert.deepEqual(code(await again(who,id)),[409,'RETRY_LIMIT']);

  // A second order: the retry finds the rider who came online late.
  const next=await order('ACCEPTED','READY');
  await ended(next);
  await online();
  await dispatch();
  assert.deepEqual((await ravi.json('GET',`riders/${ravi.id}/offers`)).body.offers,[]);
  await again(shop,next);
  await dispatch();
  const [offer]=(await ravi.json('GET',`riders/${ravi.id}/offers`)).body.offers;
  assert.equal(offer.order_id,next);
  assert.equal((await ravi.json('POST',`riders/${ravi.id}/offers/${offer.offer_id}/accept`,{})).status,200);
  assert.deepEqual(await see(shop,next),[false,2]);
  assert.deepEqual(code(await again(shop,next)),[409,'NOT_WAITING']);
  assert.equal(c.db.prepare('SELECT max(search_retries) n FROM orders').first().n,3);
});

test('nobody else can restart a search, and evaluation orders have no such endpoint',async t=>{
  const {c,shop,other,ravi,asha,order,see,ended,again}=await waiting(t);
  const id=await order('ACCEPTED','READY');
  await ended(id);
  for(const who of [asha,ravi,other]) assert.deepEqual(code(await again(who,id)),[403,'FORBIDDEN']);
  assert.equal((await again(browser(c),id)).status,401);
  assert.deepEqual(await see(shop,id),[true,3]);
  assert.deepEqual(code(await again(shop,'missing')),[404,'NOT_FOUND']);
  assert.deepEqual(code(await again(shop,await order('ACCEPTED'))),[409,'NOT_WAITING']);
  const {restaurants:[store],customers:[buyer]}=await c.actors(0);
  const theirs=await c.ready(buyer,store);
  await assert.rejects(c.request(`orders/${theirs.id}/search`,store,{}),{status:403});
  assert.ok(!('search_ended' in await c.request('orders/'+theirs.id,store)));
});

test('each role cancels only as far as the published rules allow, also after the search ended',async t=>{
  const {c,admin,shop,other,ravi,asha,order,ended,again}=await waiting(t);
  const cancel=(who,id)=>who.json('POST',`orders/${id}/status`,{status:'CANCELLED'});
  for(const [who,statuses] of [[asha,[]],[asha,['ACCEPTED']],[shop,[]],[admin,['ACCEPTED']]])
    assert.equal((await cancel(who,await order(...statuses))).body.status,'CANCELLED');
  for(const who of [shop,admin]) {
    const id=await order('ACCEPTED','READY');
    await ended(id);
    // The food is cooked, so this is no longer the customer's to cancel.
    assert.deepEqual(code(await cancel(asha,id)),[409,'INVALID_TRANSITION']);
    for(const stranger of [other,ravi]) assert.deepEqual(code(await cancel(stranger,id)),[403,'FORBIDDEN']);
    const {body}=await cancel(who,id);
    assert.equal(body.status,'CANCELLED');
    assert.equal((await asha.json('GET','orders/'+id)).body.search_ended,false);
    assert.deepEqual(code(await again(who,id)),[409,'NOT_WAITING']);
  }
  assert.equal(c.db.prepare('SELECT count(*) n FROM orders WHERE due_ms IS NOT NULL').first().n,0);
});

// ---- How long the current search has run, which is not how long the food has been ready. ----

/** Support, the admin's delay list and the admin's order list must always say the same. */
async function timing(t) {
  const all=await waiting(t),{c,admin,asha}=all;
  const set=(id,changes)=>{ for(const [column,seconds] of Object.entries(changes))
    sql(c.db,`UPDATE orders SET ${column}=${NOW}-? WHERE id=?`,seconds*1000,id).all(); };
  const event=(id,type,seconds)=>sql(c.db,`UPDATE order_events SET occurred_ms=${NOW}-? WHERE order_id=? AND event_type=?`,
    seconds*1000,id,type).all();
  /** The food became ready this long ago. */
  const ready=(id,seconds)=>{ set(id,{ready_ms:seconds}); event(id,'FOOD_READY',seconds); };
  const near=(value,seconds)=>assert.ok(value>=seconds && value<seconds+5,`${value} is not about ${seconds}`);
  async function check(id,{food,search,category}) {
    const support=(await asha.json('POST','support/ask',{order_id:id,question:'Why is my order late?'})).body;
    const listed=(await admin.json('GET','admin/delays')).body.orders.find(o=>o.id===id);
    const shown=(await admin.json('GET','orders')).body.orders.find(o=>o.id===id).delay;
    for(const found of [support,listed,shown]) {
      near(found.food_ready_seconds,food);
      near(found.assignment_wait_seconds,search);
      near(found.stage_age_seconds,search);
      assert.deepEqual([found.delay_category,found.is_delayed,found.threshold_seconds],[category,category!=='ON_TRACK',180]);
    }
    return support.answer;
  }
  return {...all,set,event,ready,check};
}

test('a repeated search starts its own clock, while the food keeps its age',async t=>{
  const {shop,admin,order,see,dispatch,again,set,ready,check}=await timing(t);
  const id=await order('ACCEPTED','READY');
  ready(id,305);
  await dispatch();
  assert.deepEqual(await see(shop,id),[true,3]);
  await check(id,{food:305,search:305,category:'DISPATCH_DELAY'});
  for(const [i,who] of [shop,admin,shop].entries()) {
    assert.equal((await again(who,id)).status,200);
    assert.deepEqual(await see(shop,id),[false,2-i]);
    const answer=await check(id,{food:305,search:0,category:'ON_TRACK'});
    assert.match(answer,/current rider search has taken [0-4] sec\..*ready for 5 min/);
    assert.doesNotMatch(answer,/needs attention/);
    // The new search can be late too, by the same limits.
    set(id,{search_started_ms:185});
    await check(id,{food:305,search:185,category:'DISPATCH_DELAY'});
    set(id,{search_started_ms:301});
    await dispatch();
    assert.deepEqual(await see(shop,id),[true,2-i]);
  }
  assert.deepEqual(code(await again(shop,id)),[409,'RETRY_LIMIT']);
  await check(id,{food:305,search:301,category:'DISPATCH_DELAY'});
});

test('the latest start counts: readiness, a lost rider or a repeated search, never an expired offer',async t=>{
  const {c,ravi,shop,order,dispatch,again,online,set,event,ready,check}=await timing(t);
  const offers=async()=>(await ravi.json('GET',`riders/${ravi.id}/offers`)).body.offers;
  const available=on=>ravi.json('POST',`riders/${ravi.id}/availability`,{available:on});
  const id=await order('ACCEPTED','READY');
  ready(id,400);
  await dispatch();
  await again(shop,id);
  set(id,{search_started_ms:100});
  // An offer that nobody answers belongs to the same search.
  await online();
  await dispatch();
  const [offer]=await offers();
  sql(c.db,`UPDATE offers SET expires_ms=${NOW} WHERE id=?`,offer.offer_id).all();
  await dispatch();
  assert.equal(c.db.prepare("SELECT count(*) n FROM order_events WHERE event_type='OFFER_EXPIRED'").first().n,1);
  await check(id,{food:400,search:100,category:'ON_TRACK'});
  // Neither does one that is withdrawn.
  await available(false);
  await check(id,{food:400,search:100,category:'ON_TRACK'});
  // A rider who accepted and left does start a new search.
  await available(true);
  await dispatch();
  assert.equal((await ravi.json('POST',`riders/${ravi.id}/offers/${(await offers())[0].offer_id}/accept`,{})).status,200);
  await available(false);
  await check(id,{food:400,search:0,category:'ON_TRACK'});
  event(id,'RIDER_ASSIGNMENT_REVOKED',310);
  set(id,{search_started_ms:390});
  await dispatch();
  await check(id,{food:400,search:310,category:'DISPATCH_DELAY'});
  await again(shop,id);
  await check(id,{food:400,search:0,category:'ON_TRACK'});
});

test('dispatch gives up by the same clock that the delay check shows',async t=>{
  const {ravi,order,see,dispatch,set,event,ready,check,online,shop}=await timing(t);
  for(const [name,change] of [
    ['readiness',(id,s)=>ready(id,s)],
    ['a repeated search',(id,s)=>{ ready(id,900); set(id,{search_started_ms:s}); }],
    ['a lost rider',(id,s)=>{ ready(id,900); event(id,'RIDER_ASSIGNMENT_REVOKED',s); }],
    ['a lost rider after a repeated search',(id,s)=>{ ready(id,900); set(id,{search_started_ms:800}); event(id,'RIDER_ASSIGNMENT_REVOKED',s); }],
    ['a repeated search after a lost rider',(id,s)=>{ ready(id,900); event(id,'RIDER_ASSIGNMENT_REVOKED',800); set(id,{search_started_ms:s}); }],
  ]) {
    const id=await order('ACCEPTED','READY');
    if(name.includes('lost rider')) {
      await ravi.json('POST',`riders/${ravi.id}/availability`,{available:true});
      await online();
      await dispatch();
      const {offers}=(await ravi.json('GET',`riders/${ravi.id}/offers`)).body;
      await ravi.json('POST',`riders/${ravi.id}/offers/${offers.find(o=>o.order_id===id).offer_id}/accept`,{});
    }
    await ravi.json('POST',`riders/${ravi.id}/availability`,{available:false});
    for(const [seconds,ended] of [[290,false],[301,true]]) {
      change(id,seconds);
      await dispatch();
      assert.equal((await see(shop,id))[0],ended,`${name}, ${seconds} seconds`);
      await check(id,{food:name==='readiness'?seconds:900,search:seconds,category:'DISPATCH_DELAY'});
    }
    await shop.json('POST',`orders/${id}/status`,{status:'CANCELLED'});
  }
});

test('an order from before the history began has no known search, until someone starts one',()=>{
  const now=10_000_000,old={status:'READY',payment_id:'p',rider_id:null,created_ms:1,ready_ms:now-400_000,now_ms:now};
  const unknown=classifyDelay(old);
  assert.deepEqual([unknown.food_ready_seconds,unknown.assignment_wait_seconds,unknown.delay_category],[400,null,'UNKNOWN']);
  const started=classifyDelay({...old,search_started_ms:now-7_000});
  assert.deepEqual([started.food_ready_seconds,started.assignment_wait_seconds,started.delay_category],[400,7,'ON_TRACK']);
  // Once a rider has the order, nobody is searching.
  assert.equal(classifyDelay({...old,rider_id:'r',seen_ms:now,search_started_ms:now-7_000}).assignment_wait_seconds,null);
});
