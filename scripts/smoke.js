// Wall-clock exercise on a disposable server. No DB or clock manipulation.
import assert from 'node:assert/strict';
import {isolated} from '../tests/helpers.js';
import {until} from './client.js';
import {issue} from '../worker/auth.js';

import {audit} from './audit.js';

const c=await isolated({QUEUE_WORKERS:'1'});
try {
  const {riders:[first,next],customers:[a],restaurants:[s]}=await c.actors(2);
  const o=await c.ready(a,s);
  const offer=async r=>(await c.offers(r))[0];
  const p=await until(()=>offer(first));
  const replacement=await until(()=>offer(next),35000);
  const rotation=Date.now()-p.expires_ms;
  assert.ok(rotation>=0);
  await assert.rejects(c.accept(first,p),{status:409});
  await c.accept(next,replacement);
  await c.set(o.id,next,'PICKED_UP');
  const waiting=await c.ready(a,s);
  const held=await until(()=>offer(first));
  await c.accept(first,held);
  const admin={token:await issue(c.env.JWT_SECRET,'smoke','admin')};
  const current=await c.get(o,a);
  const deadline=current.rider_location.seen_ms+60000;
  const stale=await until(async()=>{
    const order=await c.get(o,a);
    return !order.rider_location.online && order;
  },35000);
  const detected=Date.now()-deadline;
  assert.ok(detected>=0);
  assert.equal(stale.rider_id,next.id);
  assert.equal(stale.eta_seconds,null);
  const ops=await c.request('admin/delays',admin);
  assert.equal(ops.orders.find(row=>row.id===o.id).delay_category,'LOCATION_STALE');
  const support=await c.request('support/ask',a,{order_id:o.id,question:'Why is it late?'});
  assert.equal(support.delay_category,'LOCATION_STALE');
  assert.equal(support.status,'PICKED_UP');
  await c.ping(next);
  await c.set(o.id,next,'DELIVERED');
  const reissued=await until(()=>offer(next));
  assert.equal(reissued.order_id,waiting.id);
  const race=await Promise.allSettled(Array.from({length:10},()=>c.accept(next,reissued)));
  assert.equal(race.filter(x=>x.status==='fulfilled').length,1);
  assert.ok(race.filter(x=>x.status==='rejected').every(x=>x.reason.status===409));
  await assert.rejects(c.set(waiting.id,first,'PICKED_UP'),{status:403});
  await c.set(waiting.id,next,'PICKED_UP');
  await c.set(waiting.id,next,'DELIVERED');
  const report=audit(c.db);
  assert.equal(report.expired,1);
  assert.equal(report.reassigned,1);
  assert.equal(report.duplicates+report.capacity_violations+report.mismatches+report.invalid,0);
  console.log({report,rotation_observed_ms_after_expiry:rotation,offline_observed_ms_after_cutoff:detected,
    status:(await c.get(o,a)).status});
} finally { await c.close(); }
