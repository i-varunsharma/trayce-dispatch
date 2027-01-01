import test from 'node:test';
import assert from 'node:assert/strict';
import {setup} from './helpers.js';
import {client} from '../scripts/client.js';
import {simulate} from '../scripts/simulate.js';

// The event name rule from the SSE specification. A frame without an event
// field is dispatched as "message", which is what EventSource.onmessage gets.
function dispatched(frame) {
  let type='message';
  const data=[];
  for(const line of frame.split('\n')) {
    if(line.startsWith('event:')) type=line.slice(6).trim()||'message';
    if(line.startsWith('data:')) data.push(line.slice(5).replace(/^ /,''));
  }
  return data.length?{type,data:data.join('\n')}:null;
}

test('tracking frames reach clients that only use onmessage',async t=>{
  const c=await setup(t,{QUEUE_WORKERS:'0'});
  const {restaurants:[s],customers:[a]}=await c.actors(0);
  const o=await c.create(a,s);
  await c.set(o.id,a,'CANCELLED');
  const response=await fetch(c.base+'/api/orders/'+o.id+'/track',{
    headers:{authorization:'Bearer '+a.token},signal:AbortSignal.timeout(5000)});
  const events=(await response.text()).split('\n\n').map(dispatched).filter(Boolean);
  assert.deepEqual(events.map(e=>e.type),['message']);
  assert.equal(JSON.parse(events[0].data).status,'CANCELLED');
});

test('the simulator still follows every tracked order to delivery',async t=>{
  const c=await setup(t,{QUEUE_WORKERS:'1'});
  const result=await simulate({...client(c.base,c.env.WEBHOOK_SECRET),base:c.base},3,3,1);
  assert.equal(result.delivered,3);
  assert.equal(result.streams,3);
  assert.ok(result.sse_ms.n>0);
});
