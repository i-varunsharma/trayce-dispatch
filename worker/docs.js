const string={type:'string'},integer={type:'integer'},number={type:'number'};
const money={...number,minimum:0.01,maximum:10000000,multipleOf:0.01};
const count={...integer,minimum:0,maximum:500};
const object=(properties,required=Object.keys(properties))=>({type:'object',properties,required});
const array=items=>({type:'array',items});
const point=object({lat:{type:'number',minimum:-90,maximum:90},lng:{type:'number',minimum:-180,maximum:180}});
const samplePoint={lat:28.6139,lng:77.209};
const actorSchema=object({id:string,token:string});
const receipt=object({id:string,status:string,total:money,paid:{type:'boolean'},rider_id:{type:'string',nullable:true},
  restaurant_id:string,customer_id:string,delivery_location:point,eta_seconds:{type:'integer',nullable:true},rider_location:{...point,nullable:true}},['id','status','total']);
const duration={...integer,minimum:0,nullable:true};
const delayFields={
  stage:string,delay_reason:string,order_age_seconds:duration,stage_age_seconds:duration,
  food_ready_seconds:{...duration,description:'Time from READY until pickup, cancellation or now.'},
  assignment_wait_seconds:{...duration,description:'Current search only, starting at readiness or the last assignment revocation.'},
  last_ping_age_seconds:duration,expired_offers:integer,threshold_seconds:duration,
  is_delayed:{type:'boolean',nullable:true,description:'Operational threshold reached. Null if timing is unknown.'},
  delay_category:string,verified_root_cause:{...string,nullable:true}
};
const paths={};
const errorContent={'application/json':{schema:object({error:object({code:string,message:string})})}};
const errors={400:'Malformed JSON or invalid input',401:'Missing or invalid credentials',
  403:'Action forbidden',404:'Resource not found',409:'Conflict with current state',
  413:'Body exceeds 64 KiB',422:'Payment amount differs from order total',429:'Rate limit reached',503:'Worker, database or support evidence unavailable'};
function operation(method,path,summary,description,out,opts={}) {
  const parameters=Array.from(path.matchAll(/\{(\w+)\}/g),m=>({name:m[1],in:'path',required:true,schema:string}));
  if(opts.header) parameters.push({name:opts.header,in:'header',required:true,schema:string});
  const ok={description:'Success',content:{[opts.sse?'text/event-stream':'application/json']:{schema:out}}};
  const entry={summary,description,parameters,security:opts.public?[]:[{bearerAuth:[]}],
    responses:{[opts.created?'201':'200']:ok,default:{description:'Request error',content:errorContent}}};
  const codes=new Set(opts.errors);
  if(!opts.public) [401,403,404,429].forEach(code=>codes.add(code));
  if(method==='post') [400,413,429].forEach(code=>codes.add(code));
  for(const code of codes) entry.responses[code]={description:errors[code],content:errorContent};
  if(opts.retry) entry.responses['200']=ok;
  if(opts.body) entry.requestBody={required:true,content:{'application/json':{schema:opts.body,example:opts.example}}};
  paths[path]={[method]:entry};
}
operation('post','/api/eval/actors','Create test actors','Evaluation only. Tokens last 24 hours. Use synthetic data. 60 requests per minute per direct peer.',
  object({riders:array(object({id:string,token:string,capacity:integer})),restaurants:array(actorSchema),customers:array(actorSchema)}),
  {public:true,created:true,errors:[404],body:object({riders:count,restaurants:count,customers:count,near:point,
    rider_capacity:{...integer,minimum:1,maximum:10,default:2}},['riders','restaurants','customers','near']),
    example:{riders:2,restaurants:1,customers:1,near:samplePoint,rider_capacity:2}});
operation('post','/api/orders','Place order','Customer. Supply a total or fully priced items. A supplied total may exceed the item sum for fees and tax, but not fall below it. Address text is accepted but not geocoded or stored. Without delivery_location the customer location is used. Coordinates also accept latitude and longitude. A retry with the same key and payload returns 200. A different payload returns 409.',receipt,
  {created:true,retry:true,errors:[409],header:'Idempotency-Key',body:{...object({restaurant_id:string,total:money,
    items:{...array(object({name:string,price:money,quantity:{...integer,minimum:1,maximum:1000,default:1}},['name'])),
      minItems:1,maxItems:100},delivery_location:point,delivery_address:{oneOf:[string,point]}},['restaurant_id']),
    anyOf:[{required:['total']},{required:['items'],properties:{items:{type:'array',items:{type:'object',required:['price']}}}}]},
    example:{restaurant_id:'RESTAURANT_ID',items:[{name:'Thali',quantity:1,price:180}],delivery_location:samplePoint}});
operation('post','/api/payments/webhook','Confirm payment','Provider. X-Signature is t=UNIX_SECONDS,v1=HEX_HMAC_SHA256(t + dot + raw body). Five-minute tolerance. The first matching receipt is recorded even after cancellation. A late receipt returns 200 with paid=true and status=CANCELLED for reconciliation. Replays or a second payment return 409. 2400 requests per minute per direct peer.',
  {...receipt,properties:{...receipt.properties,received:{type:'boolean'}},required:[...receipt.required,'received','paid']},
  {public:true,errors:[401,404,409,422],header:'X-Signature',body:object({id:string,type:{type:'string',enum:['payment.succeeded']},data:object({order_id:string,amount:money})}),
  example:{id:'evt_1',type:'payment.succeeded',data:{order_id:'ORDER_ID',amount:180}}});
