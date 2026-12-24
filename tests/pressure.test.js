import test from 'node:test';
import assert from 'node:assert/strict';
import {setup} from './helpers.js';
import {near,until} from '../scripts/client.js';
import {drain} from '../worker/dispatch.js';
import {sql,NOW} from '../worker/common.js';
import {audit} from '../scripts/audit.js';

for(const release of ['delivery','assigned cancellation','pending cancellation']) {
  test(release+' reconsiders sleeping jobs before retry without disturbing live offers',async t=>{
    const c=await setup(t);
    const {riders:[r],restaurants:[s],customers:[a]}=await c.actors(1,1,1,1);
    const o=await c.ready(a,s);
    const first=await until(async()=>(await c.offers(r))[0]);
    if(release!=='pending cancellation') await c.accept(r,first);
    if(release==='delivery') await c.set(o.id,r,'PICKED_UP');
    const waiting=await Promise.all([c.ready(a,s),c.ready(a,s)]);
    await until(()=>waiting.every(w=>sql(c.db,'SELECT due_ms FROM orders WHERE id=?',w.id).first().due_ms>Date.now()+800));
    const released=release==='delivery'?await c.set(o.id,r,'DELIVERED'):await c.set(o.id,s,'CANCELLED');
    const next=await until(async()=>(await c.offers(r))[0]);
    assert.ok(waiting.some(w=>w.id===next.order_id));
    assert.ok(next.expires_ms-30000-Date.parse(released.updated_at)<750);
    await Promise.all([drain({DB:c.db},12,true),drain({DB:c.db},12,true)]);
    assert.deepEqual(await c.offers(r),[next]);
    await c.accept(r,next);
    assert.equal(audit(c.db).capacity_violations,0);
  });
}

test('duplicate capacity hints preserve sleeping deadlines with no eligible rider',async t=>{
  const c=await setup(t,{QUEUE_WORKERS:'0'});
  const {restaurants:[s],customers:[a]}=await c.actors(0);
  const o=await c.ready(a,s);
  const due=()=>sql(c.db,'SELECT due_ms FROM orders WHERE id=?',o.id).first().due_ms;
  await drain({DB:c.db});
  const scheduled=due();
  for(let i=0;i<3;i++) await drain({DB:c.db},12,true);
  assert.equal(due(),scheduled);
  const {riders:[r]}=await c.actors(1,0,0);
  await drain({DB:c.db},12,true);
  assert.equal((await c.offers(r))[0].order_id,o.id);
});

test('surge measures sleeping demand and free slots, then returns to normal',async t=>{
  const c=await setup(t,{QUEUE_WORKERS:'0'});
  const env={DB:c.db,RADIUS_M:5000,SURGE_RADIUS_M:8000};
  const {riders:[local,edge,far],restaurants:[s],customers:[a]}=await c.actors(3,1,1,1);
  await c.ping(edge,{...near,lat:near.lat+.06});
  await c.ping(far,{...near,lat:near.lat+.08});
  const initial=await c.ready(a,s);
  await drain(env);
  const [held]=await c.offers(local);
  assert.equal(held.radius_m,5000);
  const jobs=await Promise.all(Array.from({length:5},()=>c.ready(a,s)));
  for(const job of jobs.slice(1)) sql(c.db,`UPDATE orders SET due_ms=${NOW}+1200 WHERE id=?`,job.id).all();
  await drain(env);
  assert.equal((await c.offers(edge))[0]?.radius_m,8000);
  assert.deepEqual(await c.offers(far),[]);
  assert.deepEqual(await c.offers(local),[held]);
  for(const o of [...jobs,initial]) await c.set(o.id,s,'CANCELLED');
  await c.ready(a,s);
  await drain(env);
  assert.equal((await c.offers(local))[0].radius_m,5000);
});

test('same-shop grouping uses close drops before a distant second job with distinct rider positions',async t=>{
  const c=await setup(t,{QUEUE_WORKERS:'0'});
  const {riders:[nearest,other],restaurants:[s],customers:[a]}=await c.actors(2);
  await c.ping(other,{...near,lat:near.lat+.01});
  const jobs=[];
  for(const offset of [.01,.05,.011]) {
    const o=await c.create(a,s,undefined,{delivery_location:{...near,lat:near.lat+offset}});
    await c.pay(o);
    await c.set(o.id,s,'ACCEPTED');
    await c.set(o.id,s,'READY');
    jobs.push(o);
    sql(c.db,'UPDATE orders SET due_ms=? WHERE id=?',jobs.length,o.id).all();
  }
  await drain({DB:c.db});
  assert.deepEqual((await c.offers(nearest)).map(p=>p.order_id).sort(),[jobs[0].id,jobs[2].id].sort());
  assert.equal((await c.offers(other))[0].order_id,jobs[1].id);
});

test('a delivery racing new readiness and a reconnect never overbook the released slot',async t=>{
  const c=await setup(t);
  const {riders:[r],restaurants:[s],customers:[a]}=await c.actors(1,1,1,1);
  const first=await c.ready(a,s);
  await c.accept(r,await until(async()=>(await c.offers(r))[0]));
  await c.set(first.id,r,'PICKED_UP');
  const waiting=await c.ready(a,s);
  const [,incoming]=await Promise.all([c.set(first.id,r,'DELIVERED'),c.ready(a,s)]);
  const one=await until(async()=>(await c.offers(r))[0]);
  assert.ok([waiting.id,incoming.id].includes(one.order_id));
  assert.equal((await c.offers(r)).length,1);
  sql(c.db,'UPDATE actors SET seen_ms=seen_ms-61000 WHERE id=?',r.id).all();
  await until(()=>sql(c.db,"SELECT state FROM offers WHERE id=?",one.offer_id).first().state==='CANCELLED');
  await c.ping(r);
  const replacement=await until(async()=>(await c.offers(r))[0]);
  assert.notEqual(replacement.offer_id,one.offer_id);
  await c.accept(r,replacement);
  assert.equal((await c.offers(r)).length,0);
  const auditResult=audit(c.db);
  assert.equal(auditResult.invalid+auditResult.capacity_violations+auditResult.duplicates,0);
});

test('ample supply keeps normal radius even when a full batch becomes ready',async t=>{
  const c=await setup(t,{QUEUE_WORKERS:'0'});
  const {restaurants:[s],customers:[a]}=await c.actors(7);
  await Promise.all(Array.from({length:12},()=>c.ready(a,s)));
  await drain({DB:c.db,RADIUS_M:5000,SURGE_RADIUS_M:8000});
  assert.equal(c.db.prepare('SELECT count(*) n FROM offers WHERE radius_m=5000').first().n,12);
});
