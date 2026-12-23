import {owner} from './orders.js';
import {trackingRow,snapshotFromRow} from './tracking.js';
import {classifyDelay,delayColumns} from './delays.js';
import {selectTool} from './gemini.js';
import {HttpError,one,rows, str, NOW} from './common.js';
import {allow} from './auth.js';

// The local intent classifier changes wording only. Order facts come from SQLite.
const corpus={
  location:['where is my order','where is the rider','track order location','when will food arrive',
    'how long until delivery','order status eta','mera order kahan hai','kab aayega','khana kaha hai','मेरा ऑर्डर कहाँ है','खाना कब आएगा','राइडर कहां है'],
  delay:['why is it late','why is my order taking so long','where is the delay',
    'why is my food delayed','what is the reason for delay','late kyu hai','der kyun ho rahi hai','इतनी देर क्यों हो रही है','ऑर्डर लेट क्यों है'],
  history:['history timeline events','what happened so far','ab tak kya hua','इतिहास अब तक क्या हुआ']
};
const words=s=>(s.toLowerCase().match(/[\p{L}\p{M}]+/gu)||[]).filter(w=>!['the','is','my','it','a','for','hai'].includes(w));
const samples=Object.entries(corpus).map(([label,phrases])=>{
  const tokens=words(phrases.join(' ')),counts=new Map();
  for(const word of tokens) counts.set(word,(counts.get(word)??0)+1);
  return [label,tokens,counts];
});
const vocab=new Set(samples.flatMap(([,w])=>w));
function classify(question) {
  const tokens=words(question).filter(t=>vocab.has(t));
  if (!tokens.length) return 'unknown';
  const scores=samples.map(([label,training,counts])=>[label,tokens.reduce((total,t)=>
    total+Math.log((1+(counts.get(t)??0))/(training.length+vocab.size)),0)]);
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
const intents={get_order:'location',get_tracking:'location',get_delay_evidence:'delay',get_order_history:'history'};
export async function ask(db,a,b,env={}) {
  allow(a,'customer','admin');
  const id=str(b.order_id,'order_id'), question=str(b.question??b.message,'question',512);
  try {
    // Check ownership before any network call. Release the read snapshot while waiting.
    if(env.GEMINI_API_KEY) owner(a,await one(db,'SELECT customer_id FROM orders WHERE id=?',id));
    const selected=await selectTool(env,question);
    const intent=selected?intents[selected]:classify(question);
    const calls=[];
    // Every response includes verified status, tracking and delay fields for API compatibility.
    // The chosen tool determines which evidence is explained, with optional history.
    const tools={
      get_order:()=>trackingRow(db,a,id,true,intent==='history'),
      get_tracking:o=>{
        const snap=snapshotFromRow(o);
        return {eta_seconds:snap.eta_seconds,location:snap.rider_location};
      },
      get_delay_evidence:o=>classifyDelay(o),
      get_order_history:o=>JSON.parse(o.recent_events)
    };
    async function run(name,input) {
      const result=await tools[name](input);
      calls.push(name);
      return result;
    }
    const o=await run('get_order');
    const requested=selected??({history:'get_order_history',location:'get_tracking',delay:'get_delay_evidence'}[intent]??'get_order');
    const result=requested==='get_order'?o:await run(requested,o);
    const tracking=requested==='get_tracking'?result:await run('get_tracking',o);
    const assessment=requested==='get_delay_evidence'?result:await run('get_delay_evidence',o);
    const history=requested==='get_order_history'?result:null;
    const loc=tracking.location;
    const position=loc?.online?` Last rider ping at ${loc.lat.toFixed(5)}, ${loc.lng.toFixed(5)}.`:'';
    const eta=tracking.eta_seconds>0 ? ' Estimated arrival in '+Math.ceil(tracking.eta_seconds/60)+' min.'
      : tracking.eta_seconds===null && assessment.stage!=='CLOSED'?' ETA unavailable.':'';
    const detail=intent==='delay'?explainDelay(assessment)
      : history?history.length?' Recent events, newest first: '+history.join(', ')+'.':' No events recorded.'
      : intent==='unknown'?' I can answer order status and delay questions.':'';
    let answer=`Order ${o.id} is ${o.status}. ${explanations[assessment.delay_reason]}${position}${eta}${detail}`;
    if(/[ऀ-ॿ]/u.test(question) || /\b(mera|kab|kyu|kyun|kahan|kaha|hai|der|khana)\b/i.test(question)) {
      const hi=/[ऀ-ॿ]/u.test(question);
      const say=(h,z)=>hi?h:z;
      answer=say('ऑर्डर की स्थिति','Order ka status')+' '+o.status+'. '+assessment.stage+'.';
      if(loc?.online) answer+=position;
      if(assessment.stage!=='CLOSED') answer+=tracking.eta_seconds===null?say(' अनुमान उपलब्ध नहीं है।',' ETA abhi pata nahi hai.')
        :say(' अनुमानित मिनट ',' Estimated minutes ')+Math.ceil(tracking.eta_seconds/60)+'.';
      if(intent==='delay' && assessment.stage!=='CLOSED') {
        answer+=' '+assessment.delay_category+'.';
        if(assessment.stage_age_seconds!==null) answer+=say(' इस चरण में ',' Is stage mein ')+durationText(assessment.stage_age_seconds)+'.';
        answer+=say(' असली कारण की पुष्टि नहीं हुई है।',' Asli wajah confirm nahi hui hai.');
      }
      if(history) answer+=detail;
    }
    return {order_id:id,intent,status:o.status,...assessment,tool_calls:calls,...tracking,
      source:selected?'gemini':'local',answer};
  } catch(err) {
    if(err instanceof HttpError) throw err;
    throw new HttpError(503,'SUPPORT_UNAVAILABLE','Order evidence is unavailable');
  }
}
export async function ops(db,a) {
  allow(a,'admin');
  const orders=await rows(db,`SELECT o.id,o.status,o.payment_id,o.rider_id,o.updated_ms,r.seen_ms,
    o.created_ms,o.ready_ms,o.pickup_estimate_seconds,${delayColumns},
    ${NOW} AS now_ms FROM orders o INDEXED BY open_by_update LEFT JOIN actors r ON r.id=o.rider_id
    WHERE o.status IN ('PLACED','ACCEPTED','READY','PICKED_UP') ORDER BY o.updated_ms,o.id LIMIT 200`);
  return {orders:orders.map(o=>({id:o.id,status:o.status,age_seconds:Math.floor((o.now_ms-o.updated_ms)/1000),
    ...classifyDelay(o)}))};
}
