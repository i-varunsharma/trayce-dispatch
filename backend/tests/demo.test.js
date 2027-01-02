import test,{describe} from 'node:test';
import assert from 'node:assert/strict';
import {fork} from 'node:child_process';
import {existsSync,mkdirSync,mkdtempSync,readdirSync,readFileSync,realpathSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {once} from 'node:events';
import {request} from 'node:http';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {createRunner} from '../demo/runner.js';
import {actor,nextStep} from '../demo/plan.js';
import {connect} from '../../database/db.js';
import {NOW,sql} from '../api/common.js';
import {sleep,until} from '../scripts/client.js';

const JOURNEY=['PLACED','ACCEPTED','READY','PICKED_UP','DELIVERED'];
const alive=pid=>{ try { process.kill(pid,0); return true; } catch { return false; } };

async function gateway(t,options={}) {
  const runner=createRunner({pace:20,...options});
  t.after(()=>runner.close());
  const base='http://127.0.0.1:'+await runner.listen()+'/live-demo';
  const send=async(method,path,key,body)=>{
    const r=await fetch(base+path,{method,headers:key?{authorization:'Bearer '+key}:{},
      ...(body===undefined?{}:{body:JSON.stringify(body)}),signal:AbortSignal.timeout(15000)});
    const text=await r.text();
    return {status:r.status,text,data:text?JSON.parse(text):null};
  };
  const start=async(input={})=>{
    const {status,data,text}=await send('POST','/sessions',null,input);
    assert.equal(status,201,text);
    const {key}=data;
    const session=[...runner.sessions.values()].at(-1);
    return {key,data,text,session,
      view:async()=>(await send('GET','/session',key)).data,
      act:(action,payload)=>send('POST','/session/actions',key,{action,...payload}),
      steer:(role,assist=true)=>send('POST','/session/control',key,{role,assist}),
      ask:(order_id,question)=>send('POST','/api/support/ask',key,{order_id,question}),
      track:(id,signal=AbortSignal.timeout(20000))=>fetch(base+'/api/orders/'+id+'/track',
        {headers:{authorization:'Bearer '+key},signal})};
  };
  return {runner,base,send,start};
}
/**
 * Snapshots from the backend's own stream, until it closes. `watching` runs once, after
 * the first snapshot arrives. A test that holds the sample still until then sees every
 * later step, however slow the computer is.
 */
async function follow(response,watching) {
  const decoder=new TextDecoder(),seen=[];
  let buffer='';
  for await(const chunk of response.body) {
    buffer+=decoder.decode(chunk,{stream:true});
    const frames=buffer.split('\n\n');
    buffer=frames.pop();
    for(const f of frames) if(f.startsWith('data: ')) seen.push(JSON.parse(f.slice(6)));
    if(watching && seen.length) {
      const start=watching;
      watching=null;
      await start(seen[0]);
    }
  }
  return seen;
}
const placed=c=>until(async()=>{ const v=await c.view(); return v.order_id && v; });
/** The visitor clicks through every role. Nothing is automatic. */
async function toOffer(c) {
  await c.steer('customer',false);
  await c.act('place');
  await c.act('pay');
  await c.steer('restaurant',false);
  await c.act('accept');
  assert.equal((await c.act('ready')).status,200);
  await c.steer('rider',false);
  return until(async()=>{ const v=await c.view(); return v.offers.some(o=>o.state==='PENDING') && v; });
}

test('the plan never skips dispatch and keeps assignment apart from status',()=>{
  const ready={status:'READY',paid:true,rider_id:null};
  assert.deepEqual(nextStep(ready,null),{role:'dispatch',action:null});
  assert.equal(nextStep(ready,{id:'o'}).action,'accept_offer');
  assert.equal(nextStep({...ready,rider_id:'r'},null).action,'pickup');
  assert.equal(nextStep({status:'DELIVERED'},null),null);
  const step={role:'restaurant',action:'accept'};
  assert.equal(actor(step,{role:null,assist:true}),'auto');
  assert.equal(actor(step,{role:'restaurant',assist:true}),'you');
  assert.equal(actor(step,{role:'rider',assist:true}),'auto');
  assert.equal(actor(step,{role:'rider',assist:false}),'nobody');
});

describe('live demo runner',{concurrency:true},()=>{
  test('two samples run to delivery on the real backend and cannot reach each other',async t=>{
    const g=await gateway(t);
    const [a,b]=[await g.start({role:'customer',assist:false}),await g.start({role:'operations',assist:false})];
    assert.notEqual(a.session.pid,b.session.pid);
    assert.notEqual(a.session.file,b.session.file);
    const id=(await a.act('place')).data.order_id;
    // Nothing is automatic yet. Automation takes over only once the stream is open.
    const seen=await follow(await a.track(id),()=>a.steer(null));
    assert.deepEqual([...new Set(seen.map(s=>s.status))],JOURNEY);
    assert.ok(seen.every(s=>s.id===id && s.total===180));
    assert.ok(seen.some(s=>s.status==='READY' && s.rider_id===null),'waits for dispatch');
    assert.ok(new Set(seen.filter(s=>s.status==='PICKED_UP').map(s=>JSON.stringify(s.rider_location))).size>2);
    const done=await a.view();
    assert.deepEqual(done.events.map(e=>e.type),['ORDER_PLACED','PAYMENT_CONFIRMED','RESTAURANT_ACCEPTED',
      'FOOD_READY','OFFER_CREATED','RIDER_ASSIGNED','ORDER_PICKED_UP','ORDER_DELIVERED']);
    assert.equal(done.next,null);

    // The other sample never moved, and neither key opens the other's order.
    assert.equal((await b.view()).order_id,null);
    await b.steer('customer',false);
    const other=(await b.act('place')).data.order_id;
    assert.equal((await b.track(id)).status,404);
    assert.equal((await a.track(other)).status,404);
    assert.equal((await b.ask(id,'Where is my order?')).status,404);
    assert.equal((await a.ask(id,'Where is my order?')).data.status,'DELIVERED');
    assert.equal((await b.view()).status,'PLACED');
  });

  test('no actor token or secret reaches the visitor, and privileged routes do not exist',async t=>{
    const g=await gateway(t);
    const c=await g.start({role:'customer',assist:false});
    const place=await c.act('place');
    const {customer,shop,riders}=c.session;
    for(const {token} of [customer,shop,...riders]) for(const text of [c.text,place.text]) assert.ok(!text.includes(token));
    assert.ok(!/eyJ|secret/i.test(c.text+place.text));
    const id=place.data.order_id;
    for(const [method,path] of [['POST','/api/eval/actors'],['POST','/api/payments/webhook'],['GET','/api/admin/delays'],
      ['POST','/api/orders'],['GET','/api/orders/'+id],['POST','/api/orders/'+id+'/status'],['GET','/docs']])
      assert.equal((await g.send(method,path,c.key,method==='POST'?{}:undefined)).status,404,path);
    assert.equal((await g.send('GET','/session',null)).status,401);
    assert.equal((await g.send('GET','/session','A'.repeat(43))).status,401);
  });

  test('other websites and rebound host names are refused',async t=>{
    const g=await gateway(t);
    const status=headers=>new Promise((resolve,reject)=>request(g.base+'/health',{headers},r=>{
      r.resume();
      resolve(r.statusCode);
    }).on('error',reject).end());
    assert.equal(await status({}),200);
    assert.equal(await status({origin:'http://127.0.0.1:5173'}),200);
    assert.equal(await status({origin:'https://example.com'}),403);
    assert.equal(await status({origin:'null'}),403);
    assert.equal(await status({host:'example.com'}),403);
  });

  test('backend rules decide every manual step, and repeated clicks act once',async t=>{
    const g=await gateway(t);
    const c=await g.start({role:'customer',assist:false});
    assert.equal((await c.act('accept')).data.error.code,'WRONG_ROLE');
    const clicks=await Promise.all([c.act('place'),c.act('place'),c.act('place')]);
    assert.equal(new Set(clicks.map(r=>r.data.order_id)).size,1);
    await c.steer('restaurant',false);
    assert.equal((await c.act('accept')).data.error.code,'PAYMENT_REQUIRED');
    await sleep(400);
    assert.equal((await c.view()).paid,false,'automation stays out while assist is off');
    await c.steer('customer',false);
    const pays=await Promise.all([c.act('pay'),c.act('pay')]);
    assert.deepEqual(pays.map(r=>r.status).sort(),[200,409]);
    await c.steer('restaurant',false);
    const accepts=await Promise.all([c.act('accept'),c.act('accept')]);
    assert.deepEqual(accepts.map(r=>r.status).sort(),[200,409]);
    await c.act('ready');
    await c.steer('rider',false);
    assert.equal((await c.act('pickup')).data.error.code,'NO_RIDER');
    const {offers:[offer]}=await until(async()=>{ const v=await c.view(); return v.offers.length && v; });
    const taken=await Promise.all([c.act('accept_offer',{offer_id:offer.id}),c.act('accept_offer',{offer_id:offer.id})]);
    assert.deepEqual(taken.map(r=>r.status).sort(),[200,409]);
    assert.equal((await c.act('pickup')).data.status,'PICKED_UP');
    const {data}=await c.act('deliver');
    assert.equal(data.status,'DELIVERED');
    assert.equal(data.events.filter(e=>e.type==='RIDER_ASSIGNED').length,1);
  });

  test('automation drives the other roles and hands over the moment a visitor takes one',async t=>{
    const g=await gateway(t);
    const c=await g.start({role:'restaurant'});
    const waiting=await until(async()=>{ const v=await c.view(); return v.next?.by==='you' && v; });
    assert.deepEqual([waiting.status,waiting.paid,waiting.next.action],['PLACED',true,'accept']);
    await sleep(500);
    assert.equal((await c.view()).status,'PLACED','the visitor owns this step');
    await c.act('accept');
    await c.steer(null);
    assert.equal((await c.act('ready')).data.error.code,'WRONG_ROLE');
    await until(async()=>(await c.view()).status==='DELIVERED',15000);
  });

  test('an expired offer moves to the other rider and the old one is refused',async t=>{
    const g=await gateway(t);
    const c=await g.start();
    const {offers:[first]}=await toOffer(c);
    // Age the offer in the disposable database instead of waiting 30 real seconds.
    const db=connect(c.session.file);
    t.after(()=>db.close());
    db.batch([sql(db,`UPDATE offers SET expires_ms=${NOW}-1 WHERE id=?`,first.id),
      sql(db,`UPDATE orders SET due_ms=${NOW} WHERE due_ms IS NOT NULL`)]);
    const {offers}=await until(async()=>{ const v=await c.view(); return v.offers.length===2 && v; });
    assert.deepEqual(offers.map(o=>o.state),['EXPIRED','PENDING']);
    assert.notEqual(offers[1].rider_id,first.rider_id);
    const late=await c.act('accept_offer',{offer_id:first.id});
    assert.deepEqual([late.status,late.data.error.code],[409,'OFFER_EXPIRED']);
    assert.equal((await c.act('accept_offer',{offer_id:offers[1].id})).data.rider_id,offers[1].rider_id);
  });

  test('a silent rider loses the order, and automation brings them back when it takes over',async t=>{
    const g=await gateway(t);
    const c=await g.start();
    const {offers:[offer]}=await toOffer(c);
    await c.act('accept_offer',{offer_id:offer.id});
    const quiet=await c.act('rider_offline',{rider_id:offer.rider_id});
    assert.equal(quiet.data.riders.find(r=>r.id===offer.rider_id).sending,false);
    const db=connect(c.session.file);
    t.after(()=>db.close());
    sql(db,`UPDATE actors SET seen_ms=${NOW}-60001 WHERE id=?`,offer.rider_id).all();
    const moved=await until(async()=>{ const v=await c.view(); return v.offers.length===2 && v; });
    assert.equal(moved.rider_id,null);
    assert.ok(moved.events.some(e=>e.type==='RIDER_ASSIGNMENT_REVOKED'));
    assert.equal(moved.riders.find(r=>r.id===offer.rider_id).online,false);
    const back=await c.steer(null);
    assert.ok(back.data.riders.every(r=>r.sending && r.online));
    await until(async()=>(await c.view()).status==='DELIVERED',15000);
  });

  test('a dropped stream reconnects to the current state of the same order',async t=>{
    const g=await gateway(t);
    // The visitor plays the rider, so the order waits at pickup until the new stream is open.
    const c=await g.start({role:'rider'});
    const {order_id:id}=await placed(c);
    const drop=new AbortController();
    const reader=(await c.track(id,drop.signal)).body.getReader();
    await reader.read();
    drop.abort();
    const {offers:[offer]}=await until(async()=>{ const v=await c.view(); return v.offers.length && v; },15000);
    await c.act('accept_offer',{offer_id:offer.id});
    assert.equal((await c.act('pickup')).data.status,'PICKED_UP');
    const seen=await follow(await c.track(id),()=>c.steer(null));
    assert.equal(seen[0].status,'PICKED_UP');
    assert.equal(seen.at(-1).status,'DELIVERED');
    assert.ok(seen.every(s=>s.id===id));
  });

  test('a failed start says so, leaves nothing behind and does not use up a slot',async t=>{
    const g=await gateway(t,{maxSessions:1,backend:new URL('./missing.js',import.meta.url)});
    for(let i=0;i<2;i++) {
      const {status,data}=await g.send('POST','/sessions',null,{});
      assert.deepEqual([status,data.error.code],[503,'DEMO_START_FAILED']);
    }
    assert.equal(g.runner.sessions.size,0);
  });

  test('slots are limited, freed by a restart, and a sample ends with its data deleted',async t=>{
    const g=await gateway(t,{maxSessions:2});
    const results=await Promise.all([1,2,3].map(()=>g.send('POST','/sessions',null,{})));
    assert.deepEqual(results.map(r=>r.status).sort(),[201,201,503]);
    assert.equal(results.find(r=>r.status===503).data.error.code,'DEMO_BUSY');
    const key=results.find(r=>r.status===201).data.key;
    const files=[...g.runner.sessions.values()].map(s=>({file:s.file,pid:s.pid}));
    assert.ok(files.every(({file})=>existsSync(file)));
    assert.equal((await g.send('DELETE','/session',key)).status,204);
    const gone=await g.send('GET','/session',key);
    assert.deepEqual([gone.status,gone.data.error.code],[410,'DEMO_ENDED']);
    assert.equal((await g.send('POST','/sessions',null,{})).status,201);
    await g.runner.close();
    assert.ok(files.every(({file,pid})=>!existsSync(dirname(file)) && !alive(pid)));
  });

  test('unwatched, expired and abandoned samples close by themselves',async t=>{
    const idle=await gateway(t,{idleMs:400});
    const a=await idle.start({role:'operations',assist:false});
    await until(()=>idle.runner.sessions.size===0);
    assert.match((await a.view()).error.message,/nobody was watching/);
    const short=await gateway(t,{ttlMs:700});
    const b=await short.start();
    const {order_id:id}=await placed(b);
    const stream=await b.track(id);
    await until(()=>short.runner.sessions.size===0);
    await assert.rejects(follow(stream));
    assert.match((await b.view()).error.message,/time limit/);
    const left=await gateway(t);
    await assert.rejects(fetch(left.base+'/sessions',{method:'POST',body:'{}',signal:AbortSignal.timeout(30)}));
    await sleep(1000);
    assert.equal(left.runner.sessions.size,0);
  });

  test('a queued view and a later lookup report the same backend failure',async t=>{
    const g=await gateway(t);
    const c=await g.start();
    // The runner already found this session. Fail it before the queued view can run.
    const view=c.session.view.bind(c.session);
    c.session.view=()=>{
      const pending=view();
      c.session.fail();
      return pending;
    };
    const queued=await g.send('GET','/session',c.key);
    const later=await g.send('GET','/session',c.key);
    for(const reply of [queued,later]) {
      assert.equal(reply.status,410);
      assert.equal(reply.data.error.code,'DEMO_ENDED');
      assert.match(reply.data.error.message,/stopped unexpectedly/);
    }
    assert.deepEqual(queued.data,later.data);
  });

  test('a crashed backend ends the sample with a reason',async t=>{
    const g=await gateway(t);
    const c=await g.start();
    process.kill(c.session.pid,'SIGKILL');
    const answer=await until(async()=>{ const v=await c.view(); return v.error?.code==='DEMO_ENDED' && v; });
    assert.match(answer.error.message,/stopped unexpectedly/);
    await until(()=>!existsSync(dirname(c.session.file)));
  });

  test('a killed runner takes its sample backends and their data with it',async t=>{
    const TMPDIR=mkdtempSync(join(tmpdir(),'trayce-'));
    t.after(()=>rmSync(TMPDIR,{recursive:true,force:true}));
    const child=fork(new URL('../demo/start.js',import.meta.url),[],
      {env:{DEMO_PORT:'0',TMPDIR},stdio:['ignore','pipe','inherit','ipc']});
    t.after(()=>child.kill('SIGKILL'));
    const line=await new Promise(resolve=>child.stdout.once('data',d=>resolve(String(d))));
    const base=/http:\/\/127\.0\.0\.1:\d+/.exec(line)[0]+'/live-demo';
    assert.equal((await fetch(base+'/sessions',{method:'POST',body:'{}'})).status,201);
    const health=await (await fetch(base+'/health')).json();
    assert.equal(health.running,1);
    const {execFileSync}=await import('node:child_process');
    const [pid]=execFileSync('pgrep',['-P',String(child.pid)],{encoding:'utf8'}).trim().split('\n').map(Number);
    assert.ok(alive(pid));
    assert.equal(readdirSync(TMPDIR).length,1);
    child.kill('SIGKILL');
    await until(()=>!alive(pid));
    assert.deepEqual(readdirSync(TMPDIR),[]);
  });
});

/** A sample backend started by hand, as someone could by mistake. Resolves when it has ended. */
async function byHand(DB_FILE,TMPDIR,cwd) {
  const child=fork(new URL('../demo/backend.js',import.meta.url),[],{cwd,stdio:['ignore','ignore','pipe','ipc'],
    env:{DB_FILE,TMPDIR,HOST:'127.0.0.1',PORT:'0',QUEUE_WORKERS:'0',JWT_SECRET:'j'.repeat(32),WEBHOOK_SECRET:'w'}});
  let started=false,said='';
  child.stderr.on('data',text=>{ said+=text; });
  // A backend that did start is stopped the normal way, which is when it cleans up.
  child.once('message',()=>{ started=true; child.kill('SIGTERM'); });
  const [code]=await once(child,'exit');
  return {started,code,said};
}

test('a sample backend refuses every folder that the runner did not make, and deletes nothing there',async t=>{
  const home=realpathSync(mkdtempSync(join(tmpdir(),'trayce-'))),TMPDIR=join(home,'tmp');
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const folder=(...parts)=>{
    const dir=join(home,...parts);
    mkdirSync(dir,{recursive:true});
    for(const name of ['trayce.sqlite','sample.sqlite','family-photo.txt']) writeFileSync(join(dir,name),'');
    return dir;
  };
  mkdirSync(TMPDIR);
  const data=folder('data'),real=folder('tmp','trayce-sample-AbC123'),link=join(TMPDIR,'trayce-sample-LiNk12');
  symlinkSync(data,link);
  const targets=[join(data,'trayce.sqlite'),join(data,'sample.sqlite'),'data/trayce.sqlite','sample.sqlite',
    // Right name, wrong place. Right place, wrong name. A link to somewhere else. The wrong database.
    join(folder('trayce-sample-AbC123'),'sample.sqlite'),join(folder('tmp','other'),'sample.sqlite'),
    join(folder('tmp','trayce-sample-AbC123','deeper'),'sample.sqlite'),
    join(link,'sample.sqlite'),join(real,'trayce.sqlite'),join(real,'..','..','data','sample.sqlite')];
  const files=()=>readdirSync(home,{recursive:true}).sort();
  const before=files();
  for(const r of await Promise.all(targets.map(file=>byHand(file,TMPDIR,home)))) {
    assert.deepEqual([r.started,r.code],[false,1],r.said);
    assert.match(r.said,/not a sample folder/);
  }
  assert.equal((await byHand(undefined,TMPDIR,home)).started,false);
  assert.deepEqual(files(),before);
});

test('even in a real sample folder, only the sample database is deleted',async t=>{
  const TMPDIR=realpathSync(mkdtempSync(join(tmpdir(),'trayce-')));
  t.after(()=>rmSync(TMPDIR,{recursive:true,force:true}));
  const file=await createSampleIn(TMPDIR),dir=dirname(file);
  writeFileSync(join(dir,'family-photo.txt'),'');
  const {started}=await byHand(file,TMPDIR);
  assert.ok(started);
  assert.deepEqual(readdirSync(dir),['family-photo.txt']);
  rmSync(join(dir,'family-photo.txt'));
  assert.ok((await byHand(file,TMPDIR)).started);
  assert.ok(!existsSync(dir));
});
async function createSampleIn(dir) {
  const before=process.env.TMPDIR;
  process.env.TMPDIR=dir;
  try { return (await import('../demo/folder.js')).createSample(); }
  finally { if(before===undefined) delete process.env.TMPDIR; else process.env.TMPDIR=before; }
}

test('the normal server start does not include the demo runner',()=>{
  const {scripts}=JSON.parse(readFileSync(new URL('../../package.json',import.meta.url),'utf8'));
  assert.equal(scripts['demo:live'],'node backend/demo/start.js');
  assert.ok(!scripts.start.includes('demo'));
  for(const file of ['../server.js','../api/index.js'])
    assert.ok(!/live-demo|demo\//.test(readFileSync(new URL(file,import.meta.url),'utf8')));
});
