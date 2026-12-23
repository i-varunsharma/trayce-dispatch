import test from 'node:test';
import assert from 'node:assert/strict';
import {setup} from './helpers.js';
import {issue} from '../worker/auth.js';
import {NOW,sql} from '../worker/common.js';
import {drain} from '../worker/dispatch.js';

async function fixture(t,options={}) {
  const c=await setup(t,{QUEUE_WORKERS:'0',...options});
  const {customers:[a],restaurants:[s],riders:[first,next]}=await c.actors(2);
  const admin={token:await issue(c.env.JWT_SECRET,'ops','admin')};
  const support=o=>c.request('support/ask',a,{order_id:o.id,question:'Why is my order late?'});
  const ops=async o=>(await c.request('admin/delays',admin)).orders.find(x=>x.id===o.id);
  return {...c,a,s,first,next,support,ops};
}

test('one minute and thirty minutes in preparation have different operational assessments',async t=>{
  const c=await fixture(t,{DELAY_PREPARATION_SECONDS:'1200'});
  const o=await c.create(c.a,c.s);
  await c.pay(o);
  await c.set(o.id,c.s,'ACCEPTED');
  for(const minutes of [1,30]) {
    sql(c.db,`UPDATE order_events SET occurred_ms=${NOW}-? WHERE order_id=? AND event_type='RESTAURANT_ACCEPTED'`,minutes*60000,o.id).all();
    const result=await c.support(o);
    assert.equal(result.delay_reason,'PREPARING');
    assert.equal(result.is_delayed,minutes===30);
    assert.equal(result.delay_category,minutes===30?'PREPARATION_DELAY':'ON_TRACK');
    assert.equal((await c.ops(o)).delay_category,result.delay_category);
    assert.equal(result.verified_root_cause,null);
    assert.doesNotMatch(result.answer,/traffic|weather|shortage/i);
  }
});

test('offline recovery preserves total ready time and restarts only the current assignment wait',async t=>{
  const c=await fixture(t,{DELAY_DISPATCH_SECONDS:'120'});
  const {db,first,next}=c;
  const o=await c.ready(c.a,c.s);
  await drain({DB:db});
  const [p]=await c.offers(first);
  await c.accept(first,p);
  db.batch([sql(db,`UPDATE orders SET created_ms=${NOW}-1800000,ready_ms=${NOW}-900000 WHERE id=?`,o.id),
    sql(db,`UPDATE order_events SET occurred_ms=${NOW}-900000 WHERE order_id=? AND event_type='FOOD_READY'`,o.id),
    sql(db,`UPDATE actors SET seen_ms=${NOW}-60000 WHERE id=?`,first.id)]);
  await Promise.all([drain({DB:db}),drain({DB:db})]);
  const result=await c.support(o);
  assert.doesNotMatch(result.answer,/no rider has accepted yet/i);
  assert.equal(result.delay_reason,'AWAITING_RIDER');
  assert.ok(result.order_age_seconds>=1800);
  assert.ok(result.food_ready_seconds>=900);
  assert.ok(result.assignment_wait_seconds<10);
  assert.equal(result.delay_category,'ON_TRACK');
  assert.equal(result.threshold_seconds,120);
  const admin=await c.ops(o);
  assert.ok(admin.age_seconds<10 && admin.food_ready_seconds>=900);
  assert.equal(admin.delay_category,result.delay_category);
  const [replacement]=await c.offers(next);
  await c.accept(next,replacement);
  const audit=sql(db,`SELECT event_type,offer_id,rider_id FROM order_events WHERE order_id=?
    AND event_type LIKE 'RIDER_%' ORDER BY id`,o.id).all().results;
  assert.deepEqual(audit.map(e=>[e.event_type,e.offer_id,e.rider_id]),[
    ['RIDER_ASSIGNED',p.offer_id,first.id],['RIDER_ASSIGNMENT_REVOKED',p.offer_id,first.id],
    ['RIDER_ASSIGNED',replacement.offer_id,next.id]]);
  assert.equal((await c.support(o)).assignment_wait_seconds,null);
  await c.set(o.id,next,'PICKED_UP');
  const picked=await c.support(o);
  assert.ok(picked.food_ready_seconds>=900);
  assert.equal(picked.stage,'IN_TRANSIT');
  assert.equal(picked.delay_category,'ON_TRACK');
  sql(db,`UPDATE actors SET seen_ms=${NOW}-60000 WHERE id=?`,next.id).all();
  const stale=await c.support(o);
  assert.equal(stale.stage,'IN_TRANSIT');
  assert.equal(stale.delay_reason,'LOCATION_STALE');
  assert.equal(stale.delay_category,'LOCATION_STALE');
  assert.equal(stale.eta_seconds,null);
  assert.ok(stale.last_ping_age_seconds>=60);
  await c.set(o.id,next,'DELIVERED');
  const closed=await c.support(o);
  assert.equal(closed.delay_category,'CLOSED');
  assert.equal(closed.last_ping_age_seconds,null);
  assert.equal(closed.food_ready_seconds,picked.food_ready_seconds);
  assert.equal(await c.ops(o),undefined);
});

