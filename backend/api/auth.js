import {createHash} from 'node:crypto';
import {check, HttpError} from './common.js';

const utf8 = new TextEncoder();
const b64url = bytes => btoa(String.fromCharCode(...bytes))
  .replaceAll('+','-').replaceAll('/','_').replaceAll('=','');
const encode = obj => b64url(utf8.encode(JSON.stringify(obj)));
function decode(s) {
  if (!/^[A-Za-z0-9_-]+$/.test(s)) throw Error();
  const a=Uint8Array.from(atob(s.replaceAll('-','+').replaceAll('_','/')), c=>c.charCodeAt(0));
  if (b64url(a)!==s) throw Error();
  return a;
}
const jwtHeader=encode({alg:'HS256',typ:'JWT'});
// Only server-configured signing keys enter this cache.
const keys=new Map();
function key(secret) {
  if(keys.has(secret)) return keys.get(secret);
  if(keys.size>=2) keys.clear();
  const imported=crypto.subtle.importKey('raw',utf8.encode(secret),{name:'HMAC',hash:'SHA-256'},false,['sign','verify']);
  keys.set(secret,imported);
  return imported;
}
export async function issue(secret,sub,role,seconds=86400) {
  const iat=Math.floor(Date.now()/1000);
  const text=jwtHeader+'.'+encode({sub,role,iat,exp:iat+seconds,iss:'trayce',aud:'api'});
  const sig=await crypto.subtle.sign('HMAC',await key(secret),utf8.encode(text));
  return text+'.'+b64url(new Uint8Array(sig));
}
export async function authenticate(req,secret) {
  try {
    const auth=req.headers.get('authorization');
    if (!auth?.startsWith('Bearer ') || auth.length>2048) throw Error();
    const parts=auth.slice(7).split('.');
    if (parts.length!==3 || parts[0]!==jwtHeader) throw Error();
    const [header,payload,sig]=parts;
    if (!await crypto.subtle.verify('HMAC',await key(secret),decode(sig),utf8.encode(header+'.'+payload))) throw Error();
    const a=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(decode(payload)));
    const now=Math.floor(Date.now()/1000);
    if (typeof a.sub!=='string' || !a.sub.trim() || a.iss!=='trayce' || a.aud!=='api' ||
        !Number.isSafeInteger(a.exp) || a.exp<=now ||
        !['admin','customer','rider','restaurant'].includes(a.role)) throw Error();
    for(const time of [a.iat,a.nbf]) {
      if(time!==undefined && (!Number.isSafeInteger(time) || time>now)) throw Error();
    }
    return a;
  } catch { throw new HttpError(401,'UNAUTHORIZED','Missing, invalid or expired bearer token'); }
}
export function allow(actor,...roles) {
  check(roles.includes(actor.role),403,'FORBIDDEN','This role cannot perform this action');
}
/** People with a login and evaluation actors are two separate sides. Nothing crosses. */
export const sameSide=(a,b)=>!!a.account===!!b.account;
/** For actions that only the website has. */
export function accountOnly(actor) {
  check(actor.account,403,'FORBIDDEN','Log in with an account to do this');
}
export function riderOnly(a,id) {
  allow(a,'rider');
  check(a.sub===id,403,'FORBIDDEN','This rider is not yours');
}
export async function verifyWebhook(secret,signature,raw) {
  const m=/^t=(\d{1,12}),\s*v1=([a-f0-9]{64})$/i.exec(signature||'');
  check(m && Math.abs(Math.floor(Date.now()/1000)-Number(m[1]))<=300,401,'INVALID_SIGNATURE','Invalid or stale signature');
  const prefix=utf8.encode(m[1]+'.');
  const data=new Uint8Array(prefix.length+raw.length);
  data.set(prefix); data.set(raw,prefix.length);
  const sig=Uint8Array.from(m[2].match(/../g), b=>parseInt(b,16));
  check(await crypto.subtle.verify('HMAC',await key(secret),sig,data),401,'INVALID_SIGNATURE','Invalid signature');
}
// Fixed windows. Preserve active counters even during identity churn. Beyond
// the exact table, conservative count-min updates can overcount on collisions,
// but never forget a request or invalidate the entire window.
const exact=new Map();
const width=32768;
const depth=8;
const overflow=new Uint16Array(depth*width);
let minute;
export function limiterStats() {
  return {exact:exact.size,overflowBytes:overflow.byteLength};
}
export function limit(id,max) {
  const window=Math.floor(Date.now()/60000);
  if(minute!==window) {
    exact.clear();
    overflow.fill(0);
    minute=window;
  }
  const allowed=count=>check(count<max,429,'RATE_LIMITED','Try again next minute');
  if(exact.size<10000 || exact.has(id)) {
    const count=exact.get(id)??0;
    allowed(count);
    exact.set(id,count+1);
    return;
  }
  const hash=createHash('sha256').update(id).digest();
  const slots=Array.from({length:depth},(_,i)=>i*width+hash.readUInt16LE(i*2)%width);
  const count=Math.min(...slots.map(i=>overflow[i]));
  allowed(count);
  for(const i of slots) if(overflow[i]===count) overflow[i]++;
}
export function admitActor(peer,subject) {
  limit('requests:'+subject,2400);
  limit('transport:'+peer,60000);
}
