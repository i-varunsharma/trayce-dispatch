import test from 'node:test';
import assert from 'node:assert/strict';
import {audit,replay} from '../scripts/audit.js';
import {setup} from './helpers.js';
import {until} from '../scripts/client.js';

const event=(event_type,order_id='o',rider_id=null,offer_id=null)=>({event_type,order_id,rider_id,offer_id});
const assigned=(id,r,p)=>[...['ORDER_PLACED','PAYMENT_CONFIRMED','RESTAURANT_ACCEPTED','FOOD_READY'].map(t=>event(t,id)),
  event('OFFER_CREATED',id,r,p),event('RIDER_ASSIGNED',id,r,p)];
const run=events=>replay(events.map((e,i)=>({...e,id:i+1,occurred_ms:0})),new Map([['a',1],['b',1]]));
const first=assigned('o','a','p');
test('auditor finds transient over-capacity even after delivery, and overlapping owners',()=>{
  const bad=run([...first,event('ORDER_PICKED_UP','o','a','p'),...assigned('x','a','q'),
    event('ORDER_DELIVERED','o','a','p'),event('ORDER_CANCELLED','x','a','q')]);
  assert.equal(bad.capacity_violations,1);
  assert.equal(bad.loads.get('a'),0);
  const duplicate=run([...first,...assigned('o','b','q').slice(-2)]);
  assert.equal(duplicate.duplicates,1);
  assert.ok(duplicate.invalid);
});
test('auditor distinguishes reassignment from a double release and rejects invalid pickup',()=>{
  const revoke=event('RIDER_ASSIGNMENT_REVOKED','o','a','p');
  const valid=run([...first,revoke,...assigned('o','b','q').slice(-2),event('ORDER_CANCELLED','o','b','q')]);
  assert.equal(valid.invalid+valid.duplicates+valid.capacity_violations,0);
  assert.equal(valid.loads.get('b'),0);
  assert.ok(run([...first,revoke,revoke]).invalid);
  assert.ok(run([...first,event('ORDER_PICKED_UP','o','b','p')]).invalid);
  assert.ok(run([event('FOOD_READY')]).invalid);
});
test('audit compares event ownership with both accepted offers and final rows',async t=>{
  const c=await setup(t);
  const {riders:[r],customers:[a],restaurants:[s]}=await c.actors(1);
  const o=await c.ready(a,s);
  const p=await until(async()=>(await c.offers(r))[0]);
  await c.accept(r,p);
  await c.set(o.id,s,'CANCELLED');
  const result=audit(c.db);
  assert.equal(result.mismatches+result.invalid+result.remaining_load,0);
  c.db.prepare("UPDATE offers SET state='CANCELLED' WHERE id=?").bind(p.offer_id).all();
  assert.equal(audit(c.db).mismatches,1);
  c.db.prepare('UPDATE orders SET rider_id=NULL WHERE id=?').bind(o.id).all();
  assert.equal(audit(c.db).mismatches,2);
});
