import assert from 'node:assert/strict';
import {pathToFileURL} from 'node:url';
import {client,sleep,near} from './client.js';
import {distribution} from './audit.js';

async function pool(values,parallel,fn) {
  const it=values.entries();
  await Promise.all(Array.from({length:parallel},async()=>{for(const [i,v] of it) await fn(v,i);}));
}

async function watch(c,order,a,samples) {
  const response=await fetch(c.base+'/api/orders/'+order.id+'/track',{
    headers:{authorization:'Bearer '+a.token},signal:AbortSignal.timeout(45000)});
  assert.equal(response.status,200);
  let pending='',first=true,terminal=false;
  for await(const chunk of response.body.pipeThrough(new TextDecoderStream())) {
    pending+=chunk;
    while(pending.includes('\n\n')) {
      const end=pending.indexOf('\n\n'),frame=pending.slice(0,end);
      pending=pending.slice(end+2);
      if(!frame.startsWith('event: order')) continue;
      const data=JSON.parse(frame.split('data: ')[1]);
      assert.equal(data.id,order.id);
      if(!first) samples.push(Date.now()-Math.max(Date.parse(data.updated_at),data.rider_location?.seen_ms??0));
      first=false;
      terminal=data.status==='DELIVERED';
    }
  }
  assert.ok(terminal);
}

export async function simulate(c,n=200,count=100,seconds=120,scenario='normal') {
  const groups=scenario==='distributed'?5:1;
  const riders=[],restaurants=[],customers=[];
  for(let i=0;i<groups;i++) {
    const origin={...near,lng:near.lng+i*.22};
    const actors=await c.actors(Math.floor(count/groups)+(i<count%groups?1:0),5/groups,
      Math.min(Math.ceil(n/groups),300),2,origin);
    riders.push(...actors.riders.map(r=>({...r,origin})));
    restaurants.push(...actors.restaurants);
    customers.push(...actors.customers);
  }
  const ready=new Map(),accepted=new Map(),finished=new Set(),active=new Map();
  const streams=[],sse=[],observed=[];
  let pings=0,peak=0,duplicates=0,violations=0,done=false,submission=0,completion=0,streamError;
  const start=Date.now(),elapsed=()=>Date.now()-start;
  async function drive(a,i) {
    const jobs=[];
    active.set(a.id,0);
    let nextPing=i*4;
    await sleep(nextPing);
    while(!done && finished.size<n && elapsed()<seconds*1000+90000) {
      if(elapsed()>=nextPing) {
        nextPing+=5000;
        const spread=scenario==='dense'?.000001:.000035;
        await c.ping(a,{lat:a.origin.lat+i*spread+elapsed()/1e8,lng:a.origin.lng+Math.sin(i+elapsed()/15000)*.0008});
        pings++;
      }
      while(jobs.length && jobs[0].due<=elapsed()) {
        const {id}=jobs.shift();
        const delivery=await c.set(id,a,'DELIVERED');
        assert.equal(delivery.rider_id,a.id);
        active.set(a.id,active.get(a.id)-1);
        finished.add(id);
        completion=elapsed();
      }
      for(const p of await c.offers(a)) {
        const o=await c.accept(a,p);
        if(accepted.has(o.id)) duplicates++;
        assert.equal(o.rider_id,a.id);
        accepted.set(o.id,a);
        active.set(a.id,active.get(a.id)+1);
        peak=Math.max(peak,active.get(a.id));
        if(active.get(a.id)>a.capacity) violations++;
        observed.push([o.id,p.expires_ms-30000]);
        await c.set(o.id,a,'PICKED_UP');
        jobs.push({id:o.id,due:elapsed()+2000});
      }
      await sleep(Math.max(0,Math.min(800,nextPing-elapsed())));
    }
  }
  try {
    const submit=pool(Array.from({length:n},(_,i)=>i),12,async i=>{
      await sleep(Math.max(0,i*seconds*1000/n-elapsed()));
      const a=customers[i%customers.length],s=restaurants[i%restaurants.length];
      const o=await c.create(a,s,undefined,groups>1?{delivery_location:{lat:near.lat+.012,lng:near.lng+(i%5)*.22+.012}}:{});
      if(c.base && i<25) streams.push(watch(c,o,a,sse).catch(err=>{streamError=err;}));
      await c.pay(o);
      await c.set(o.id,s,'ACCEPTED');
      const row=await c.set(o.id,s,'READY');
      ready.set(o.id,Date.parse(row.updated_at));
      submission=elapsed();
    });
    await Promise.all([submit,...riders.map(drive)]);
    await Promise.all(streams);
    if(streamError) throw streamError;
    for(const size of [ready.size,accepted.size,finished.size]) assert.equal(size,n);
    assert.equal(duplicates+violations,0);
    await pool([...accepted.entries()],12,async ([id,a])=>{
      const o=await c.get({id},a);
      assert.equal(o.status,'DELIVERED');
      assert.equal(o.rider_id,a.id);
    });
    const {http_429,http_5xx,creation,ping}=c.metricsHTTP;
    return {scenario,riders:count,orders:n,pings,submission_ms:submission,within_window:submission<=seconds*1000,
      completion_ms:completion,delivered:finished.size,peak_load:peak,duplicates,capacity_violations:violations,
      http_429,http_5xx,creation_ms:distribution(creation),location_ms:distribution(ping),
      streams:streams.length,sse_ms:distribution(sse),observed_offer_ms:distribution(observed.map(([id,ms])=>ms-ready.get(id)))};
  } finally { done=true; }
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href)
  console.log(JSON.stringify(await simulate(client(),...process.argv.slice(2).map(Number)),null,2));
