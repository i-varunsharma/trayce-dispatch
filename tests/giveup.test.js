import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setup} from './helpers.js';
import {until} from '../scripts/client.js';
import {audit} from '../scripts/audit.js';
import {drain} from '../worker/dispatch.js';
import {NOW,sql} from '../worker/common.js';
import {ask} from '../worker/support.js';

const LIMIT=300000;
// Workers are stepped by hand, so no background poll can hide a wrong state.
async function fixture(t,riders=1) {
  const c=await setup(t,{QUEUE_WORKERS:'0'});
  const actors=await c.actors(riders,1,1,1);
  const order=id=>sql(c.db,'SELECT * FROM orders WHERE id=?',id).first();
  const offers=id=>sql(c.db,'SELECT * FROM offers WHERE order_id=? ORDER BY created_ms',id).all().results;
  const age=(id,ms)=>sql(c.db,`UPDATE orders SET ready_ms=${NOW}-? WHERE id=?`,ms,id).all();
  return {...c,live:c.offers,riders:actors.riders,shop:actors.restaurants[0],customer:actors.customers[0],order,offers,age};
}
// Freeze only the worker SQL clock, as in recovery.test.js.
const at=(db,now)=>({DB:{...db,prepare:q=>db.prepare(q.replaceAll(NOW,String(now)))}});

test('twenty abandoned orders leave every new rider to the new order',async t=>{
  const c=await fixture(t,0);
  const old=await Promise.all(Array.from({length:20},()=>c.ready(c.customer,c.shop)));
  for(const {id} of old) c.age(id,LIMIT);
  await c.actors(5,0,0);
  const fresh=await c.ready(c.customer,c.shop);
  // A capacity hint first, then ordinary passes until the due work is finished.
  await drain({DB:c.db},12,true);
  while(await drain({DB:c.db})===12);
  assert.equal(c.offers(fresh.id).length,1);
  assert.equal(c.offers(fresh.id)[0].state,'PENDING');
  for(const {id} of old) {
    assert.deepEqual(c.offers(id),[]);
    assert.equal(c.order(id).due_ms,null);
    assert.equal(c.order(id).status,'READY');
  }
  assert.equal((await (await fetch(c.base+'/health')).json()).queued,1);
});

test('the search ends at exactly the limit and not one millisecond earlier',async t=>{
  const c=await fixture(t,0);
  const {id}=await c.ready(c.customer,c.shop);
  const {ready_ms}=c.order(id);
  await drain(at(c.db,ready_ms+LIMIT-1));
  assert.equal(c.order(id).due_ms,ready_ms+LIMIT-1+1500);
  await drain(at(c.db,ready_ms+LIMIT+1499));
  assert.equal(c.order(id).due_ms,null);
  assert.equal(c.order(id).status,'READY');
});

test('an order revoked after a long wait gets a fresh search',async t=>{
  const c=await fixture(t,1);
  const {id}=await c.ready(c.customer,c.shop);
  await drain({DB:c.db});
  const [first]=await c.live(c.riders[0]);
  await c.accept(c.riders[0],first);
  c.age(id,LIMIT*12);
  sql(c.db,`UPDATE actors SET seen_ms=${NOW}-60000 WHERE id=?`,c.riders[0].id).all();
  await drain({DB:c.db});
  assert.equal(c.order(id).rider_id,null);
  assert.ok(c.order(id).due_ms>0,'still searching after the revocation');
  const {riders:[next]}=await c.actors(1,0,0);
  await drain({DB:c.db},12,true);
  assert.equal((await c.live(next))[0].order_id,id);
  // The new search has the same limit, counted from the revocation.
  const {occurred_ms}=sql(c.db,`SELECT occurred_ms FROM order_events
    WHERE order_id=? AND event_type='RIDER_ASSIGNMENT_REVOKED'`,id).first();
  await drain(at(c.db,occurred_ms+LIMIT));
  assert.equal(c.order(id).due_ms,null);
  assert.deepEqual(c.offers(id).map(p=>p.state),['CANCELLED','EXPIRED']);
});

