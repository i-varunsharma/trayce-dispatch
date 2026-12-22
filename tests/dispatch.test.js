import test from 'node:test';
import assert from 'node:assert/strict';
import {setup} from './helpers.js';
import {until,near,sleep} from '../scripts/client.js';
import {drain} from '../worker/dispatch.js';
import {one,sql,NOW} from '../worker/common.js';
import app from '../worker/index.js';
import {issue} from '../worker/auth.js';

test('concurrent queue workers, duplicate acceptance and release',async t=>{
  const c=await setup(t);
  const {riders:[r],restaurants:[s],customers:[a]}=await c.actors(1,1,1,2);
  const orders=await Promise.all(Array.from({length:15},()=>c.ready(a,s)));
  const offers=await until(async()=>{const p=await c.offers(r);return p.length>=2 && p;});
  assert.equal(offers.length,2);
  const race=await Promise.allSettled(offers.flatMap(p=>Array.from({length:10},()=>c.accept(r,p))));
  assert.equal(race.filter(v=>v.status==='fulfilled').length,2);
  assert.ok(race.filter(v=>v.status==='rejected').every(v=>v.reason.status===409));
  assert.equal((await Promise.all(orders.map(o=>c.get(o,a)))).filter(o=>o.rider_id).length,2);
  assert.equal((await c.offers(r)).length,0);
  const id=offers[0].order_id;
  await c.set(id,r,'PICKED_UP');
  await c.set(id,r,'DELIVERED');
  await until(async()=>(await c.offers(r)).length===1);
});

test('nearest online rider, radius, 30s deadline, stale offer and cancellation',async t=>{
  const c=await setup(t);
  const {riders:[offline,first,next,far],restaurants:[s],customers:[a]}=await c.actors(4);
  await c.ping(far,{...near,lat:near.lat+1});
  c.db.prepare('UPDATE actors SET seen_ms=seen_ms-61000 WHERE id=?').bind(offline.id).all();
  const o=await c.ready(a,s);
  const p=await until(async()=>(await c.offers(first))[0]);
  assert.equal((await c.offers(offline)).length,0);
  const times=await one(c.db,'SELECT * FROM offers WHERE id=?',p.offer_id);
  assert.equal(times.expires_ms-times.created_ms,30000);
  await assert.rejects(c.accept(next,p),{status:404});
  await assert.rejects(c.set(o.id,a,'CANCELLED'),{status:409});
  // Move the database deadline into the past without depending on wall-clock sleeps.
  c.db.batch([sql(c.db,`UPDATE offers SET expires_ms=${NOW}-1 WHERE id=?`,p.offer_id),
    sql(c.db,`UPDATE orders SET due_ms=${NOW}-1 WHERE id=?`,o.id)]);
  await assert.rejects(c.accept(first,p),{status:409});
  const p2=await until(async()=>(await c.offers(next))[0]);
  await c.set(o.id,s,'CANCELLED');
  await assert.rejects(c.accept(next,p2),{status:409});
  assert.equal((await c.offers(far)).length,0);
  assert.equal((await c.get(o,a)).rider_id,null);
});

test('two valid offers for the last slot after a capacity reduction',async t=>{
  const c=await setup(t);
  const {riders:[r],restaurants:[s],customers:[a]}=await c.actors(1);
  await Promise.all([c.ready(a,s),c.ready(a,s)]);
  const ps=await until(async()=>{const p=await c.offers(r);return p.length===2 && p;});
  sql(c.db,'UPDATE actors SET capacity=1 WHERE id=?',r.id).all();
  const results=await Promise.allSettled(ps.map(p=>c.accept(r,p)));
  assert.equal(results.filter(x=>x.status==='fulfilled').length,1);
  assert.equal(results.find(x=>x.status==='rejected').reason.status,409);
});

test('worker can restart after READY, surge radius expands and rate limiting returns 429',async t=>{
  const c=await setup(t,{QUEUE_WORKERS:'0'});
  const {riders:[r],restaurants:[s],customers:[a]}=await c.actors(1);
  await c.ping(r,{...near,lat:near.lat+.06});
  const o=await c.ready(a,s);
  assert.equal((await c.offers(r)).length,0);
  const env={...c.env,DB:c.db,RADIUS_M:5000,SURGE_RADIUS_M:8000};
  await drain(env);
  assert.equal((await c.offers(r)).length,0);
  await Promise.all(Array.from({length:10},()=>c.ready(a,s)));
  const pending=[];
  const res=await app.fetch(new Request(c.base+'/api/riders/'+r.id+'/offers',{
    headers:{authorization:'Bearer '+r.token}}),env,{waitUntil:p=>pending.push(p)});
  assert.equal(res.status,200);
  await Promise.all(pending);
  assert.equal((await c.offers(r))[0].radius_m,8000);
  const ask=()=>c.request('support/ask',a,{order_id:o.id,question:'Where is my order?'});
  for(let i=0;i<30;i++) await ask();
  await assert.rejects(ask(),{status:429});
});
