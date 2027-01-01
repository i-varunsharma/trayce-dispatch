import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {setTimeout as sleep} from 'node:timers/promises';
import {setup} from '../../backend/tests/helpers.js';
import {ask} from '../support.js';
import {selectTool} from '../gemini.js';

const env={GEMINI_API_KEY:randomUUID()};
const chosen=name=>Response.json({candidates:[{content:{parts:[{functionCall:{name,args:{}}}]}}]});
test('a genuine three-second wait fits the default provider budget',async t=>{
  t.mock.method(globalThis,'fetch',async(_,opts)=>{
    await sleep(3000,undefined,{signal:opts.signal});
    return chosen('get_tracking');
  });
  assert.equal(await selectTool(env,'where is my order'),'get_tracking');
});
test('timeout fallback and a single transient retry share the whole deadline',async t=>{
  const c=await setup(t,{QUEUE_WORKERS:'0'});
  const {customers:[a],restaurants:[s]}=await c.actors(0);
  const o=await c.ready(a,s);
  const query=settings=>ask(c.db,{role:'customer',sub:a.id},{order_id:o.id,question:'why is it late?'},{...env,...settings});
  const provider=t.mock.method(globalThis,'fetch',async(_,opts)=>{
    await sleep(400,undefined,{signal:opts.signal});
    return chosen('get_tracking');
  });
  const fallback=await query({GEMINI_TIMEOUT_MS:'100'});
  assert.equal(fallback.source,'local');
  assert.equal(fallback.eta_seconds,null);
  assert.equal(provider.mock.callCount(),1);
  let calls=0;
  provider.mock.mockImplementation(async()=>++calls===1?new Response(null,{status:502}):chosen('get_delay_evidence'));
  const retry=await query({});
  assert.equal(calls,2);
  assert.equal(retry.source,'gemini');
  assert.deepEqual(retry.tool_calls,['get_order','get_delay_evidence']);
  for(const [status,expected] of [[401,1],[403,1],[429,1],[504,2]]) {
    calls=0;
    provider.mock.mockImplementation(async()=>{calls++;return new Response(null,{status});});
    assert.equal((await query({})).source,'local');
    assert.equal(calls,expected);
  }
});

test('localized delay evidence omits operational enums and reports only executed tools',async t=>{
  const c=await setup(t,{QUEUE_WORKERS:'0',DELAY_DISPATCH_SECONDS:'1'});
  const {customers:[a],restaurants:[s]}=await c.actors(0);
  const o=await c.ready(a,s);
  await sleep(1050);
  for(const [question,phrase] of [['Why is my order late?',/food is ready/i],
    ['मेरा ऑर्डर इतनी देर क्यों हो रही है?',/खाना तैयार/],['mera order late kyu hai',/khana ready/i]]) {
    const result=await c.request('support/ask',a,{question,order_id:o.id});
    assert.equal(result.delay_category,'DISPATCH_DELAY');
    assert.match(result.answer,phrase);
    assert.doesNotMatch(result.answer,/AWAITING_|DISPATCH_DELAY|ON_TRACK|traffic|weather|shortage/);
    if(!question.startsWith('Why')) assert.doesNotMatch(result.answer,/READY/);
    assert.equal(result.verified_root_cause,null);
    assert.equal(result.selected_tool,'get_delay_evidence');
    assert.deepEqual(result.tool_calls,['get_order','get_delay_evidence']);
  }
});
