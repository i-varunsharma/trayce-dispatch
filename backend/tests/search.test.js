// An order that is ready but finds no rider. The people on it must see that, and be able to act.
import test from 'node:test';
import assert from 'node:assert/strict';
import {NOW,sql} from '../api/common.js';
import {drain} from '../api/dispatch.js';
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
