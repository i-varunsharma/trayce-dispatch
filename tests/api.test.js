import test from 'node:test';
import assert from 'node:assert/strict';
import {setup} from './helpers.js';
import {issue} from '../worker/auth.js';
import {until,near} from '../scripts/client.js';

test('auth, role boundaries, signatures over raw bytes, retries and cancellation',async t=>{
  const c=await setup(t);
  const {riders:[r],restaurants:[s,s2],customers:[a,b]}=await c.actors(1,2,2);
  await assert.rejects(c.request('orders',null,{}),{status:401});
  await assert.rejects(c.create(s,s),{status:403});
  await assert.rejects(c.request('orders',a,{}),{status:400});
  await assert.rejects(c.ping(r,{lat:100,lng:0}),{status:400});
  await assert.rejects(c.create(a,s,'x',{total:19,items:[{name:'food',price:20}]}),{status:400});
  const results=await Promise.all(Array.from({length:20},()=>c.create(a,s,'retry')));
  assert.equal(new Set(results.map(o=>o.id)).size,1);
  const [o]=results;
  assert.notEqual((await c.create(b,s,'retry')).id,o.id);
  await assert.rejects(c.create(a,s,'retry',{total:10}),{status:409});
  await assert.rejects(c.get(o,b),{status:403});
  await assert.rejects(c.get(o,{token:a.token.slice(0,-3)+'bad'}),{status:401});
  await assert.rejects(c.set(o.id,s2,'ACCEPTED'),{status:403});
  await assert.rejects(c.set(o.id,s,'READY'),{status:409});
  await assert.rejects(c.set(o.id,s,'ACCEPTED'),{status:409});
  await assert.rejects(c.pay(o,'bad',undefined,'wrong'),{status:401});
  await assert.rejects(c.pay(o,'bad',undefined,undefined,true),{status:401});
  await assert.rejects(c.pay(o,'old',1),{status:401});
  await assert.rejects(c.pay({...o,total:181}),{status:422});
  assert.equal((await c.get(o,a)).paid,false);
  const retries=await Promise.allSettled(Array.from({length:8},()=>c.pay(o,'once')));
  assert.equal(retries.filter(r=>r.status==='fulfilled').length,1);
  await assert.rejects(c.pay(o,'once'),{status:409});
  await assert.rejects(c.pay(await c.create(b,s),'once'),{status:409});
  await c.set(o.id,s,'ACCEPTED');
  await c.set(o.id,a,'CANCELLED');
  await assert.rejects(c.set(o.id,s,'READY'),{status:409});
  const admin={token:await issue(c.env.JWT_SECRET,'ops','admin')};
  assert.ok((await c.request('admin/delays',admin)).orders.length);
  await assert.rejects(c.request('admin/delays',a),{status:403});
  const doc=await (await fetch(c.base+'/openapi.json')).json();
  assert.ok(doc.paths['/api/orders/{id}/track']);
});

test('SSE, support tools and real status updates',async t=>{
  const c=await setup(t);
  const {riders:[r],restaurants:[s],customers:[a,b]}=await c.actors(1,1,2);
  const o=await c.ready(a,s);
  const path=c.base+'/api/orders/'+o.id+'/track';
  const track=actor=>fetch(path,{headers:{authorization:'Bearer '+actor.token},signal:AbortSignal.timeout(10000)});
  assert.equal((await track(b)).status,403);
  const stream=await track(a);
  assert.match(stream.headers.get('content-type'),/event-stream/);
  const reader=stream.body.pipeThrough(new TextDecoderStream()).getReader();
  let pending='';
  async function event() {
    while (!pending.includes('\n\n')) {
      const {value,done}=await reader.read();
      assert.equal(done,false);
      pending+=value;
    }
    const idx=pending.indexOf('\n\n');
    const raw=pending.slice(0,idx);
    pending=pending.slice(idx+2);
    return JSON.parse(raw.split('data: ')[1]);
  }
  assert.equal((await event()).status,'READY');
  const p=await until(async()=>(await c.offers(r))[0]);
  await c.accept(r,p);
  assert.equal((await event()).rider_id,r.id);
  await c.set(o.id,r,'PICKED_UP');
  const before=await event();
  assert.equal(before.status,'PICKED_UP');
  await c.ping(r,{lat:near.lat+.011,lng:near.lng+.011});
  const after=await event();
  assert.ok(after.eta_seconds<before.eta_seconds);
  const ask=(actor,question)=>c.request('support/ask',actor,{order_id:o.id,question});
  await assert.rejects(ask(b,'where is my order?'),{status:403});
  const support=await ask(a,'why is it late?');
  assert.equal(support.intent,'delay');
  assert.equal(support.status,'PICKED_UP');
  assert.equal(support.delay_reason,'IN_TRANSIT');
  assert.ok(support.tool_calls.includes('get_order'));
  assert.equal((await ask(a,'where is my order?')).intent,'location');
  await c.set(o.id,r,'DELIVERED');
  assert.equal((await event()).status,'DELIVERED');
  assert.ok((await reader.read()).done);
  await assert.rejects(c.set(o.id,r,'DELIVERED'),{status:409});
});

test('eval is off by default and malformed input follows the error schema',async t=>{
  const c=await setup(t,{EVAL_ENABLED:'false'});
  await assert.rejects(c.actors(),{status:404});
  const res=await fetch(c.base+'/api/orders',{method:'POST'});
  assert.equal((await res.json()).error.code,'UNAUTHORIZED');
});
