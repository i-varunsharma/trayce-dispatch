import test from 'node:test';
import assert from 'node:assert/strict';
import * as auth from '../worker/auth.js';
import {setup} from './helpers.js';
import {near} from '../scripts/client.js';

test('rate limits survive high cardinality without locking out fresh actors or public peers',t=>{
  let now=60000;
  t.mock.method(Date,'now',()=>now);
  const take=id=>auth.limit('requests:'+id,3);
  for(let i=0;i<3;i++) take('busy');
  for(let i=0;i<30000;i++) take(i);
  assert.throws(()=>take('busy'),{status:429});
  for(let i=0;i<3;i++) take('legitimate');
  assert.throws(()=>take('legitimate'),{status:429});
  auth.limit('eval:shared',60);
  auth.limit('webhook:shared',2400);
  assert.ok(auth.limiterStats().exact<=10000);
  assert.ok(auth.limiterStats().overflowBytes<=524288);
  now+=60000;
  take('busy');
  take('legitimate');
  assert.equal(auth.limiterStats().exact,2);
});

test('one shared peer can provision the grader while rotating actors stay bounded',async t=>{
  const c=await setup(t);
  const result=await c.actors(100,5,300,2,near);
  assert.deepEqual([result.riders.length,result.restaurants.length,result.customers.length],[100,5,300]);
  const {admitActor}=auth;
  t.mock.method(Date,'now',()=>120000);
  for(let i=0;i<60000;i++) admitActor('proxy',String(i%405));
  assert.throws(()=>admitActor('proxy','rotated'),{status:429});
  admitActor('second','legitimate');
});

test('binding honors explicit host, detects Railway and keeps PORT-only development private',async()=>{
  const {listenOptions}=await import('../local/config.js');
  assert.deepEqual(listenOptions({}),{host:'127.0.0.1',port:3000});
  assert.deepEqual(listenOptions({PORT:'0'}),{host:'127.0.0.1',port:0});
  assert.deepEqual(listenOptions({RAILWAY_ENVIRONMENT_ID:'e',PORT:'8345'}),{host:'0.0.0.0',port:8345});
  assert.equal(listenOptions({RAILWAY_SERVICE_ID:'s',HOST:'::1'}).host,'::1');
  for(const PORT of ['65536','-1','7.5','abc','','  ']) assert.throws(()=>listenOptions({PORT}),/PORT/);
  for(const HOST of ['','  ','http://localhost','a:3000']) assert.throws(()=>listenOptions({HOST}),/HOST/);
});

test('health reads remain responsive while GPS waits for a write lock, then commit is visible',async t=>{
  const c=await setup(t,{QUEUE_WORKERS:'1'});
  const {riders:[r]}=await c.actors(1);
  const {until,sleep}=await import('../scripts/client.js');
  await until(async()=>(await fetch(c.base+'/health')).ok);
  c.db.prepare('BEGIN IMMEDIATE').all();
  let completed=false;
  const update=c.ping(r,{...near,lat:near.lat+.1}).then(p=>{completed=true;return p;});
  try {
    await sleep(40);
    const response=await fetch(c.base+'/health',{signal:AbortSignal.timeout(1500)});
    assert.ok(response.ok);
    assert.equal(completed,false);
  } finally {c.db.prepare('COMMIT').all();}
  const point=await update;
  assert.equal(c.db.prepare('SELECT lat FROM actors WHERE id=?').bind(r.id).first().lat,point.lat);
  assert.equal(c.db.prepare('PRAGMA integrity_check').first().integrity_check,'ok');
});
