import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {setup} from '../../backend/tests/helpers.js';
import app from '../../backend/api/index.js';
import {ask} from '../support.js';
import {selectTool} from '../gemini.js';

const choice=(name,args={})=>Response.json({candidates:[{content:{parts:[{functionCall:{name,args}}]}}]});
test('authorized Gemini selects actual tools, sees no order details and reads committed changes',async t=>{
  const c=await setup(t,{QUEUE_WORKERS:'0'});
  const {restaurants:[s],customers:[a,b],riders:[r]}=await c.actors(1,1,2);
  const o=await c.create(a,s);
  const env={...c.env,DB:c.db,GEMINI_API_KEY:randomUUID(),GEMINI_MODEL:'test-model'};
  const query=actor=>app.fetch(new Request(c.base+'/api/support/ask',{method:'POST',
    headers:actor?{authorization:'Bearer '+actor.token}:{},
    body:JSON.stringify({order_id:o.id,question:'Order history 28.6 77.2 FakeName@example.org '+o.id})}),env);
  const outbound=[];
  t.mock.method(globalThis,'fetch',async(url,opts)=>{
    outbound.push({url,body:JSON.parse(opts.body)});
    c.db.prepare("UPDATE orders SET status='CANCELLED' WHERE id=?").bind(o.id).all();
    return choice('get_order_history');
  });
  for(const actor of [null,b,r]) assert.equal((await query(actor)).status,actor?403:401);
  assert.equal(outbound.length,0);
  const result=await (await query(a)).json();
  assert.equal(outbound.length,1);
  assert.match(outbound[0].url,/test-model:generateContent$/);
  assert.equal(outbound[0].body.contents[0].parts[0].text,'order history');
  assert.equal(result.source,'gemini');
  assert.equal(result.status,'CANCELLED');
  assert.match(result.answer,/ORDER_CANCELLED, ORDER_PLACED/);
  assert.equal(result.tool_calls[1],'get_order_history');
});

test('no letters from an order ID reach Gemini',async t=>{
  // The group 12aa holds the letters aa, which the word list accepts as Hinglish.
  const id='3f2b1c4d-12aa-4c5e-8f90-1234567890ab';
  const sent=[];
  t.mock.method(globalThis,'fetch',async(_,opts)=>{
    sent.push(JSON.parse(opts.body).contents[0].parts[0].text);
    return choice('get_order_history');
  });
  const env={GEMINI_API_KEY:randomUUID()};
  assert.equal(await selectTool(env,'Order history '+id),'get_order_history');
  assert.equal(await selectTool(env,id),null);
  assert.deepEqual(sent,['order history']);
});

test('failed, unsafe, malformed and empty Gemini replies all use local evidence',async t=>{
  const c=await setup(t);
  const {restaurants:[s],customers:[a]}=await c.actors(0);
  const o=await c.create(a,s);
  const query=()=>ask(c.db,{role:'customer',sub:a.id},{order_id:o.id,question:'Why is it late?'},{GEMINI_API_KEY:randomUUID()});
  let reply;
  const provider=t.mock.method(globalThis,'fetch',async()=>reply());
  for(reply of [()=>{throw Error('offline');},()=>{throw new DOMException('deadline','TimeoutError');},
    ()=>new Response(null,{status:429}),()=>new Response(null,{status:503}),()=>new Response('{'),
    ()=>Response.json({candidates:[]}),()=>choice('change_status'),()=>choice('constructor'),
    ()=>choice('get_tracking',{order_id:'foreign'}),()=>choice('get_order',[]),
    ()=>Response.json({candidates:[{content:{parts:[{text:'DELIVERED'}]}}]})]) {
    const result=await query();
    assert.equal(result.source,'local');
    assert.equal(result.intent,'delay');
    assert.equal(result.status,'PLACED');
    assert.equal(result.eta_seconds,null);
    assert.equal(result.verified_root_cause,null);
    assert.ok(!result.answer.includes('DELIVERED'));
  }
  assert.equal(provider.mock.callCount(),11);
  for(const name of ['get_order','get_tracking','get_delay_evidence']) {
    reply=()=>choice(name);
    const result=await query();
    assert.equal(result.source,'gemini');
    assert.equal(result.tool_calls.filter(x=>x===name).length,1);
  }
});

test('Hindi and Hinglish fallback understands delay and tracking, DB errors stay controlled',async t=>{
  const c=await setup(t);
  const {restaurants:[s],customers:[a]}=await c.actors(0);
  const o=await c.create(a,s);
  for(const [question,intent] of [['मेरा ऑर्डर कहाँ है','location'],['इतनी देर क्यों हो रही है','delay'],
    ['mera order kahan hai','location'],['late kyu hai','delay']]) {
    const result=await c.request('support/ask',a,{order_id:o.id,question});
    assert.equal(result.source,'local');
    assert.equal(result.intent,intent);
    assert.match(result.answer,/PLACED/);
  }
  await assert.rejects(ask({prepare(){throw Error('private error');}},{role:'customer',sub:a.id},
    {order_id:o.id,question:'status'}),{status:503,code:'SUPPORT_UNAVAILABLE'});
});
