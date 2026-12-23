import {createHmac,randomUUID} from 'node:crypto';
export const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
export const near={lat:28.6139,lng:77.209};
export function client(base=process.env.BASE_URL||'http://127.0.0.1:'+(process.env.PORT||3000),secret=process.env.WEBHOOK_SECRET) {
  const metrics={http_429:0,http_5xx:0,creation:[],ping:[]};
  const request=async(path,a,body,headers={},method=body===undefined?'GET':'POST')=>{
    const start=performance.now();
    const r=await fetch(base+'/api/'+path,{method,headers:{'Content-Type':'application/json',
      ...(a?{Authorization:'Bearer '+a.token}:{}),...headers},
      body:typeof body==='string'?body:JSON.stringify(body),signal:AbortSignal.timeout(12000)});
    const text=await r.text();
    if(r.status===429) metrics.http_429++;
    if(r.status>=500) metrics.http_5xx++;
    if(path==='orders') metrics.creation.push(performance.now()-start);
    if(path.endsWith('/location')) metrics.ping.push(performance.now()-start);
    let data;
    try { data=JSON.parse(text); } catch { throw Error(path+' returned HTTP '+r.status+' without JSON'); }
    if(!r.ok) throw Object.assign(Error(path+' '+r.status+' '+data.error?.code+' '+data.error?.message),{status:r.status,data});
    return data;
  };
  const create=(a,s,key=randomUUID(),body={})=>request('orders',a,{restaurant_id:s.id,total:180,
    delivery_location:{lat:near.lat+.012,lng:near.lng+.012},...body},{'Idempotency-Key':key});
  const pay=(o,event=randomUUID(),t=Math.floor(Date.now()/1000),useSecret=secret,alter=false)=>{
    if(!useSecret) throw Error('Set WEBHOOK_SECRET to the test environment value');
    const raw=JSON.stringify({id:event,type:'payment.succeeded',data:{order_id:o.id,amount:o.total}},null,2);
    const sig=createHmac('sha256',useSecret).update(t+'.'+raw).digest('hex');
    return request('payments/webhook',null,alter?raw+' ':raw,{'X-Signature':`t=${t},v1=${sig}`});
  };
  const set=(id,a,status)=>request('orders/'+id+'/status',a,{status});
  async function ready(a,s) {
    const o=await create(a,s);
    await pay(o);
    await set(o.id,s,'ACCEPTED');
    return set(o.id,s,'READY');
  }
  return {metricsHTTP:metrics,request,create,pay,set,ready,
    actors:(riders=2,restaurants=1,customers=1,rider_capacity=2,location=near)=>request('eval/actors',null,{riders,restaurants,customers,rider_capacity,near:location}),
    get:(o,a)=>request('orders/'+o.id,a),
    ping:(a,p=near)=>request('riders/'+a.id+'/location',a,p),
    offers:async a=>(await request('riders/'+a.id+'/offers',a)).offers,
    accept:(a,p)=>request('riders/'+a.id+'/offers/'+p.offer_id+'/accept',a,{})};
}
export async function until(fn,ms=6000) {
  const end=Date.now()+ms;
  do {
    const value=await fn();
    if(value) return value;
    await sleep(80);
  } while(Date.now()<end);
  throw Error('Timed out waiting for condition');
}
