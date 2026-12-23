import {trackingRow,snapshotFromRow} from './tracking.js';
import {classifyDelay,delayColumns} from './delays.js';
import {rows, str, NOW} from './common.js';
import {allow} from './auth.js';

// The local intent classifier changes wording only. Order facts come from SQLite.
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
const explanations={
  CLOSED:'The order is closed.', PAYMENT_PENDING:'Payment confirmation is pending.',
  AWAITING_RESTAURANT:'The restaurant has not accepted yet.',
  PREPARING:'The restaurant has not marked the food ready yet.',
  AWAITING_RIDER:'No rider is currently assigned.', LOCATION_STALE:'The last rider ping is stale.',
  AWAITING_PICKUP:'A rider is assigned. Pickup is pending.', IN_TRANSIT:'The rider has picked up your order.'
};
function durationText(seconds) {
  if(seconds<60) return seconds+' s';
  const remainder=seconds%60;
  return Math.floor(seconds/60)+' min'+(remainder?' '+remainder+' s':'');
}
function explainDelay(d) {
  if(d.stage==='CLOSED') return '';
  if(d.delay_category==='LOCATION_STALE')
    return ` The last rider update was ${durationText(d.last_ping_age_seconds)} ago. The cause is unconfirmed.`;
  const ready=d.stage==='AWAITING_RIDER' && d.food_ready_seconds!==null
    ? ` Food has been ready for ${durationText(d.food_ready_seconds)}.` : '';
  const offers=ready && d.expired_offers>0
    ? ` ${d.expired_offers} delivery ${d.expired_offers===1?'offer has':'offers have'} expired.` : '';
  const label=d.stage==='AWAITING_RIDER'?'The current rider search':'This stage';
  const duration=d.stage_age_seconds===null ? '' : ` ${label} has lasted ${durationText(d.stage_age_seconds)}.`;
  const assessment=d.is_delayed===null?'There is insufficient timing evidence to assess this stage.'
    : d.is_delayed?'This stage has reached its operational delay threshold. The cause is unconfirmed.'
    : 'This stage is within its operational threshold.';
  return ready+offers+duration+' '+assessment+' No delivery deadline is on file.';
}
export async function ask(db,a,b) {
  allow(a,'customer','admin');
  const id=str(b.order_id,'order_id'), question=str(b.question??b.message,'question',512);
  const intent=classify(question);
  const calls=[];
  const tools={
    get_order:()=>trackingRow(db,a,id,true),
    get_tracking:o=>{
      const snap=snapshotFromRow(o);
      return {eta_seconds:snap.eta_seconds,location:snap.rider_location};
    },
    classify_delay:o=>classifyDelay(o)
  };
  async function call(name,input) {
    calls.push(name);
    return tools[name](input);
  }
  const o=await call('get_order');
  const tracking=await call('get_tracking',o);
  const assessment=await call('classify_delay',o);
  const loc=tracking.location;
  const position=loc?.online?` Last rider ping at ${loc.lat.toFixed(5)}, ${loc.lng.toFixed(5)}.`:'';
  const eta=tracking.eta_seconds>0 ? ' Estimated arrival in '+Math.ceil(tracking.eta_seconds/60)+' min.' : '';
  const caveat=intent==='delay'?explainDelay(assessment):'';
  const help=intent==='unknown'?' I can answer order status and delay questions.':'';
  return {order_id:id,intent,status:o.status,...assessment,tool_calls:calls,...tracking,
    answer:`Order ${o.id} is ${o.status}. ${explanations[assessment.delay_reason]}${position}${eta}${caveat}${help}`};
}
export async function ops(db,a) {
  allow(a,'admin');
  const orders=await rows(db,`SELECT o.id,o.status,o.payment_id,o.rider_id,o.updated_ms,r.seen_ms,
    o.created_ms,o.ready_ms,o.pickup_estimate_seconds,${delayColumns},
    ${NOW} AS now_ms FROM orders o LEFT JOIN actors r ON r.id=o.rider_id
    WHERE o.status IN ('PLACED','ACCEPTED','READY','PICKED_UP') ORDER BY o.updated_ms LIMIT 200`);
  return {orders:orders.map(o=>({id:o.id,status:o.status,age_seconds:Math.floor((o.now_ms-o.updated_ms)/1000),
    ...classifyDelay(o)}))};
}
