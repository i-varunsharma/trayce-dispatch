// Local-only gateway for "Try live demo". A visitor gets one opaque key that opens
// their own sample and nothing else. Actor tokens stay on this side.
import {createHash,randomBytes} from 'node:crypto';
import http from 'node:http';
import {localOnly,readJson,relay,sendError,sendJson} from './gateway.js';
import {HttpError,check} from '../api/common.js';
import {startSession} from './session.js';

const PREFIX='/live-demo';
const MAX_STREAMS=3;
const ENDED={
  idle:'This sample was closed because nobody was watching it.',
  expired:'This sample reached its time limit.',
  stopped:'This sample was closed.',
  failed:'The sample backend stopped unexpectedly.'
};
const digest=key=>createHash('sha256').update(key).digest('hex');

export function createRunner({maxSessions=4,ttlMs=15*60000,idleMs=60000,startsPerMinute=20,...options}={}) {
  const sessions=new Map();
  // Reasons only, so a returning tab can be told why its sample is gone.
  const ended=new Map();
  const closing=new Set();
  let starting=0,starts=[],closed=false;

  function end(id,reason) {
    const session=sessions.get(id);
    if(!session) return;
    sessions.delete(id);
    ended.set(id,reason);
    if(ended.size>200) ended.delete(ended.keys().next().value);
    for(const abort of session.streams) abort.abort();
    const done=session.close(reason).catch(()=>console.error('Sample cleanup failed')).finally(()=>closing.delete(done));
    closing.add(done);
  }
  const sweeper=setInterval(()=>{
    const now=Date.now();
    for(const [id,s] of sessions) {
      if(now>=s.expires) end(id,'expired');
      else if(!s.streams.size && now-s.active>=idleMs) end(id,'idle');
    }
  },Math.min(1000,idleMs/4));
  sweeper.unref();

  function find(req) {
    const key=/^Bearer ([A-Za-z0-9_-]{43})$/.exec(req.headers.authorization??'')?.[1];
    const id=key && digest(key);
    const session=sessions.get(id);
    if(!session) {
      const reason=ended.get(id);
      check(!reason,410,'DEMO_ENDED',ENDED[reason]);
      throw new HttpError(401,'UNAUTHORIZED','Unknown sample');
    }
    session.active=Date.now();
    return {id,session};
  }

  async function start(req,res) {
    const input=await readJson(req);
    const now=Date.now();
    starts=starts.filter(at=>now-at<60000);
    check(starts.length<startsPerMinute,429,'RATE_LIMITED','Too many samples started');
    // Reserve the place before any await, so parallel requests cannot exceed the limit.
    // A restart may overlap with its old backend shutting down, but only by two.
    const used=sessions.size+starting;
    check(!closed && used<maxSessions && used+closing.size<maxSessions+2,503,'DEMO_BUSY','Every sample slot is in use');
    starts.push(now);
    starting++;
    let gone=false;
    res.once('close',()=>{ gone=!res.writableFinished; });
    let session;
    try {
      session=await startSession(options);
      if(input.role!==undefined || input.assist!==undefined)
        await session.steer({role:input.role??null,assist:input.assist??true});
    } catch(err) {
      await session?.close('failed');
      if(err instanceof HttpError && err.status<500) throw err;
      console.error('Sample start failed:',err.message);
      throw new HttpError(503,'DEMO_START_FAILED','The sample backend did not start');
    } finally { starting--; }
    const key=randomBytes(32).toString('base64url'),id=digest(key);
    Object.assign(session,{streams:new Set(),active:Date.now(),expires:Date.now()+ttlMs});
    session.onFail=()=>end(id,'failed');
    sessions.set(id,session);
    // The visitor left, or the runner is stopping. Nobody holds this key.
    if(gone || closed) return end(id,'stopped');
    sendJson(res,201,{key,...await present(session)});
  }
  const present=async(session,view=session.view())=>({...await view,expires:session.expires});

  /** Passes one fixed request to the sample's own backend as its own customer. */
  async function forward(req,res,{session},path,payload) {
    const abort=new AbortController();
    const stream=payload===undefined;
    if(stream) {
      check(session.streams.size<MAX_STREAMS,429,'RATE_LIMITED','Too many open streams');
      session.streams.add(abort);
    }
    res.once('close',()=>{
      abort.abort();
      session.streams.delete(abort);
      session.active=Date.now();
    });
    await relay(res,session.base+path,{token:session.customer.token,signal:abort.signal,
      ...(stream?{}:{method:'POST',body:JSON.stringify(payload)}),
      unavailable:['DEMO_UNAVAILABLE','The sample backend did not answer']});
  }

  async function route(req,res) {
    localOnly(req);
    const {pathname:path}=new URL(req.url,'http://localhost');
    const on=(method,name)=>req.method===method && path===PREFIX+name;
    if(on('GET','/health')) return sendJson(res,200,{ok:!closed,running:sessions.size,limit:maxSessions});
    if(on('POST','/sessions')) return start(req,res);
    const track=/^\/live-demo\/api\/orders\/[0-9a-f-]{36}\/track$/.test(path) && req.method==='GET';
    const known=track || on('GET','/session') || on('DELETE','/session') || on('POST','/session/control') ||
      on('POST','/session/actions') || on('POST','/api/support/ask');
    check(known,404,'NOT_FOUND','No such endpoint');
    const found=find(req),{session}=found;
    if(track) return forward(req,res,found,path.slice(PREFIX.length));
    if(on('GET','/session')) return sendJson(res,200,await present(session));
    if(on('DELETE','/session')) {
      end(found.id,'stopped');
      res.writeHead(204);
      return res.end();
    }
    const input=await readJson(req);
    if(on('POST','/api/support/ask')) return forward(req,res,found,'/api/support/ask',input);
    if(on('POST','/session/control')) return sendJson(res,200,await present(session,session.steer(input)));
    const {action,offer_id,rider_id}=input;
    return sendJson(res,200,await present(session,session.act(action,{offer_id,rider_id})));
  }
  const server=http.createServer((req,res)=>{
    route(req,res).catch(err=>sendError(res,err,'Sample'));
  });
  return {
    server,
    sessions,
    listen:(port=0)=>new Promise((resolve,reject)=>{
      server.once('error',reject);
      server.listen(port,'127.0.0.1',()=>resolve(server.address().port));
    }),
    async close() {
      closed=true;
      clearInterval(sweeper);
      for(const id of [...sessions.keys()]) end(id,'stopped');
      server.close();
      server.closeAllConnections();
      while(starting) await new Promise(resolve=>setTimeout(resolve,50));
      await Promise.all(closing);
    }
  };
}
