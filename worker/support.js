import {snapshot} from './tracking.js';
import {one, rows, str, NOW} from './common.js';
import {allow} from './auth.js';

// A tiny multinomial naive Bayes intent model. No external API key or private
// order history is needed. The classifier can select tools but cannot set facts.
const corpus={
  location:['where is my order','where is the rider','track order location','when will food arrive',
    'how long until delivery','order status eta','mera order kahan hai','kab aayega'],
  delay:['why is it late','why is my order taking so long','where is the delay',
    'why is my food delayed','what is the reason for delay','late kyu hai','der kyun ho rahi hai']
};
const words=s=>(s.toLowerCase().match(/[a-z]+/g)||[]).filter(w=>!['the','is','my','it','a','for','hai'].includes(w));
const samples=Object.entries(corpus).map(([label,phrases])=>[label,words(phrases.join(' '))]);
const vocab=new Set(samples.flatMap(([,w])=>w));
function classify(question) {
  const tokens=words(question).filter(t=>vocab.has(t));
  if (!tokens.length) return 'unknown';
  const scores=samples.map(([label,training])=>[label,tokens.reduce((total,t)=>
    total+Math.log((1+training.filter(x=>x===t).length)/(training.length+vocab.size)),0)]);
  return scores.sort((a,b)=>b[1]-a[1])[0][0];
}
export function reason(o) {
  if(['CANCELLED','DELIVERED'].includes(o.status)) return 'CLOSED';
  if(!o.paid) return 'PAYMENT_PENDING';
  if(o.status==='PLACED') return 'AWAITING_RESTAURANT';
  if(o.status==='ACCEPTED') return 'PREPARING';
  if(!o.rider_id) return 'AWAITING_RIDER';
  if(!o.rider_location?.online) return 'LOCATION_STALE';
  return o.status==='READY'?'AWAITING_PICKUP':'IN_TRANSIT';
}
const explanations={
  CLOSED:'The order is closed.', PAYMENT_PENDING:'Payment confirmation is pending.',
  AWAITING_RESTAURANT:'The restaurant has not accepted yet.',
  PREPARING:'The restaurant has not marked the food ready yet.',
  AWAITING_RIDER:'No rider has accepted yet.', LOCATION_STALE:'The last rider ping is stale.',
  AWAITING_PICKUP:'A rider is assigned. Pickup is pending.', IN_TRANSIT:'The rider has picked up your order.'
};
export async function ask(db,a,b) {
  allow(a,'customer','admin');
  const id=str(b.order_id,'order_id'), question=str(b.question??b.message,'question',512);
  const intent=classify(question);
  const calls=[];
  const tools={
    get_order:()=>snapshot(db,a,id),
    get_tracking:o=>({eta_seconds:o.eta_seconds,location:o.rider_location}),
    classify_delay:o=>reason(o)
  };
  async function call(name,input) {
    calls.push(name);
    return tools[name](input);
  }
  const o=await call('get_order');
  const tracking=await call('get_tracking',o);
  const code=await call('classify_delay',o);
  const loc=tracking.location;
  const position=loc?.online?` Last rider ping at ${loc.lat.toFixed(5)}, ${loc.lng.toFixed(5)}.`:'';
  const eta=tracking.eta_seconds>0 ? ' Estimated arrival in '+Math.ceil(tracking.eta_seconds/60)+' min.' : '';
  const caveat=intent==='delay'?' There is no verified cause or promised delivery deadline on file.':'';
  const help=intent==='unknown'?' I can answer order status and delay questions.':'';
  return {order_id:id,intent,status:o.status,delay_reason:code,tool_calls:calls,...tracking,
    answer:`Order ${o.id} is ${o.status}. ${explanations[code]}${position}${eta}${caveat}${help}`};
}
export async function ops(db,a) {
  allow(a,'admin');
  const orders=await rows(db,`SELECT o.id,o.status,o.payment_id,o.rider_id,o.updated_ms,r.seen_ms,
    ${NOW} AS now_ms FROM orders o LEFT JOIN actors r ON r.id=o.rider_id
    WHERE o.status IN ('PLACED','ACCEPTED','READY','PICKED_UP') ORDER BY o.updated_ms LIMIT 200`);
  return {orders:orders.map(o=>({id:o.id,status:o.status,age_seconds:Math.floor((o.now_ms-o.updated_ms)/1000),
    delay_reason:reason({...o,paid:!!o.payment_id,rider_location:{online:o.seen_ms>o.now_ms-60000}})}))};
}