test('each operational threshold is inclusive to the millisecond and configurable',async()=>{
  const {classifyDelay,readThresholds}=await import('../worker/delays.js');
  const now=10_000_000;
  const base={now_ms:now,created_ms:1,payment_id:'receipt',rider_id:null,seen_ms:now};
  const defaults=readThresholds({});
  const cases=[
    ['PAYMENT_DELAY',120,{status:'PLACED',payment_id:null},'created_ms'],
    ['RESTAURANT_ACCEPTANCE_DELAY',180,{status:'PLACED'},'paid_ms'],
    ['PREPARATION_DELAY',1200,{status:'ACCEPTED'},'accepted_ms'],
    ['DISPATCH_DELAY',180,{status:'READY',ready_ms:1},'revoked_ms'],
    ['PICKUP_DELAY',420,{status:'READY',rider_id:'r'},'assigned_ms'],
    ['IN_TRANSIT_DELAY',600,{status:'PICKED_UP',rider_id:'r',pickup_estimate_seconds:300},'pickup_ms'],
    ['LOCATION_STALE',60,{status:'PICKED_UP',rider_id:'r',pickup_ms:now-100000,pickup_estimate_seconds:300},'seen_ms']
  ];
  for(const [category,seconds,fields,start] of cases) {
    for(const offset of [-1,0,1]) {
      const row={...base,...fields,[start]:now-seconds*1000-offset};
      const result=classifyDelay(row,defaults);
      assert.equal(result.is_delayed,offset>=0,category+' at offset '+offset);
      assert.equal(result.delay_category,offset>=0?category:'ON_TRACK');
      assert.equal(result.verified_root_cause,null);
    }
  }
  const custom=readThresholds({DELAY_PAYMENT_SECONDS:'10'});
  assert.equal(classifyDelay({...base,status:'PLACED',payment_id:null,created_ms:now-10000},custom).is_delayed,true);
  assert.throws(()=>readThresholds({DELAY_PAYMENT_SECONDS:'-1'}),/DELAY_PAYMENT_SECONDS/);
});

test('stale pickup has no frozen estimate, even after reconnection',async t=>{
  const c=await fixture(t);
  const o=await c.ready(c.a,c.s);
  await drain({DB:c.db});
  await c.accept(c.first,(await c.offers(c.first))[0]);
  sql(c.db,`UPDATE actors SET seen_ms=${NOW}-60000 WHERE id=?`,c.first.id).all();
  await c.set(o.id,c.first,'PICKED_UP');
  await c.ping(c.first);
  const current=await c.support(o);
  assert.equal(current.delay_category,'UNKNOWN');
  assert.equal(current.is_delayed,null);
  assert.ok(current.eta_seconds>0);
});

