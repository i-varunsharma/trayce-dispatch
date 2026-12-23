import {fork} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {connect} from '../local/db.js';
import {client} from '../scripts/client.js';

export async function startServer(env) {
  const server=fork(new URL('../local/server.js',import.meta.url),[],{env,execArgv:env.MEMORY_PROBE==='true'?['--expose-gc']:[]});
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
  const env={EVAL_ENABLED:'true',QUEUE_WORKERS:'3',...options,HOST:'127.0.0.1',PORT:'0',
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
