import http from 'node:http';
import {Worker} from 'node:worker_threads';
import {Readable} from 'node:stream';
import {connect} from './db.js';
import app from '../worker/index.js';

const {JWT_SECRET,WEBHOOK_SECRET,GEMINI_API_KEY,GEMINI_MODEL,EVAL_ENABLED,RADIUS_M,SURGE_RADIUS_M}=process.env;
if(!JWT_SECRET || JWT_SECRET.length<32 || !WEBHOOK_SECRET) throw Error('Run npm run setup or set JWT_SECRET and WEBHOOK_SECRET');
const file=process.env.DB_FILE || 'data/trayce.sqlite';
const env={JWT_SECRET,WEBHOOK_SECRET,GEMINI_API_KEY,GEMINI_MODEL,EVAL_ENABLED,DB:connect(file,true)};
let closing=false;
const workers=new Set();
// A hint after commit shortens idle latency. The queue survives a missed hint.
env.onReady=()=>workers.values().next().value?.postMessage('ready');
function spawn() {
  const worker=new Worker(new URL('./queue.js',import.meta.url),{
    workerData:{file,RADIUS_M,SURGE_RADIUS_M}
  });
  worker.on('error',console.error);
  workers.add(worker);
  worker.on('exit',()=>{ workers.delete(worker); if(!closing) setTimeout(()=>{if(!closing) spawn();},250); });
  return worker;
}
for(let i=0;i<Number(process.env.QUEUE_WORKERS||1);i++) spawn();
const server=http.createServer(async(req,res)=>{
  const abort=new AbortController();
  res.on('close',()=>abort.abort());
  try {
    const r=new Request('http://localhost'+req.url,{method:req.method,headers:req.headers,
      body:['GET','HEAD'].includes(req.method)?undefined:Readable.toWeb(req),
      duplex:'half',signal:abort.signal});
    const result=await app.fetch(r,{...env,peerAddress:req.socket.remoteAddress},null);
    res.writeHead(result.status,Object.fromEntries(result.headers));
    if(!result.body) return res.end();
    const stream=Readable.fromWeb(result.body);
    res.on('close',()=>stream.destroy());
    stream.on('error',()=>res.destroy());
    stream.pipe(res);
  } catch(err) {
    if(!res.headersSent) res.writeHead(400,{'content-type':'application/json'});
    res.end(JSON.stringify({error:{code:'BAD_REQUEST',message:'Invalid HTTP request'}}));
  }
});
server.listen(Number(process.env.PORT||3000),process.env.HOST||'127.0.0.1',()=>{
  console.log('Trayce listening on port '+server.address().port);
  process.send?.({port:server.address().port});
});
function stop() {
  closing=true;
  workers.forEach(w=>w.postMessage('stop'));
  server.close(()=>{env.DB.close(); process.exit(0);});
  server.closeAllConnections();
}
process.once('SIGTERM',stop);
process.once('SIGINT',stop);
