import {monitorEventLoopDelay} from 'node:perf_hooks';
import http from 'node:http';
import {Worker} from 'node:worker_threads';
import {Readable} from 'node:stream';
import {apiDatabase} from '../database/writer.js';
import {trackingHub} from './api/tracking.js';
import {listenOptions} from './config.js';
import {providerTimeout} from '../ai/gemini.js';
import app from './api/index.js';

const {JWT_SECRET,WEBHOOK_SECRET,GEMINI_API_KEY,GEMINI_MODEL,EVAL_ENABLED,TEST_PAYMENTS_ENABLED,RADIUS_M,SURGE_RADIUS_M}=process.env;
if(!JWT_SECRET || JWT_SECRET.length<32 || !WEBHOOK_SECRET || JWT_SECRET===WEBHOOK_SECRET) throw Error('Run npm run setup or set JWT_SECRET and WEBHOOK_SECRET');
const GEMINI_TIMEOUT_MS=providerTimeout(process.env);
const binding=listenOptions(process.env);
const workerCount=Number(process.env.QUEUE_WORKERS??1);
if(!Number.isSafeInteger(workerCount) || workerCount<0 || workerCount>32) throw Error('Invalid QUEUE_WORKERS');
for(const radius of [RADIUS_M,SURGE_RADIUS_M]) {
  if(radius!==undefined && (!Number.isInteger(Number(radius)) || radius<=0 || radius>Math.PI*6371000))
    throw Error('Invalid dispatch radius');
}
const DISPATCH_GIVE_UP_SECONDS=Number(process.env.DISPATCH_GIVE_UP_SECONDS??300);
if(!Number.isSafeInteger(DISPATCH_GIVE_UP_SECONDS) || DISPATCH_GIVE_UP_SECONDS<=0 ||
  DISPATCH_GIVE_UP_SECONDS>Number.MAX_SAFE_INTEGER/1000) throw Error('Invalid DISPATCH_GIVE_UP_SECONDS');
const file=process.env.DB_FILE || 'data/trayce.sqlite';
const profiling=process.send && process.env.BENCHMARK==='true';
const DB=apiDatabase(file,profiling,()=>{
  process.exitCode=1;
  stop();
});
const env={JWT_SECRET,WEBHOOK_SECRET,GEMINI_API_KEY,GEMINI_MODEL,GEMINI_TIMEOUT_MS,EVAL_ENABLED,TEST_PAYMENTS_ENABLED,DB};
// Optional measurements go only to the parent of an isolated benchmark process.
const metrics={subscriptions:0,trackingReads:0};
env.hub=trackingHub(env.DB,metrics);
if(profiling) {
  const loop=monitorEventLoopDelay({resolution:10});
  loop.enable();
  const cpu=process.cpuUsage();
  process.on('message',async msg=>{
    if(msg!=='metrics') return;
    if(process.env.MEMORY_PROBE==='true') global.gc();
    const {rss,heapUsed}=process.memoryUsage(),used=process.cpuUsage(cpu);
    const timings=await DB.timings();
    process.send({...metrics,timings,rss,heapUsed,cpu_ms:(used.user+used.system)/1000,
      loop_p99_ms:loop.percentile(99)/1e6,loop_max_ms:loop.max/1e6});
  });
  process.channel.unref();
}
let closing=false;
const streams=new Set();
const workers=new Set();
// A hint after commit shortens idle latency. The queue survives a missed hint.
env.onReady=()=>workers.values().next().value?.postMessage('ready');
env.onCapacity=()=>workers.values().next().value?.postMessage('capacity');
env.workerReady=()=>!closing && DB.ready() && [...workers].some(w=>Date.now()-w.heartbeat<10000);
function spawn() {
  const worker=new Worker(new URL('./queue.js',import.meta.url),{
    workerData:{file,RADIUS_M,SURGE_RADIUS_M,DISPATCH_GIVE_UP_SECONDS,profiling},env:{}
  });
  worker.on('message',({heartbeat,ids,dispatch})=>{
    if(dispatch) metrics.dispatch=dispatch;
    if(heartbeat) worker.heartbeat=heartbeat;
    if(ids) for(const id of ids) env.hub.refresh(id);
  });
  worker.on('error',console.error);
  workers.add(worker);
  worker.on('exit',()=>{ workers.delete(worker); if(!closing) setTimeout(()=>{if(!closing) spawn();},250); });
  return worker;
}
for(let i=0;i<workerCount;i++) spawn();
const server=http.createServer(async(req,res)=>{
  const abort=new AbortController();
  res.once('close',()=>{ if(!res.writableFinished) abort.abort(); });
  try {
    const r=new Request('http://localhost'+req.url,{method:req.method,headers:req.headers,
      body:['GET','HEAD'].includes(req.method)?undefined:Readable.toWeb(req),
      duplex:'half',signal:abort.signal});
    const result=await app.fetch(r,{...env,peerAddress:req.socket.remoteAddress},null);
    const streaming=result.headers.get('content-type')?.startsWith('text/event-stream');
    if(res.destroyed) {
      await result.body?.cancel();
      return;
    }
    if(streaming) {
      streams.add(res);
      res.once('close',()=>streams.delete(res));
    }
    const headers=Object.fromEntries(result.headers),cookies=result.headers.getSetCookie();
    // The only header that can appear more than once.
    if(cookies.length) headers['set-cookie']=cookies;
    res.writeHead(result.status,headers);
    if(!result.body) return res.end();
    if(!streaming) return res.end(new Uint8Array(await result.arrayBuffer()));
    const stream=Readable.fromWeb(result.body);
    res.on('close',()=>stream.destroy());
    stream.on('error',()=>res.destroy());
    stream.pipe(res);
  } catch(err) {
    if(!res.headersSent) res.writeHead(400,{'content-type':'application/json'});
    res.end(JSON.stringify({error:{code:'BAD_REQUEST',message:'Invalid HTTP request'}}));
  }
});
server.listen(binding,()=>{
  console.log('Trayce listening on port '+server.address().port);
  process.send?.({port:server.address().port});
});
function stop() {
  closing=true;
  if(server.listening) {
    server.close(()=>env.DB.close());
    for(const res of streams) res.end();
    setTimeout(()=>server.closeAllConnections(),5000).unref();
  }
  workers.forEach(w=>w.postMessage('stop'));
}
process.once('SIGTERM',stop);
process.once('SIGINT',stop);
