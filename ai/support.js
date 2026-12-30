import {answer} from './answers.js';
import {owner} from '../backend/api/orders.js';
import {trackingRow,snapshotFromRow} from '../backend/api/tracking.js';
import {classifyDelay,delayColumns} from '../backend/api/delays.js';
import {selectTool} from './gemini.js';
import {HttpError,one,rows, str, NOW} from '../backend/api/common.js';
import {allow} from '../backend/api/auth.js';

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
function trackingFields(order) {
  const {eta_seconds,rider_location}=snapshotFromRow(order);
  return {eta_seconds,location:rider_location};
}
const intents={get_order:'location',get_tracking:'location',get_delay_evidence:'delay',get_order_history:'history'};
export async function ask(db,a,b,env={}) {
  allow(a,'customer','admin');
  const id=str(b.order_id,'order_id'), question=str(b.question??b.message,'question',512);
  try {
    const started=performance.now();
    // Check ownership before any network call. Release the read snapshot while waiting.
    if(env.GEMINI_API_KEY) owner(a,await one(db,'SELECT customer_id FROM orders WHERE id=?',id));
    const selected=await selectTool(env,question,started);
    const intent=selected?intents[selected]:classify(question);
    const requested=selected??({history:'get_order_history',location:'get_tracking',delay:'get_delay_evidence'}[intent]??'get_order');
    // Always obtain one fresh authorized row. Shared response fields are
    // projections of this snapshot, independent of the model's tool choice.
    const order=await trackingRow(db,a,id,true,requested==='get_order_history');
    const calls=['get_order'];
    const tools={
      get_tracking:()=>trackingFields(order),
      get_delay_evidence:()=>classifyDelay(order),
      get_order_history:()=>JSON.parse(order.recent_events)
    };
    let evidence;
    if(requested!=='get_order') {
      evidence=tools[requested]();
      calls.push(requested);
    }
    const tracking=requested==='get_tracking'?evidence:trackingFields(order);
    const assessment=requested==='get_delay_evidence'?evidence:classifyDelay(order);
    const history=requested==='get_order_history'?evidence:null;
    // Only a search the dispatcher ended has a null due time in this state.
    const gaveUp=order.status==='READY' && !order.rider_id && order.due_ms===null;
    return {order_id:id,intent,status:order.status,...assessment,...tracking,
      tool_calls:calls,selected_tool:requested,source:selected?'gemini':'local',
      answer:answer(question,order.status,assessment,tracking,intent,history,gaveUp)};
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
