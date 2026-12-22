import test from 'node:test';
import assert from 'node:assert/strict';
import {setup} from './helpers.js';
import {until} from '../scripts/client.js';
import {issue} from '../worker/auth.js';
import {NOW,sql} from '../worker/common.js';
import {drain} from '../worker/dispatch.js';
import {changeStatus} from '../worker/orders.js';
import {connect} from '../local/db.js';

// Step the worker manually so no background poll can hide a broken transition.
async function fixture(t,accepted=true) {
  const c=await setup(t,{QUEUE_WORKERS:'0'});
  const {riders:[first,next],restaurants:[shop],customers:[customer]}=await c.actors(2,1,1,1);
  const {id}=await c.ready(customer,shop);
  await drain({DB:c.db});
  const [offer]=await c.offers(first);
  if(accepted) await c.accept(first,offer);
  const order=()=>sql(c.db,'SELECT * FROM orders WHERE id=?',id).first();
  const state=()=>sql(c.db,'SELECT state FROM offers WHERE id=?',offer.offer_id).first().state;
  const offline=()=>sql(c.db,`UPDATE actors SET seen_ms=${NOW}-60000 WHERE id=?`,first.id).all();
  return {...c,first,next,shop,customer,id,offer,order,state,offline};
}

test('offline pending rider loses the offer before its deadline and cannot reuse it',async t=>{
  const c=await fixture(t,false);
  c.offline();
  await assert.rejects(c.accept(c.first,c.offer),{status:409});
  await drain({DB:c.db});
  assert.equal(c.state(),'CANCELLED');
  assert.ok(c.offer.expires_ms>Date.now());
  assert.equal((await c.offers(c.next))[0]?.order_id,c.id);
  await c.ping(c.first);
  await assert.rejects(c.accept(c.first,c.offer),{status:409});
});

test('offline READY winner is revoked, a new winner accepts and only that rider can pick up',async t=>{
  const c=await fixture(t);
  c.offline();
  await drain({DB:c.db});
  const row=c.order();
  assert.equal(row.status,'READY');
  assert.equal(row.rider_id,null);
  assert.equal(row.accepted_offer,null);
  assert.ok(row.due_ms>0);
  assert.equal(c.state(),'CANCELLED');
  const [replacement]=await c.offers(c.next);
  await c.accept(c.next,replacement);
  assert.equal(c.order().accepted_offer,replacement.offer_id);
  assert.equal(c.order().due_ms,null);
  const history=sql(c.db,'SELECT state FROM offers WHERE order_id=? ORDER BY state',c.id).all().results;
  assert.deepEqual(history.map(p=>p.state),['ACCEPTED','CANCELLED']);
  await c.ping(c.first);
  await assert.rejects(c.set(c.id,c.first,'PICKED_UP'),{status:403});
  await c.set(c.id,c.next,'PICKED_UP');
  assert.equal(c.order().rider_id,c.next.id);
});

test('offline after pickup keeps the assignment and flags LOCATION_STALE for operations',async t=>{
  const c=await fixture(t);
  await c.set(c.id,c.first,'PICKED_UP');
  c.offline();
  await drain({DB:c.db});
  assert.equal(c.order().rider_id,c.first.id);
  assert.equal(c.order().due_ms,null);
  assert.equal(c.state(),'ACCEPTED');
  assert.deepEqual(await c.offers(c.next),[]);
  const admin={token:await issue(c.env.JWT_SECRET,'ops','admin')};
  const {orders}=await c.request('admin/delays',admin);
  assert.equal(orders.find(o=>o.id===c.id).delay_reason,'LOCATION_STALE');
});

test('assignment stays at 59,999 ms and is revoked at exactly 60,000 ms of silence',async t=>{
  const c=await fixture(t);
  const seen=sql(c.db,'SELECT seen_ms FROM actors WHERE id=?',c.first.id).first().seen_ms;
  // Freeze only the worker SQL clock. Never rely on a sleep hitting a millisecond boundary.
  const tick=age=>drain({DB:{...c.db,prepare:q=>c.db.prepare(q.replaceAll(NOW,String(seen+age)))}});
  await tick(59999);
  assert.equal(c.order().rider_id,c.first.id);
  await tick(60000);
  assert.equal(c.order().rider_id,null);
  assert.ok(c.order().due_ms>0);
});

// Commit a competing action between candidate discovery and the write lock.
async function race(c,action) {
  c.offline();
  let ran=false;
  await drain({DB:{...c.db,batch:async statements=>{
    if(!ran) {
      ran=true;
      await action();
    }
    return c.db.batch(statements);
  }}});
  assert.ok(ran,'worker attempted recovery');
}

