const string={type:'string'},integer={type:'integer'},number={type:'number'};
const object=(properties,required=Object.keys(properties))=>({type:'object',properties,required});
const array=items=>({type:'array',items});
const point=object({lat:{type:'number',minimum:-90,maximum:90},lng:{type:'number',minimum:-180,maximum:180}});
const samplePoint={lat:28.6139,lng:77.209};
const actorSchema=object({id:string,token:string});
const receipt=object({id:string,status:string,total:number,paid:{type:'boolean'},rider_id:{type:'string',nullable:true},
  restaurant_id:string,customer_id:string,delivery_location:point,eta_seconds:{type:'integer',nullable:true},rider_location:{...point,nullable:true}},['id','status','total']);
const paths={};
function operation(method,path,summary,description,out,opts={}) {
  const parameters=Array.from(path.matchAll(/\{(\w+)\}/g),m=>({name:m[1],in:'path',required:true,schema:string}));
  if(opts.header) parameters.push({name:opts.header,in:'header',required:true,schema:string});
  const ok={description:'Success',content:{[opts.sse?'text/event-stream':'application/json']:{schema:out}}};
  const entry={summary,description,parameters,security:opts.public?[]:[{bearerAuth:[]}],
    responses:{[opts.created?'201':'200']:ok,default:{description:'Request error',content:{'application/json':{
      schema:object({error:object({code:string,message:string})})}}}}};
  if(opts.retry) entry.responses['200']=ok;
  if(opts.body) entry.requestBody={required:true,content:{'application/json':{schema:opts.body,example:opts.example}}};
  paths[path]={[method]:entry};
}
operation('post','/api/eval/actors','Create test actors','Evaluation only. Tokens last 24 hours. Use synthetic data.',
  object({riders:array(object({id:string,token:string,capacity:integer})),restaurants:array(actorSchema),customers:array(actorSchema)}),
  {public:true,created:true,body:object({riders:integer,restaurants:integer,customers:integer,near:point,rider_capacity:integer}),
    example:{riders:2,restaurants:1,customers:1,near:samplePoint,rider_capacity:2}});
operation('post','/api/orders','Place order','Customer. Supply a total or priced items. Money uses two decimal places. A retry returns the existing order.',receipt,
  {created:true,retry:true,header:'Idempotency-Key',body:object({restaurant_id:string,total:number,
    items:array(object({name:string,price:number,quantity:integer},['name'])),delivery_location:point},['restaurant_id']),
    example:{restaurant_id:'RESTAURANT_ID',items:[{name:'Thali',quantity:1,price:180}],delivery_location:samplePoint}});
operation('post','/api/payments/webhook','Confirm payment','Provider. X-Signature is t=UNIX_SECONDS,v1=HEX_HMAC_SHA256(t + dot + raw body). Five-minute tolerance. Replay returns 409.',receipt,
  {public:true,header:'X-Signature',body:object({id:string,type:{type:'string',enum:['payment.succeeded']},data:object({order_id:string,amount:number})}),
  example:{id:'evt_1',type:'payment.succeeded',data:{order_id:'ORDER_ID',amount:180}}});
operation('post','/api/orders/{id}/status','Advance or cancel','Restaurant accepts paid orders and marks them ready. Assigned rider picks up and delivers. Customer may cancel before READY. Restaurant or admin may cancel until pickup.',receipt,
  {body:object({status:{type:'string',enum:['ACCEPTED','READY','PICKED_UP','DELIVERED','CANCELLED']}}),example:{status:'ACCEPTED'}});
operation('post','/api/riders/{id}/location','Send GPS ping','Rider. Every five seconds. Silent for 60 seconds means offline.',object({id:string,seen_ms:integer}),{body:point,example:samplePoint});
operation('get','/api/riders/{id}/offers','List live offers','Rider. Each offer expires in 30 seconds.',object({offers:array(object({offer_id:string,order_id:string,expires_ms:integer,radius_m:integer}))}));
operation('post','/api/riders/{id}/offers/{offerId}/accept','Accept offer','Rider. Expired, full, offline and duplicate accepts return 409.',receipt);
operation('get','/api/orders/{id}','Get order','Order participants or admin. ETA in seconds and ISO time. Null if unknown.',receipt);
operation('get','/api/orders/{id}/track','Live tracking','Customer or admin. SSE event order contains the current JSON snapshot. Reconnect for latest state.',string,{sse:true});
operation('post','/api/support/ask','Order support','Customer or admin. Looks up the order, location and recorded delay stage.',object({answer:string,status:string,delay_reason:string,tool_calls:array(string)}),
  {body:object({order_id:string,question:string}),example:{order_id:'ORDER_ID',question:'Why is my order late?'}});
operation('get','/api/admin/delays','Review open orders','Admin. Oldest updates first, up to 200 records.',object({orders:array(object({id:string,status:string,delay_reason:string,age_seconds:integer}))}));
operation('get','/health','Readiness','Database availability and pending dispatch count.',object({ok:{type:'boolean'},queued:integer}),{public:true});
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