operation('post','/api/orders/{id}/status','Advance or cancel','Restaurant accepts paid orders and marks them ready. Assigned rider picks up and delivers. Customer may cancel before READY. Restaurant or admin may cancel until pickup.',receipt,
  {errors:[409],body:object({status:{type:'string',enum:['ACCEPTED','READY','PICKED_UP','DELIVERED','CANCELLED']}}),example:{status:'ACCEPTED'}});
operation('post','/api/riders/{id}/location','Send GPS ping','Rider. Every five seconds. Silent for 60 seconds means offline.',object({id:string,seen_ms:integer}),{body:point,example:samplePoint});
operation('get','/api/riders/{id}/offers','List live offers','Rider. Each offer expires in 30 seconds.',object({offers:array(object({offer_id:string,order_id:string,expires_ms:integer,radius_m:integer}))}));
operation('post','/api/riders/{id}/offers/{offerId}/accept','Accept offer','Rider. Send an empty body or a JSON object. Expired, full, offline and duplicate accepts return 409.',receipt,{errors:[409]});
operation('get','/api/orders/{id}','Get order','Order participants or admin. ETA in seconds and ISO time. Null if unknown.',receipt);
operation('get','/api/orders/{id}/track','Live tracking','Customer or admin. Each default SSE message event (onmessage) contains the current JSON snapshot. Reconnect for latest state. Streams close on terminal status or token expiry. Stale rider coordinates are last known only, with online=false and no ETA.',string,{sse:true});
operation('post','/api/support/ask','Order support','Customer or admin. Returns verified order facts and operational timing. Tool selection uses Gemini when configured with local fallback. Only authorized database facts are rendered. A threshold is not a promised delivery deadline.',
  object({answer:string,status:string,order_id:string,intent:string,selected_tool:string,source:{type:'string',enum:['gemini','local']},eta_seconds:{...integer,nullable:true},location:{...point,nullable:true},tool_calls:array(string),...delayFields},['answer','status','delay_reason','tool_calls']),
  {errors:[503],body:object({order_id:string,question:string}),example:{order_id:'ORDER_ID',question:'Why is my order late?'}});
operation('get','/api/admin/delays','Review open orders','Admin. Oldest updates first, up to 200 records. age_seconds measures time since the last update.',
  object({orders:array(object({id:string,status:string,age_seconds:integer,...delayFields},['id','status','delay_reason','age_seconds']))}));
operation('get','/health','Readiness','Database and worker readiness, queued jobs and stalled work. HTTP 503 while unavailable.',object({ok:{type:'boolean'},queued:integer,worker:{type:'boolean'},stalled:{type:'boolean'}}),{public:true});
paths['/health'].get.responses[503]={description:'Database unavailable, worker missing or dispatch stalled',content:{'application/json':{schema:object({ok:{type:'boolean'},queued:{...integer,nullable:true}})}}};
export const spec={openapi:'3.0.3',info:{title:'Trayce',version:'1.0.0',description:'Dispatch and live tracking API. Evaluation sandbox for synthetic data only.'},
  paths,components:{securitySchemes:{bearerAuth:{type:'http',scheme:'bearer',bearerFormat:'JWT'}}}};
export const docs=`<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Trayce · API</title><style>
body{margin:0 auto;max-width:1080px;padding:30px 5%;font:16px/1.5 system-ui;color:#212526}
header{display:flex;gap:16px;align-items:center;justify-content:space-between;flex-wrap:wrap}
h1{color:#bc3025;letter-spacing:-1px;margin:0} a{color:#166455} .note{color:#4f5559}
details{padding:14px 0;border-bottom:1px solid #d7dfdd}summary{cursor:pointer;overflow-wrap:anywhere}
b{display:inline-block;min-width:60px;color:#ab321d} code{font-weight:600}
pre{background:#f4f6f5;padding:16px;overflow:auto} #swagger-ui{max-width:100%}
</style></head><body><header><h1>Trayce</h1><a href="/openapi.json">OpenAPI 3.0.3 JSON</a></header>
<p class="note">Dispatch &amp; tracking API · Evaluation sandbox · Use synthetic data only</p>
<div id="fallback">${Object.entries(paths).map(([path,api])=>{
  const [method,e]=Object.entries(api)[0];
  return '<details><summary><b>'+method.toUpperCase()+'</b> <code>'+path+'</code> &nbsp; '+e.summary+
    '</summary><p>'+e.description+'</p><pre>'+JSON.stringify(e,null,2)+'</pre></details>';
}).join('')}</div><div id="swagger-ui"></div>
<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/swagger-ui-dist@5.17.14/swagger-ui.css">
<script src="https://cdn.jsdelivr.net/npm/swagger-ui-dist@5.17.14/swagger-ui-bundle.js"></script>
<script>if(window.SwaggerUIBundle){SwaggerUIBundle({url:'/openapi.json',dom_id:'#swagger-ui',validatorUrl:null,onComplete:()=>document.getElementById('fallback').hidden=true})}</script></body></html>`;
