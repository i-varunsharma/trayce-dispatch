import {isolated} from '../tests/helpers.js';
import {sleep,until,near} from './client.js';
import assert from 'node:assert/strict';

for(const [count,shared] of [[1,false],[25,false],[100,false],[100,true]]) {
  const c=await isolated({QUEUE_WORKERS:'1',BENCHMARK:'true',MEMORY_PROBE:'true'});
  try {
    const size=shared?1:count;
    const {riders,customers,restaurants:[s]}=await c.actors(size,1,size,1);
    const orders=await Promise.all(customers.map(a=>c.ready(a,s)));
    const assigned=new Map();
    await Promise.all(riders.map(async r=>{
      const p=await until(async()=>(await c.offers(r))[0]);
      await c.accept(r,p);
      assigned.set(p.order_id,r);
    }));
    const before=await c.metrics();
    const watchers=await Promise.all(Array.from({length:count},async(_,i)=>{
      const idx=i%size,o=orders[idx];
      const response=await fetch(c.base+'/api/orders/'+o.id+'/track',{
        headers:{authorization:'Bearer '+customers[idx].token},signal:AbortSignal.timeout(15000)});
      assert.equal(response.status,200);
      const reader=response.body.pipeThrough(new TextDecoderStream()).getReader();
      let buffer='';
      async function event() {
        while(!buffer.includes('\n\n')) {
          const {done,value}=await reader.read();
          assert.ok(!done);
          buffer+=value;
        }
        const end=buffer.indexOf('\n\n'),data=buffer.slice(0,end);
        buffer=buffer.slice(end+2);
        return JSON.parse(data.split('data: ')[1]);
      }
      assert.equal((await event()).rider_id,assigned.get(o.id).id);
      return {event,reader};
    }));
    const connected=await c.metrics();
    assert.equal(connected.subscriptions,count);
    await sleep(2400);
    const idle=await c.metrics();
    async function sample(action,clock) {
      const reads=watchers.map(w=>w.event().then(o=>Date.now()-clock(o)));
      await Promise.all(orders.map(o=>action(assigned.get(o.id),o)));
      const times=(await Promise.all(reads)).sort((a,b)=>a-b);
      return times[Math.ceil(count*.95)-1];
    }
    const pickup=await sample((r,o)=>c.set(o.id,r,'PICKED_UP'),o=>Date.parse(o.updated_at));
    const ping=await sample(r=>c.ping(r,{...near,lat:near.lat+.01}),o=>o.rider_location.seen_ms);
    await Promise.all(watchers.map(w=>w.reader.cancel()));
    await sleep(300);
    const after=await c.metrics();
    assert.equal(after.subscriptions,0);
    console.log({count,shared,idleReads:idle.trackingReads-connected.trackingReads,
      status_p95_ms:pickup,ping_p95_ms:ping,heap_delta_per_stream:(connected.heapUsed-before.heapUsed)/count,
      heap_after_delta:after.heapUsed-before.heapUsed,remaining:after.subscriptions,loop_p99_ms:after.loop_p99_ms});
  } finally { await c.close(); }
}
