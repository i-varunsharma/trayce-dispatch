import assert from 'node:assert/strict';
import {fork} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {connect} from '../../database/db.js';
import {createAccount} from '../api/accounts.js';
import {client} from '../scripts/client.js';

export async function startServer(env) {
  const server=fork(new URL('../server.js',import.meta.url),[],{env,execArgv:env.MEMORY_PROBE==='true'?['--expose-gc']:[]});
  async function stop() {
    if(server.exitCode!==null || server.signalCode!==null) return;
    const stopped=once(server,'exit');
    server.kill();
    await stopped;
  }
  try {
    const [{port}]=await once(server,'message',{signal:AbortSignal.timeout(10000)});
    const base='http://127.0.0.1:'+port;
    const metrics=async()=>{
      const result=once(server,'message',{signal:AbortSignal.timeout(5000)});
      server.send('metrics');
      return (await result)[0];
    };
    return {...client(base,env.WEBHOOK_SECRET),base,stop,metrics};
  } catch(err) {
    await stop();
    throw err;
  }
}

export async function isolated(options={}) {
  const dir=mkdtempSync(join(tmpdir(),'trayce-'));
  const env={EVAL_ENABLED:'true',TEST_PAYMENTS_ENABLED:'true',QUEUE_WORKERS:'3',...options,HOST:'127.0.0.1',PORT:'0',
    DB_FILE:join(dir,'db.sqlite'),JWT_SECRET:randomUUID(),WEBHOOK_SECRET:randomUUID()};
  let server,db;
  async function close() {
    db?.close();
    await server?.stop();
    rmSync(dir,{recursive:true,force:true});
  }
  try {
    server=await startServer(env);
    db=connect(env.DB_FILE);
    return {...server,env,db,close};
  } catch(err) {
    await close();
    throw err;
  }
}
export async function setup(t,options={}) {
  const c=await isolated(options);
  t.after(c.close);
  return c;
}

// ---- People with a login ----

export const PASSWORD='a long test password';
export const AREA={lat:28.4691,lng:77.0636};
export const person=(email,changes={})=>({name:'Asha',email,password:PASSWORD,location:AREA,...changes});

/** Keeps its own cookie, like a separate person with their own browser. */
export function browser(c) {
  const jar=new Map();
  const cookies=()=>[...jar].map(pair=>pair.join('=')).join('; ');
  const send=(method,path,body,headers={},signal)=>fetch(c.base+'/api/'+path,{method,signal,
    headers:{'content-type':'application/json','sec-fetch-site':'same-origin',...(jar.size?{cookie:cookies()}:{}),...headers},
    body:body===undefined?undefined:JSON.stringify(body)});
  const json=async(...args)=>{ const r=await send(...args); return {status:r.status,body:await r.json()}; };
  async function enter(path,body) {
    const r=await send('POST','auth/'+path,body),[set,...others]=r.headers.getSetCookie();
    for(const each of [set,...others].filter(Boolean)) {
      const [name,value]=each.split(';')[0].split('=');
      jar.set(name,value);
    }
    return {status:r.status,set,others,body:await r.json()};
  }
  return {
    send,json,
    jar,
    /** The login cookie alone. */
    get cookie() { return 'trayce_session='+jar.get('trayce_session'); },
    signUp:body=>enter('signup',body),
    logIn:(email,password=PASSWORD)=>enter('login',{email,password}),
    logOut:()=>enter('logout',{}),
    /** One of the first dish on the menu, as the website orders it. */
    async order(shop,key=randomUUID()) {
      const dish=(await json('GET',`restaurants/${shop}/menu`)).body.items?.[0]?.id??'none';
      return json('POST','orders',{restaurant_id:shop,items:[{menu_item_id:dish,quantity:1}]},{'idempotency-key':key});
    },
    /** Collects statuses until the connection ends. */
    async follow(id) {
      const r=await send('GET','orders/'+id+'/track'),seen=[];
      const done=(async()=>{
        let text='';
        for await(const chunk of r.body) {
          text+=Buffer.from(chunk);
          for(const m of text.matchAll(/^data: (.+)\n\n/gm)) seen.push(JSON.parse(m[1]).status);
          text=text.slice(text.lastIndexOf('\n\n')+2);
        }
      })();
      return {status:r.status,seen,done};
    }
  };
}
/** A server with one admin, who then adds everyone in staff through the API. Each restaurant sells one dish. */
export async function team(t,staff=[],options={}) {
  const c=await setup(t,options);
  await createAccount(c.db,'admin',{name:'Meera',email:'admin@x.test',password:PASSWORD});
  const admin=browser(c);
  assert.equal((await admin.logIn('admin@x.test')).status,200);
  const members={};
  for(const [name,role] of staff) {
    const made=await admin.json('POST','accounts',{role,...person(name+'@x.test',{name})});
    assert.equal(made.status,201);
    members[name]=browser(c);
    assert.equal((await members[name].logIn(name+'@x.test')).status,200);
    members[name].id=made.body.id;
    if(role==='restaurant') {
      const dish=await members[name].json('POST',`restaurants/${made.body.id}/menu`,{name:'Veg thali',price:180});
      assert.equal(dish.status,201);
      members[name].dish=dish.body.id;
    }
  }
  return {c,admin,...members};
}
