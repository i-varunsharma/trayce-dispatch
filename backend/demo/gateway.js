// Request checks and forwarding for the live demo runner, which serves this computer only.
import {Readable} from 'node:stream';
import {HttpError,check,parseBody} from '../api/common.js';

const MAX_BODY=4096;
export function loopback(url) {
  try { return ['127.0.0.1','localhost','[::1]'].includes(new URL(url).hostname); }
  catch { return false; }
}
/** Other sites open in the same browser must not reach a local port. */
export function localOnly(req) {
  check(loopback('http://'+req.headers.host) && (!req.headers.origin || loopback(req.headers.origin)),
    403,'FORBIDDEN','Local use only');
}
export function sendJson(res,status,body) {
  res.writeHead(status,{'content-type':'application/json','cache-control':'no-store'});
  res.end(JSON.stringify(body));
}
export async function readJson(req) {
  const chunks=[];
  let size=0;
  for await(const chunk of req) {
    size+=chunk.length;
    check(size<=MAX_BODY,413,'BODY_TOO_LARGE','Request too large');
    chunks.push(chunk);
  }
  return parseBody(Buffer.concat(chunks));
}
/** Sends one request to the backend with a token the browser never sees, and streams the answer back. */
export async function relay(res,url,{token,method='GET',body,headers={},signal,unavailable}) {
  let upstream;
  try {
    upstream=await fetch(url,{method,signal,body,
      headers:{...headers,authorization:'Bearer '+token,'content-type':'application/json'}});
  } catch {
    if(res.destroyed) return;
    throw new HttpError(503,...unavailable);
  }
  res.writeHead(upstream.status,{'content-type':upstream.headers.get('content-type')??'application/json',
    'cache-control':'no-store, no-transform','x-accel-buffering':'no'});
  Readable.fromWeb(upstream.body).on('error',()=>res.destroy()).pipe(res);
}
/** Errors from the backend keep their own status and code. Anything unexpected is hidden. */
export function sendError(res,err,label) {
  if(res.headersSent || res.destroyed) return res.destroy();
  const known=err instanceof HttpError || (err.status>=400 && err.status<500 && err.data?.error);
  const {code,message}=err.data?.error??err;
  if(!known) console.error(label+' request failed:',err.message);
  sendJson(res,known?err.status:500,{error:known?{code,message}:{code:'INTERNAL',message:'Unexpected error'}});
}
