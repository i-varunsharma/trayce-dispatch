import {workerData,parentPort} from 'node:worker_threads';
import {connect} from './db.js';
import {drain} from '../worker/dispatch.js';
import {delay} from '../worker/common.js';

const env={...workerData, DB:connect(workerData.file)};
let stop=false;
parentPort.once('message',()=>{ stop=true; });
while(!stop) {
  try {
    const n=await drain(env);
    if(n<12) await delay(150);
  } catch(err) {
    console.error('Dispatch retry',err);
    await delay(500);
  }
}
env.DB.close();