test('only accepted assignments restart the wait across repeated recovery and pending withdrawal',async t=>{
  const c=await fixture(t);
  const o=await c.ready(c.a,c.s);
  const {db,first,next}=c;
  const silence=r=>sql(db,`UPDATE actors SET seen_ms=${NOW}-60000 WHERE id=?`,r.id).all();
  await drain({DB:db});
  await c.accept(first,(await c.offers(first))[0]);
  silence(first);
  await drain({DB:db});
  await c.accept(next,(await c.offers(next))[0]);
  await c.ping(first);
  silence(next);
  await drain({DB:db});
  assert.equal((await c.offers(first)).length,1);
  const revoked=sql(db,"SELECT * FROM order_events WHERE order_id=? AND event_type='RIDER_ASSIGNMENT_REVOKED' ORDER BY id",o.id).all().results;
  assert.deepEqual(revoked.map(x=>x.rider_id),[first.id,next.id]);
  db.batch([sql(db,`UPDATE orders SET created_ms=${NOW}-1200000,ready_ms=${NOW}-900000 WHERE id=?`,o.id),
    sql(db,`UPDATE order_events SET occurred_ms=${NOW}-600000 WHERE id=?`,revoked[0].id),
    sql(db,`UPDATE order_events SET occurred_ms=${NOW}-210000 WHERE id=?`,revoked[1].id)]);
  silence(first);
  await drain({DB:db});
  const result=await c.support(o);
  assert.ok(result.food_ready_seconds>=900);
  assert.ok(result.assignment_wait_seconds>=210 && result.assignment_wait_seconds<220);
  assert.equal(result.delay_category,'DISPATCH_DELAY');
  assert.equal(result.verified_root_cause,null);
  assert.equal(result.expired_offers,0);
});

test('transit uses the original pickup estimate despite a newer location and live ETA',async t=>{
  const c=await fixture(t,{DELAY_TRANSIT_BUFFER_SECONDS:'90'});
  const o=await c.ready(c.a,c.s);
  await drain({DB:c.db});
  await c.accept(c.first,(await c.offers(c.first))[0]);
  await c.set(o.id,c.first,'PICKED_UP');
  const baseline=await c.support(o);
  assert.ok(baseline.eta_seconds>0);
  assert.equal(baseline.threshold_seconds,baseline.eta_seconds+90);
  await c.ping(c.first,o.delivery_location);
  const moved=await c.support(o);
  assert.equal(moved.eta_seconds,0);
  assert.equal(moved.threshold_seconds,baseline.threshold_seconds);
  sql(c.db,`UPDATE order_events SET occurred_ms=${NOW}-?
    WHERE order_id=? AND event_type='ORDER_PICKED_UP'`,baseline.threshold_seconds*1000,o.id).all();
  assert.equal((await c.ops(o)).delay_category,'IN_TRANSIT_DELAY');
});

test('support and operations share documented evidence without exposing raw history or IDs',async t=>{
  const c=await fixture(t);
  const o=await c.create(c.a,c.s);
  const {paths}=await (await fetch(c.base+'/openapi.json')).json();
  const schema=op=>op.responses[200].content['application/json'].schema.properties;
  const support=schema(paths['/api/support/ask'].post);
  const admin=schema(paths['/api/admin/delays'].get).orders.items.properties;
  const fields=['stage','order_age_seconds','stage_age_seconds','food_ready_seconds',
    'assignment_wait_seconds','last_ping_age_seconds','expired_offers','delay_reason',
    'delay_category','threshold_seconds','is_delayed','verified_root_cause'];
  for(const field of fields) {
    assert.ok(support[field]);
    assert.deepEqual(support[field],admin[field]);
  }
  for(const [stage,action] of [
    ['PAYMENT_PENDING',()=>c.pay(o)],
    ['AWAITING_RESTAURANT',()=>c.set(o.id,c.s,'ACCEPTED')],
    ['PREPARING',()=>c.set(o.id,c.s,'READY')],
    ['AWAITING_RIDER',()=>c.set(o.id,c.s,'CANCELLED')]
  ]) {
    const result=await c.support(o);
    const ops=await c.ops(o);
    assert.equal(result.stage,stage);
    assert.equal(ops.stage,stage);
    assert.equal(ops.delay_category,result.delay_category);
    assert.equal(ops.threshold_seconds,result.threshold_seconds);
    assert.equal(typeof ops.age_seconds,'number');
    for(const evidence of [ops,result]) {
      for(const field of fields) assert.ok(Object.hasOwn(evidence,field));
      for(const key of ['rider_id','offer_id','payment_id','events']) assert.ok(!Object.hasOwn(evidence,key));
    }
    await action();
  }
  const closed=await c.support(o);
  assert.equal(closed.stage,'CLOSED');
  assert.equal(closed.assignment_wait_seconds,null);
  assert.ok(closed.food_ready_seconds>=0 && closed.food_ready_seconds!==null);
  assert.equal(await c.ops(o),undefined);
});
