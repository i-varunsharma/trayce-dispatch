import {HttpError,check,one,readBody,parseBody,response} from './common.js';
import {allow,authenticate,verifyWebhook,riderOnly,limit,admitActor} from './auth.js';
import {ping,provision,setAvailable} from './actors.js';
import {addStaff,logIn,logOut,profile,signedIn,signUp,tokenActor} from './accounts.js';
import {addMenuItem,menuOf,updateMenuItem} from './menu.js';
import {createOrder,pay,payTest,changeStatus} from './orders.js';
import {offersFor,accept,background,searchAgain} from './dispatch.js';
import {endStreams,orderList,snapshot,stream} from './tracking.js';
import {ask,ops} from '../../ai/support.js';
import {spec,docs} from './docs.js';

function withCookies(result,cookies) {
  for(const cookie of cookies) result.headers.append('set-cookie',cookie);
  return result;
}
async function route(req,env,ctx) {
  const db=env.DB;
  const path=new URL(req.url).pathname.replace(/\/$/,'') || '/';
  const get=req.method==='GET',post=req.method==='POST';
  const json=async()=>parseBody(await readBody(req));
  const wake=()=>{
    // The local Node runner has independent queue workers. Edge jobs start after yielding.
    if(ctx) ctx.waitUntil(background(env).catch(e=>console.error('Dispatch retry',e)));
  };
  // Open streams of these orders show at once that the rider is gone.
  const refresh=ids=>{ for(const id of ids) env.hub?.refresh(id); };
  if(get && (path==='/' || path==='/docs')) return new Response(docs,{headers:{'content-type':'text/html; charset=utf-8'}});
  if(get && path==='/openapi.json') return response(spec);
  if(get && path==='/health') {
    try {
      const {queued,oldest}=await one(db,'SELECT count(*) AS queued,min(due_ms) AS oldest FROM orders WHERE due_ms IS NOT NULL');
      const worker=env.workerReady?.()??true;
      const stalled=oldest!=null && Date.now()-oldest>30000;
      const ok=worker && !stalled;
      return response({ok,queued,worker,stalled},ok?200:503);
    } catch { return response({ok:false,queued:null},503); }
  }
  check(db && env.JWT_SECRET?.length>=32 && env.WEBHOOK_SECRET,503,'UNCONFIGURED','Server configuration incomplete');
  // Only the transport supplies this address. Forwarded headers are untrusted.
  const peer=env.peerAddress||'unknown';
  if(post && path==='/api/eval/actors') {
    check(env.EVAL_ENABLED==='true',404,'NOT_FOUND','Evaluation disabled');
    limit('eval:'+peer,60);
    const actors=await provision(env,await json());
    if(actors.riders.length) env.onCapacity?.();
    return response(actors,201);
  }
  if(post && path==='/api/payments/webhook') {
    limit('webhook:'+peer,2400);
    const raw=await readBody(req);
    await verifyWebhook(env.WEBHOOK_SECRET,req.headers.get('x-signature'),raw);
    const payment=await pay(db,parseBody(raw));
    env.hub?.refresh(payment.id);
    return response(payment);
  }
  if(post && (path==='/api/auth/signup' || path==='/api/auth/login')) {
    const created=path.endsWith('signup');
    const {actor,cookies,ended}=await (created?signUp:logIn)(req,env,peer,await json());
    if(ended) endStreams(ended);
    return withCookies(response(await profile(env,actor),created?201:200),cookies);
  }
  // API clients send a bearer token. The website sends its login cookie.
  const a=req.headers.has('authorization')
    ?await tokenActor(db,await authenticate(req,env.JWT_SECRET)):await signedIn(req,db);
  admitActor(peer,a.sub);
  if(get && path==='/api/auth/me') return response(await profile(env,a));
  if(post && path==='/api/auth/logout') {
    const {cookies,released}=await logOut(req,db,a);
    refresh(released);
    if(a.session) endStreams(a.session);
    if(a.role==='rider') {
      env.onCapacity?.();
      wake();
    }
    return withCookies(response({ok:true}),cookies);
  }
  if(post && path==='/api/accounts') return response(await addStaff(db,a,await json()),201);
  if(get && path==='/api/orders') return response(await orderList(db,a));
  if(post && path==='/api/orders') {
    const r=await createOrder(db,a,await json(),req.headers.get('idempotency-key'));
    return response(r.order,r.created?201:200);
  }
  if(post && path==='/api/support/ask') {
    limit('support:'+a.sub,30);
    return response(await ask(db,a,await json(),env));
  }
  if(get && path==='/api/admin/delays') return response(await ops(db,a));
  const order=/^\/api\/orders\/([^/]+)(?:\/(status|track|pay|search))?$/.exec(path);
  if(order) {
    const [,id,action]=order;
    if(post && action==='status') {
      const result=await changeStatus(db,a,id,await json());
      env.hub?.refresh(id);
      if(result.status==='READY') env.onReady?.();
      if(result.status==='DELIVERED' || result.status==='CANCELLED') env.onCapacity?.();
      if(['READY','DELIVERED','CANCELLED'].includes(result.status)) wake();
      return response(result);
    }
    if(post && action==='pay') {
      const paid=await payTest(env,a,id);
      env.hub?.refresh(id);
      return response(paid);
    }
    if(post && action==='search') {
      await searchAgain(db,a,id);
      env.hub?.refresh(id);
      env.onReady?.();
      wake();
      return response(await snapshot(db,a,id));
    }
    if(get && action==='track') {
      allow(a,'customer','admin');
      return stream(req,env,a,await snapshot(db,a,id));
    }
    if(get && !action) return response(await snapshot(db,a,id));
  }
  const menu=/^\/api\/restaurants\/([^/]+)\/menu(?:\/([^/]+))?$/.exec(path);
  if(menu) {
    const [,id,item]=menu;
    if(get && !item) return response(await menuOf(db,a,id));
    if(post && !item) return response(await addMenuItem(db,a,id,await json()),201);
    if(post) return response(await updateMenuItem(db,a,id,item,await json()));
  }
  const rider=/^\/api\/riders\/([^/]+)\/(location|availability|offers)(?:\/([^/]+)\/accept)?$/.exec(path);
  if(rider) {
    const [,id,action,offer]=rider;
    riderOnly(a,id);
    if(post && action==='location' && !offer) {
      const result=await ping(db,id,await json(),env.onCapacity);
      env.hub?.ping(id);
      wake();
      return response(result);
    }
    if(post && action==='availability' && !offer) {
      const {available,released}=await setAvailable(db,a,await json());
      refresh(released);
      // Either way dispatch has something to do now: find another rider, or use this free one.
      env.onCapacity?.();
      wake();
      return response({id,available});
    }
    if(get && action==='offers' && !offer) {
      const result=await offersFor(db,a);
      wake();
      return response(result);
    }
    if(post && action==='offers' && offer) {
      const raw=await readBody(req);
      if(raw.length) parseBody(raw);
      wake();
      const assigned=await accept(db,id,offer);
      env.hub?.refresh(assigned.id);
      return response(assigned);
    }
  }
  throw new HttpError(404,'NOT_FOUND','No such endpoint');
}
export default {
  async fetch(req,env,ctx) {
    try { return await route(req,env,ctx); }
    catch(err) {
      if(err instanceof HttpError) return response({error:{code:err.code,message:err.message}},err.status);
      console.error('Request failed',err);
      return response({error:{code:'INTERNAL',message:'Unexpected server error'}},500);
    }
  }
};
