import {fork} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {connect} from '../local/db.js';
import {client} from '../scripts/client.js';
export async function setup(t,options={}) {
  const dir=mkdtempSync(join(tmpdir(),'trayce-'));
  const env={DB_FILE:join(dir,'db.sqlite'),PORT:'0',JWT_SECRET:randomUUID(),WEBHOOK_SECRET:randomUUID(),
    EVAL_ENABLED:'true',QUEUE_WORKERS:'3',...options};
  const server=fork(new URL('../local/server.js',import.meta.url),[],{env:{...process.env,...env},execArgv:[]});
  const [{port}]=await once(server,'message',{signal:AbortSignal.timeout(10000)});
  const base='http://127.0.0.1:'+port;
  const db=connect(env.DB_FILE);
  t.after(async()=>{
    db.close();
    const stopped=once(server,'exit');
    server.kill();
    await stopped;
    rmSync(dir,{recursive:true,force:true});
  });
  return {...client(base,env.WEBHOOK_SECRET),env,db,base};
}