test('a live offer survives the limit and only an overdue one is expired',async t=>{
  const c=await fixture(t,1);
  const {id}=await c.ready(c.customer,c.shop);
  await drain({DB:c.db});
  const [offer]=await c.live(c.riders[0]);
  c.age(id,LIMIT);
  await drain({DB:c.db},12,true);
  // Even a job that looks due must be checked again inside the write.
  sql(c.db,`UPDATE orders SET due_ms=${NOW}-1 WHERE id=?`,id).all();
  await drain({DB:c.db});
  assert.equal(c.order(id).due_ms,offer.expires_ms);
  assert.deepEqual(await c.live(c.riders[0]),[offer]);

  let released=0;
  await drain({...at(c.db,offer.expires_ms),onExpired:()=>released++});
  assert.equal(released,1);
  assert.equal(c.offers(id)[0].state,'EXPIRED');
  assert.equal(c.order(id).due_ms,null);
  await assert.rejects(c.accept(c.riders[0],offer),{status:409});
  assert.equal(audit(c.db).invalid,0);
});

test('an offer that is still live at the limit can be accepted',async t=>{
  const c=await fixture(t,1);
  const {id}=await c.ready(c.customer,c.shop);
  await drain({DB:c.db});
  const [offer]=await c.live(c.riders[0]);
  c.age(id,LIMIT);
  await drain({DB:c.db},12,true);
  assert.equal((await c.accept(c.riders[0],offer)).rider_id,c.riders[0].id);
});

test('DISPATCH_GIVE_UP_SECONDS reaches the queue thread',async t=>{
  const c=await setup(t,{QUEUE_WORKERS:'1',DISPATCH_GIVE_UP_SECONDS:'1'});
  const {restaurants:[s],customers:[a]}=await c.actors(0);
  const o=await c.ready(a,s);
  await until(()=>sql(c.db,'SELECT due_ms FROM orders WHERE id=?',o.id).first().due_ms===null);
  assert.equal((await c.get(o,a)).status,'READY');
});

test('an invalid DISPATCH_GIVE_UP_SECONDS stops startup',()=>{
  for(const value of ['0','-1','1.5','soon','']) {
    const run=spawnSync(process.execPath,['local/server.js'],{encoding:'utf8',timeout:5000,
      env:{JWT_SECRET:randomUUID(),WEBHOOK_SECRET:randomUUID(),HOST:'127.0.0.1',PORT:'0',QUEUE_WORKERS:'0',
        DB_FILE:join(tmpdir(),'trayce-unused-'+randomUUID(),'db.sqlite'),DISPATCH_GIVE_UP_SECONDS:value}});
    assert.equal(run.status,1,JSON.stringify(value));
    assert.match(run.stderr,/Invalid DISPATCH_GIVE_UP_SECONDS/);
  }
});

test('support stops promising a search once the queue has given up',async t=>{
  const c=await fixture(t,0);
  const {id}=await c.ready(c.customer,c.shop);
  const who={role:'customer',sub:c.customer.id};
  const say=question=>ask(c.db,who,{order_id:id,question});
  const cases=[
    ['Where is my order?',/looking for a delivery rider/,/no rider was found.*manual help/i],
    ['Why is my order late?',/current rider search/,/no rider was found.*manual help/i],
    ['mera order late kyu hai',/talaash/,/koi rider nahi mila.*manual help/i],
    ['मेरा ऑर्डर कहाँ है?',/तलाश/,/कोई राइडर नहीं मिला.*मदद/]
  ];
  for(const [question,searching] of cases) assert.match((await say(question)).answer,searching);
  c.age(id,LIMIT);
  await drain({DB:c.db});
  for(const [question,searching,stopped] of cases) {
    const {answer,stage}=await say(question);
    assert.match(answer,stopped);
    assert.doesNotMatch(answer,searching);
    assert.doesNotMatch(answer,/looking for|baaki hai|होना बाकी|usual time limit|normal time limit|सामान्य समय/);
    assert.equal(stage,'AWAITING_RIDER');
  }
});
