import assert from 'node:assert/strict';
import {client,sleep,near} from './client.js';

const n=Number(process.argv[2]||200), count=Number(process.argv[3]||100);
const seconds=Number(process.argv[4]||120);
const capacity=2, c=client();
const {riders,restaurants,customers}=await c.actors(count,5,Math.min(n,300),capacity);
const ready=new Map(),accepted=new Map(),finished=new Set(),active=new Map();
let pings=0,peak=0,done=false;
const offerTimes=new Map();
const start=Date.now();
const elapsed=()=>Date.now()-start;
const report=setInterval(()=>console.log({seconds:Math.floor(elapsed()/1000),ready:ready.size,accepted:accepted.size,delivered:finished.size,pings}),10000);
async function pool(values,parallel,fn) {
  const it=values.entries();
  await Promise.all(Array.from({length:parallel},async()=>{for(const [i,v] of it) await fn(v,i);}));
}
async function drive(a,i) {
  let lastPing=-Infinity;
  const jobs=[];
  active.set(a.id,0);
  await sleep(i*4);
  while(!done && finished.size<n && elapsed()<seconds*1000+45000) {
    if(elapsed()-lastPing>=5000) {
      lastPing=elapsed();
      await c.ping(a,{lat:near.lat+i*.000035+elapsed()/1e8,lng:near.lng+Math.sin(i+elapsed()/15000)*.0008});
      pings++;
    }
    while(jobs.length && jobs[0].due<=elapsed()) {
      const {id}=jobs.shift();
      const delivery=await c.set(id,a,'DELIVERED');
      assert.equal(delivery.rider_id,a.id);
      active.set(a.id,active.get(a.id)-1);
      finished.add(id);
    }
    const offers=await c.offers(a);
    for (const p of offers) {
      const o=await c.accept(a,p);
      assert(!accepted.has(o.id),'Duplicate assignment for '+o.id);
      assert.equal(o.rider_id,a.id);
      accepted.set(o.id,a);
      active.set(a.id,active.get(a.id)+1);
      peak=Math.max(peak,active.get(a.id));
      assert(peak<=a.capacity,'Rider overloaded');
      offerTimes.set(o.id,p.expires_ms-30000);
      await c.set(o.id,a,'PICKED_UP');
      jobs.push({id:o.id,due:elapsed()+2000});
    }
    await sleep(800);
  }
}
try {
  const submit=pool(Array.from({length:n},(_,i)=>i),12,async i=>{
    await sleep(Math.max(0,i*seconds*1000/n-elapsed()));
    const o=await c.ready(customers[i%customers.length],restaurants[i%restaurants.length]);
    ready.set(o.id,Date.parse(o.updated_at));
  });
  await Promise.all([submit,...riders.map(drive)]);
  assert.equal(ready.size,n);
  assert.equal(accepted.size,n);
  assert.equal(finished.size,n);
  await pool([...accepted.entries()],12,async ([id,a])=>{
    const o=await c.get({id},a);
    assert.equal(o.status,'DELIVERED');
    assert.equal(o.rider_id,a.id);
  });
  const latencies=[...offerTimes].map(([id,time])=>time-ready.get(id)).sort((a,b)=>a-b);
  console.log(JSON.stringify({riders:count,orders:n,delivered:finished.size,pings,
    peak_load:peak,duplicates:0,capacity_violations:0,elapsed_ms:elapsed(),
    p95_ready_to_offer_ms:latencies[Math.ceil(n*.95)-1]},null,2));
} finally { done=true; clearInterval(report); }
