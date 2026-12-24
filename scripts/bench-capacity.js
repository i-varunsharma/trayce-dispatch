import assert from 'node:assert/strict';
import {isolated} from '../tests/helpers.js';
import {until} from './client.js';
import {audit,distribution} from './audit.js';

const c=await isolated({QUEUE_WORKERS:'1'});
try {
  const {riders:[r],restaurants:[s],customers:[a]}=await c.actors(1,1,1,1);
  const offer=()=>until(async()=>(await c.offers(r))[0]);
  let current=await c.ready(a,s);
  const releases=[],capacityWait=[];
  for(let i=0;i<=10;i++) {
    const p=await offer();
    assert.equal(p.order_id,current.id);
    await c.accept(r,p);
    await c.set(current.id,r,'PICKED_UP');
    if(i===10) {
      await c.set(current.id,r,'DELIVERED');
      break;
    }
    const waiting=await c.ready(a,s);
    await until(()=>c.db.prepare('SELECT due_ms FROM orders WHERE id=?').bind(waiting.id).first().due_ms>Date.now()+800);
    const released=await c.set(current.id,r,'DELIVERED');
    const issued=await until(()=>c.db.prepare('SELECT created_ms FROM offers WHERE order_id=?').bind(waiting.id).first());
    const end=Date.parse(released.updated_at);
    capacityWait.push(end-Date.parse(waiting.updated_at));
    releases.push(issued.created_ms-end);
    current=waiting;
  }
  const report=audit(c.db);
  assert.equal(report.delivered,11);
  assert.equal(report.invalid+report.duplicates+report.capacity_violations+report.mismatches,0);
  console.log({n:releases.length,release_to_offer_ms:distribution(releases),waiting_for_slot_ms:distribution(capacityWait)});
} finally {await c.close();}
