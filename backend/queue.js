import {workerData,parentPort} from 'node:worker_threads';
import {connect} from '../database/db.js';
import {drain} from './api/dispatch.js';
import {delay} from './api/common.js';

const env={...workerData, DB:connect(workerData.file)};
env.onRecovered=ids=>parentPort.postMessage({ids});
// Combine concurrent releases into one early check. Normal retries stay durable.
let capacity=false;
env.onExpired=()=>{ capacity=true; };
const dispatch={batches:0,jobs:0,total_ms:0,max_ms:0};
let heartbeat=0;
let stop=false;
let resume;
parentPort.on('message',message=>{
  if(message==='stop') stop=true;
  if(message==='capacity') capacity=true;
  resume?.();
});
function waitForWork() {
  return new Promise(resolve=>{
    const timer=setTimeout(()=>resume(),150);
    resume=()=>{
      clearTimeout(timer);
      resume=undefined;
      resolve();
    };
  });
}
while(!stop) {
  try {
    const expedite=capacity;
    capacity=false;
    const started=performance.now();
    const n=await drain(env,12,expedite);
    if(n && workerData.profiling) {
      const ms=performance.now()-started;
      dispatch.batches++;
      dispatch.jobs+=n;
      dispatch.total_ms+=ms;
      dispatch.max_ms=Math.max(dispatch.max_ms,ms);
      parentPort.postMessage({dispatch});
    }
    if(Date.now()-heartbeat>=1000) {
      heartbeat=Date.now();
      parentPort.postMessage({heartbeat});
    }
    if(n<12 && !stop && !capacity) await waitForWork();
    else await new Promise(resolve=>setImmediate(resolve));
  } catch(err) {
    console.error('Dispatch retry',err);
    await delay(500);
  }
}
env.DB.close();
parentPort.close();
