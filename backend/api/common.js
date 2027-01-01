export class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}
export function check(ok, status, code, message) {
  if (!ok) throw new HttpError(status, code, message);
}
export function valid(ok, message) {
  check(ok, 400, 'INVALID_INPUT', message);
}
export function int(value,min,max,key) {
  valid(Number.isSafeInteger(value) && value>=min && value<=max, 'Invalid '+key);
  return value;
}
/** Rupees from a request, as whole paise. */
export function money(value) {
  valid(Number.isFinite(value),'Use a numeric amount');
  const minor=int(Math.round(value*100),1,1000000000,'amount');
  valid(minor/100===value,'Use at most two decimal places');
  return minor;
}
export function str(value,key,n=128) {
  valid(typeof value==='string' && value.trim().length>0 && value.length<=n, 'Invalid '+key);
  return value;
}
// Accept existing aliases, but never silently discard null or conflicting values.
export function field(obj,name,alias,fallback) {
  if(Object.hasOwn(obj,name)) {
    valid(!Object.hasOwn(obj,alias) || obj[name]===obj[alias],'Conflicting '+name);
    return obj[name];
  }
  return Object.hasOwn(obj,alias)?obj[alias]:fallback;
}
export function coords(p) {
  valid(p,'Expected valid lat and lng');
  const lat=field(p,'lat','latitude'),lng=field(p,'lng','longitude');
  valid(Number.isFinite(lat) && Math.abs(lat)<=90 &&
    Number.isFinite(lng) && Math.abs(lng)<=180, 'Expected valid lat and lng');
  return {lat,lng};
}
export function xyz({lat,lng}) {
  const a=lat*Math.PI/180, b=lng*Math.PI/180;
  return [Math.cos(a)*Math.cos(b), Math.cos(a)*Math.sin(b), Math.sin(a)];
}
export function meters(a,b) {
  const u=xyz(a), v=xyz(b);
  return 12742000*Math.asin(Math.min(1,Math.hypot(...u.map((x,i)=>x-v[i]))/2));
}
// Same distance adjustment and speed for the live ETA and the pickup baseline.
export const travelSeconds=distance=>Math.ceil(distance*1.25/5.56);
export function response(body,status=200) {
  return Response.json(body,{status,headers:{'cache-control':'no-store'}});
}
export const uid=()=>crypto.randomUUID();
// Use the database clock for checks that can wait behind a competing transaction.
export const NOW="(CAST(strftime('%s','now') AS INTEGER)*1000 + CAST(substr(strftime('%f','now'),4,3) AS INTEGER))";
export const sql=(db,query,...values)=>values.length ? db.prepare(query).bind(...values) : db.prepare(query);
export const one=(db,query,...args)=>sql(db,query,...args).first();
export const rows=async(db,query,...args)=>(await sql(db,query,...args).all()).results;
export const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
export async function readBody(req) {
  const max=65536;
  const reader=req.body?.getReader();
  check(Number(req.headers.get('content-length'))<=max,413,'BODY_TOO_LARGE','Maximum 64 KiB');
  let buf;
  let size=0;
  while (reader) {
    const {value,done}=await reader.read();
    if (done) break;
    size+=value.length;
    if (size>max) {
      await reader.cancel();
      throw new HttpError(413,'BODY_TOO_LARGE','Maximum 64 KiB');
    }
    // Typical JSON requests fit in one chunk. Preserve the exact webhook bytes.
    if(!buf) buf=value;
    else {
      if(buf.length<max) {
        const first=buf;
        buf=new Uint8Array(max);
        buf.set(first);
      }
      buf.set(value,size-value.length);
    }
  }
  return buf?.subarray(0,size)??new Uint8Array();
}
export function parseBody(bytes) {
  let obj;
  try { obj=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes)); }
  catch { throw new HttpError(400,'INVALID_JSON','Expected a JSON object'); }
  valid(obj && typeof obj==='object' && !Array.isArray(obj),'Expected a JSON object');
  return obj;
}
