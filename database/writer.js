import {Worker,isMainThread,parentPort,workerData} from 'node:worker_threads';
import {connect} from './db.js';
import {HttpError} from '../backend/api/common.js';

// The API still reads local WAL snapshots. Only send writes and complete
// transactions to the writer, so waiting for a lock or fsync cannot block HTTP.
export function apiDatabase(file,profiling,onFailure) {
  const reader=connect(file,true);
  const worker=new Worker(new URL(import.meta.url),{workerData:{file,profiling},env:{}});
  const pending=new Map();
  let sequence=0,closing=false,available=false;
  worker.on('message',({id,value,error,ready})=>{
    if(ready) { available=true; return; }
    const request=pending.get(id);
    pending.delete(id);
    if(error) request.reject(new HttpError(503,'WRITE_FAILED','Database write failed'));
    else request.resolve(value);
  });
  worker.on('error',()=>console.error('Database writer unavailable'));
  worker.on('exit',()=>{
    available=false;
    for(const {reject} of pending.values())
      reject(new HttpError(503,'WRITE_INTERRUPTED','Database writer interrupted'));
    pending.clear();
    // Never blindly replay an operation whose commit outcome is unknown.
    if(!closing) onFailure();
  });
  function send(kind,statements) {
    if(closing || pending.size>=1024) throw new HttpError(503,'BUSY','Database queue full');
    return new Promise((resolve,reject)=>{
      const id=++sequence;
      worker.postMessage({id,kind,statements});
      pending.set(id,{resolve,reject});
    });
  }
  function prepare(query,params=[]) {
    const first=()=>/^\s*SELECT\b/i.test(query)
      ?reader.prepare(query,params).first():send('first',[{query,params}]);
    return {query,params,first,bind:(...values)=>prepare(query,values),
      all:()=>reader.prepare(query,params).all()};
  }
  return {
    prepare,
    batch:statements=>send('batch',statements.map(({query,params})=>({query,params}))),
    ready:()=>available,
    timings:()=>send('timings'),
    close() {
      closing=true;
      reader.close();
      worker.postMessage({kind:'stop'});
    }
  };
}

if(!isMainThread) {
  const timings=workerData.profiling?{}:null;
  const db=connect(workerData.file,false,timings);
  parentPort.on('message',({id,kind,statements})=>{
    if(kind==='stop') {
      db.close();
      parentPort.close();
      return;
    }
    if(kind==='timings') {
      parentPort.postMessage({id,value:timings});
      return;
    }
    try {
      const prepared=statements.map(({query,params})=>db.prepare(query,params));
      const value=kind==='batch'?db.batch(prepared):prepared[0].first();
      parentPort.postMessage({id,value});
    } catch {
      parentPort.postMessage({id,error:true});
    }
  });
  parentPort.postMessage({ready:true});
}
