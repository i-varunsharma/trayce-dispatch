import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import http from 'node:http';
import {once} from 'node:events';
import {connect} from '../../database/db.js';
import {setup} from './helpers.js';
import {readBody} from '../api/common.js';

test('missing or reused signing keys and invalid worker settings fail before opening DB',()=>{
  const key=randomUUID();
  for(const env of [{JWT_SECRET:key},{WEBHOOK_SECRET:key},{JWT_SECRET:key,WEBHOOK_SECRET:key},
    {JWT_SECRET:key,WEBHOOK_SECRET:randomUUID(),QUEUE_WORKERS:'invalid'}]) {
    const result=spawnSync(process.execPath,['backend/server.js'],{
      env:{...env,DB_FILE:':memory:',PORT:'0'},timeout:3000,encoding:'utf8'});
    assert.equal(result.status,1);
    assert.doesNotMatch(result.stderr,/Cannot find module/);
    assert.ok(!result.stderr.includes(key));
  }
});

for(const v of [3,4]) test('v'+v+' history survives upgrade and repeat startup',t=>{
  const dir=mkdtempSync(join(tmpdir(),'trayce-ops-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file=join(dir,'test.db');
  const old=new DatabaseSync(file);
  old.exec('CREATE TABLE migrations(name TEXT PRIMARY KEY)');
  for(const name of ['0001_tables.sql','0002_payment_reconciliation.sql','0003_order_events.sql','0004_dispatch_indexes.sql'].slice(0,v)) {
    old.exec(readFileSync(new URL('../../database/migrations/'+name,import.meta.url),'utf8'));
    old.prepare('INSERT INTO migrations VALUES (?)').run(name);
  }
  old.exec(`INSERT INTO actors VALUES ('c','customer',0,0,0,1,0,0,1),('s','restaurant',0,0,0,1,0,0,1);
    INSERT INTO orders(id,customer_id,restaurant_id,idem,fingerprint,total,items,lat,lng,status,created_ms,updated_ms)
    VALUES ('o','c','s','key','x',18000,'[]',0,0,'PLACED',1,1)`);
  old.close();
  connect(file,true).close();
  const db=connect(file,true);
  try {
    assert.equal(db.prepare('PRAGMA journal_mode').first().journal_mode,'wal');
    assert.equal(db.prepare('PRAGMA foreign_keys').first().foreign_keys,1);
    assert.equal(db.prepare('SELECT count(*) n FROM migrations').first().n,10);
    assert.equal(db.prepare('SELECT count(*) n FROM order_events WHERE occurred_ms=1').first().n,1);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all().results,[]);
  } finally { db.close(); }
});

test('chunked input preserves split UTF-8 and rejects a 64 KiB overflow',async()=>{
  const req=chunks=>new Request('http://localhost/',{method:'POST',duplex:'half',body:new ReadableStream({
    start(controller){ for(const c of chunks) controller.enqueue(c); controller.close(); }
  })});
  const bytes=new TextEncoder().encode('₹180');
  assert.deepEqual(await readBody(req([bytes.slice(0,1),bytes.slice(1,3),bytes.slice(3)])),bytes);
  await assert.rejects(readBody(req([new Uint8Array(65536),bytes])),{status:413});
});

test('unbuffered reverse proxy forwards live SSE through terminal closure',async t=>{
  const c=await setup(t);
  const {customers:[a],restaurants:[s]}=await c.actors(0);
  const o=await c.create(a,s);
  const proxy=http.createServer((req,res)=>{
    const upstream=http.get(c.base+req.url,{headers:req.headers},r=>{
      res.writeHead(r.statusCode,r.headers);
      r.pipe(res);
    });
    res.once('close',()=>upstream.destroy());
  });
  proxy.listen(0,'127.0.0.1');
  await once(proxy,'listening');
  try {
    const url='http://127.0.0.1:'+proxy.address().port+'/api/orders/'+o.id+'/track';
    const response=await fetch(url,{headers:{authorization:'Bearer '+a.token},signal:AbortSignal.timeout(5000)});
    assert.equal(response.headers.get('x-accel-buffering'),'no');
    const reader=response.body.pipeThrough(new TextDecoderStream()).getReader();
    assert.match((await reader.read()).value,/PLACED/);
    await c.set(o.id,a,'CANCELLED');
    assert.match((await reader.read()).value,/CANCELLED/);
    assert.ok((await reader.read()).done);
  } finally { proxy.close(); proxy.closeAllConnections(); }
});

test('CI checks the backend and the frontend, from clean installs',()=>{
  const read=path=>readFileSync(new URL('../../'+path,import.meta.url),'utf8');
  // "  test:" and "  frontend:" are the two jobs. Each runs on its own machine.
  const jobs=Object.fromEntries(read('.github/workflows/ci.yml').split(/^ {2}(?=\w+:$)/m).slice(1).map(job=>[job.split(':')[0],job]));
  assert.deepEqual(Object.keys(jobs),['test','frontend']);
  for(const job of Object.values(jobs)) assert.match(job,/- run: npm ci --ignore-scripts\n/);
  assert.match(jobs.test,/- run: npm test\n/);
  assert.match(jobs.frontend,/working-directory: frontend\n[^]*- run: npm run check\n/);
  const {check}=JSON.parse(read('frontend/package.json')).scripts;
  for(const step of ['typecheck','lint','test','build']) assert.match(check,new RegExp(`npm (run )?${step}\\b`));
});