test('reconnection wins before recovery takes the write lock',async t=>{
  const c=await fixture(t);
  await race(c,()=>c.ping(c.first));
  assert.equal(c.order().rider_id,c.first.id);
  assert.equal(c.state(),'ACCEPTED');
  assert.equal(c.order().due_ms,null);
});

test('reconnection and acceptance beat stale pending recovery',async t=>{
  const c=await fixture(t,false);
  await race(c,async()=>{
    await c.ping(c.first);
    await c.accept(c.first,c.offer);
  });
  assert.equal(c.order().accepted_offer,c.offer.offer_id);
  assert.equal(c.state(),'ACCEPTED');
  assert.equal(c.order().due_ms,null);
});

test('cancellation between discovery and recovery cannot resurrect the job',async t=>{
  const c=await fixture(t,false);
  await race(c,()=>c.set(c.id,c.shop,'CANCELLED'));
  assert.equal(c.order().status,'CANCELLED');
  assert.equal(c.order().due_ms,null);
  assert.equal(c.state(),'CANCELLED');
  assert.deepEqual(await c.offers(c.next),[]);
});

test('pickup committed during recovery keeps the food with the original rider',async t=>{
  const c=await fixture(t);
  await race(c,()=>c.set(c.id,c.first,'PICKED_UP'));
  assert.equal(c.order().status,'PICKED_UP');
  assert.equal(c.order().rider_id,c.first.id);
  assert.equal(c.state(),'ACCEPTED');
  assert.equal(c.order().due_ms,null);
});

test('a slower recovery worker cannot undo the replacement assignment',async t=>{
  const c=await fixture(t);
  const other=connect(c.env.DB_FILE);
  try {
    await race(c,async()=>{
      await drain({DB:other});
      const [replacement]=await c.offers(c.next);
      await c.accept(c.next,replacement);
    });
  } finally {
    other.close();
  }
  assert.equal(c.order().rider_id,c.next.id);
  assert.equal(c.order().due_ms,null);
  assert.equal(c.state(),'CANCELLED');
});

test('pickup authorized before revocation still fails if reassignment commits first',async t=>{
  const c=await fixture(t);
  const rider={role:'rider',sub:c.first.id};
  // Pause the original pickup after its ownership read, before its guarded write.
  const db={...c.db,batch:async statements=>{
    c.offline();
    await drain({DB:c.db});
    const [replacement]=await c.offers(c.next);
    await c.accept(c.next,replacement);
    return c.db.batch(statements);
  }};
  await assert.rejects(changeStatus(db,rider,c.id,{status:'PICKED_UP'}),{status:409});
  assert.equal(c.order().status,'READY');
  assert.equal(c.order().rider_id,c.next.id);
});

test('failed requeue rolls back the offer revocation too',async t=>{
  const c=await fixture(t);
  c.offline();
  c.db.prepare(`CREATE TEMP TRIGGER fail_requeue BEFORE UPDATE ON orders
    WHEN NEW.rider_id IS NULL BEGIN SELECT RAISE(ABORT,'requeue failed'); END`).all();
  await assert.rejects(drain({DB:c.db}),/requeue failed/);
  assert.equal(c.order().accepted_offer,c.offer.offer_id);
  assert.equal(c.order().rider_id,c.first.id);
  assert.equal(c.order().due_ms,null);
  assert.equal(c.state(),'ACCEPTED');
});

test('three queue workers recover two orders without exceeding the replacement rider capacity',async t=>{
  const c=await setup(t,{QUEUE_WORKERS:'3'});
  const {riders:[first,next],restaurants:[s],customers:[a]}=await c.actors(2,1,1,2);
  sql(c.db,'UPDATE actors SET capacity=1 WHERE id=?',next.id).all();
  await Promise.all([c.ready(a,s),c.ready(a,s)]);
  const initial=await until(async()=>{const p=await c.offers(first);return p.length===2 && p;});
  await c.accept(first,initial[0]);
  sql(c.db,`UPDATE actors SET seen_ms=${NOW}-60000 WHERE id=?`,first.id).all();
  await until(()=>sql(c.db,"SELECT count(*) AS n FROM offers WHERE rider_id=? AND state='CANCELLED'",first.id).first().n===2);
  const replacement=await until(async()=>{const p=await c.offers(next);return p.length && p;});
  assert.equal(replacement.length,1);
  const results=await Promise.allSettled([c.accept(next,replacement[0]),c.accept(next,replacement[0])]);
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
  assert.equal(results.find(r=>r.status==='rejected').reason.status,409);
  assert.equal(sql(c.db,"SELECT count(*) AS n FROM offers WHERE state IN ('ACCEPTED','PENDING')").first().n,1);
  assert.equal(sql(c.db,'SELECT count(*) AS n FROM orders WHERE due_ms IS NOT NULL').first().n,1);
});
