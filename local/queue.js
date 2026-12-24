import {workerData,parentPort} from 'node:worker_threads';
import {connect} from './db.js';
import {drain} from '../worker/dispatch.js';
import {delay} from '../worker/common.js';

const env={...workerData, DB:connect(workerData.file)};
env.onRecovered=ids=>parentPort.postMessage({ids});
// Combine concurrent releases into one early check. Normal retries stay durable.
let capacity=false;
env.onExpired=()=>{ capacity=true; };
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
    const n=await drain(env,12,expedite);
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
