import assert from 'node:assert/strict';
import {isolated,startServer} from '../tests/helpers.js';
import {near,until,sleep} from './client.js';
import {audit,distribution} from './audit.js';
import {meters,travelSeconds} from '../worker/common.js';

// Queue six interleaved drops before worker startup. Two local riders provide
// four slots. The fifth and sixth require the rider 6.67 km from the shop.
const c=await isolated({QUEUE_WORKERS:'0'});
let live;
try {
  const {riders,restaurants:[s],customers:[a]}=await c.actors(4);
  const offsets=[0,.01,.06,.08];
  for(const [i,r] of riders.entries()) await c.ping(r,{...near,lat:near.lat+offsets[i]});
  const destinations=new Map();
  for(const delta of [.01,.04,.07,.011,.041,.071]) {
    const drop={...near,lat:near.lat+delta};
    const o=await c.create(a,s,undefined,{delivery_location:drop});
    await c.pay(o);
    await c.set(o.id,s,'ACCEPTED');
    await c.set(o.id,s,'READY');
    destinations.set(o.id,drop);
    await sleep(3);
  }
  await c.stop();
  live=await startServer({...c.env,QUEUE_WORKERS:'3',RADIUS_M:'5000',SURGE_RADIUS_M:'8000'});
  const pairs=[],detour=[];
  let expanded=0,beyond=0;
  for(const [i,r] of riders.entries()) {
    if(i===3) {
      assert.deepEqual(await live.offers(r),[]);
      continue;
    }
    const offers=await until(async()=>{
      const held=await live.offers(r);
      return held.length===2 && held;
    });
    const [first,second]=offers.map(p=>destinations.get(p.order_id)).sort((a,b)=>meters(near,a)-meters(near,b));
    const extra=meters(first,second);
    pairs.push(extra);
    detour.push(Math.max(0,meters(near,first)+extra-meters(near,second)));
    for(const p of offers) {
      if(p.radius_m>5000) expanded++;
      if(i===2) beyond++;
      await live.accept(r,p);
    }
    for(const p of offers) await live.set(p.order_id,r,'PICKED_UP');
    for(const p of offers) await live.set(p.order_id,r,'DELIVERED');
  }
  const result=audit(c.db);
  console.log({expanded,beyond,compatible_pairs:pairs.filter(m=>m<=445).length,
    extra_leg_m:distribution(pairs),extra_leg_seconds:pairs.map(travelSeconds),
    far_drop_detour_m:distribution(detour),ready_to_offer_ms:result.ready_to_first_offer_ms,
    events:result.events,delivered:result.delivered,peak_load:result.peak_load,duplicates:result.duplicates,
    capacity_violations:result.capacity_violations});
  assert.equal(beyond,2);
  assert.equal(pairs.filter(m=>m<=445).length,3);
  assert.equal(result.delivered,6);
  assert.equal(result.invalid+result.mismatches+result.capacity_violations+result.duplicates+result.pending,0);
} finally {
  await live?.stop();
  await c.close();
}
