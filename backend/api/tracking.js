import {one, rows, meters, NOW, travelSeconds} from './common.js';
import {SEARCH_RETRIES,owner,orderJson,searchEnded} from './orders.js';
import {classifyDelay,delayColumns} from './delays.js';

const columns=`o.*,s.lat AS shop_lat,s.lng AS shop_lng,
    r.lat AS rider_lat,r.lng AS rider_lng,r.seen_ms,${NOW} AS now_ms,
    (SELECT n.name FROM accounts n WHERE n.id=o.restaurant_id) AS shop_name`;
const joined=`orders o JOIN actors s ON s.id=o.restaurant_id
    LEFT JOIN actors r ON r.id=o.rider_id`;
export function terminal(o) { return ['DELIVERED','CANCELLED'].includes(o.status); }
export async function trackingRow(db,a,id,withDelays=false,history=false) {
  const events=history?`, (SELECT json_group_array(event_type) FROM
    (SELECT event_type FROM order_events WHERE order_id=o.id ORDER BY occurred_ms DESC,id DESC LIMIT 6)) AS recent_events`:'';
  return owner(a,await one(db,`SELECT ${columns}${withDelays?', '+delayColumns:''}${events}
    FROM ${joined} WHERE o.id=?`,id));
}
/** The caller's own orders: first those that need someone to act, then the other open ones, then the closed ones.
 *  An admin sees everyone's on their side, with the delay check. */
export async function orderList(db,a) {
  const admin=a.role==='admin';
  const mine='WHERE n.account=?'+(admin?'':` AND n.${a.role}_id=?`);
  const sort=t=>`ORDER BY ${t}.status IN ('DELIVERED','CANCELLED'),
    ${t}.status='READY' AND ${t}.rider_id IS NULL AND ${t}.due_ms IS NULL DESC,${t}.updated_ms DESC,${t}.id`;
  const found=await rows(db,`SELECT ${columns}${admin?', '+delayColumns:''} FROM ${joined}
    WHERE o.id IN (SELECT n.id FROM orders n ${mine} ${sort('n')} LIMIT 30) ${sort('o')}`,
    +!!a.account,...(admin?[]:[a.sub]));
  return {orders:found.map(o=>({...snapshotFromRow(o,a),...(admin?{delay:classifyDelay(o)}:{})}))};
}
export async function snapshot(db,a,id) {
  return snapshotFromRow(await trackingRow(db,a,id),a);
}
/** `a` is who will read it, as in orderJson(). */
export function snapshotFromRow(o,a) {
  const rider=o.rider_id && !terminal(o) ? {lat:o.rider_lat,lng:o.rider_lng,seen_ms:o.seen_ms,
    online:o.seen_ms>o.now_ms-60000} : null;
  const shop={lat:o.shop_lat,lng:o.shop_lng};
  let seconds=null;
  if(o.status==='DELIVERED') seconds=0;
  if(rider?.online) {
    const distance=o.status==='PICKED_UP'?meters(rider,o):meters(rider,shop)+meters(shop,o);
    seconds=travelSeconds(distance)+(o.status==='READY'?120:0);
  }
  return {...orderJson(o,a),rider_location:rider,eta_seconds:seconds,
    eta:seconds===null?null:new Date(o.now_ms+seconds*1000).toISOString(),
    // Evaluation orders keep exactly the published fields.
    ...(o.account?{restaurant:{id:o.restaurant_id,name:o.shop_name,location:shop},
      search_ended:searchEnded(o),search_retries_left:SEARCH_RETRIES-o.search_retries}:{})};
}

// Each subscriber was independently authorized by snapshot(). Order ownership
// is immutable. Only connected orders have cached state or a recovery timer.
// All subscribers of an order share one snapshot. Customers and admins may see the same,
// riders may not, so the track route refuses them.
export function trackingHub(db,metrics) {
  const orders=new Map(),riders=new Map();
  function index(entry,rider) {
    const prior=riders.get(entry.rider);
    prior?.delete(entry);
    if(prior?.size===0) riders.delete(entry.rider);
    entry.rider=rider;
    if(rider) {
      if(!riders.has(rider)) riders.set(rider,new Set());
      riders.get(rider).add(entry);
    }
  }
  function schedule(entry,snap) {
    clearTimeout(entry.timer);
    const loc=snap.rider_location;
    const wait=loc?.online?Math.min(5000,Math.max(1,loc.seen_ms+60000-Date.now())):5000;
    entry.timer=setTimeout(()=>refresh(entry.id),wait);
  }
  async function refresh(id) {
    const entry=orders.get(id);
    if(!entry) return;
    const version=++entry.version;
    try {
      if(metrics) metrics.trackingReads++;
      const snap=await snapshot(db,entry.owner,id);
      if(orders.get(id)!==entry || entry.version!==version) return;
      index(entry,snap.rider_id);
      schedule(entry,snap);
      for(const send of entry.listeners) send(snap);
    } catch {
      for(const send of entry.listeners) send(null);
    }
  }
  function subscribe(actor,initial,send) {
    const {id}=initial;
    let entry=orders.get(id);
    if(!entry) {
      entry={id,owner:{role:actor.role,sub:actor.sub,account:actor.account},listeners:new Set(),version:0};
      orders.set(id,entry);
      index(entry,initial.rider_id);
      schedule(entry,initial);
    }
    entry.listeners.add(send);
    if(metrics) metrics.subscriptions++;
    return ()=>{
      if(!entry.listeners.delete(send)) return;
      if(metrics) metrics.subscriptions--;
      if(entry.listeners.size) return;
      clearTimeout(entry.timer);
      index(entry,null);
      orders.delete(id);
    };
  }
  return {subscribe,refresh,ping(rider){
    for(const entry of riders.get(rider)??[]) refresh(entry.id);
  }};
}

const encoder=new TextEncoder();
// Open streams of logged-in browsers, so that logging out also ends them.
const loggedIn=new Set();
export function endStreams(session) {
  for(const open of loggedIn) if(open.session===session) open.stop();
}
export function stream(req,env,a,initial) {
  const hub=env.hub??trackingHub(env.DB,env.metrics);
  let release,timer,controller,stopped=false,key='',pending;
  const expired=()=>Date.now()>=a.exp*1000;
  function stop() {
    if(stopped) return;
    stopped=true;
    loggedIn.delete(open);
    clearTimeout(timer);
    release?.();
    req.signal.removeEventListener('abort',stop);
    controller.close();
  }
  const open={session:a.session,stop};
  function heartbeat() {
    if(expired()) return stop();
    if(controller.desiredSize>0) controller.enqueue(encoder.encode(': keepalive\n\n'));
    schedule();
  }
  function schedule() {
    clearTimeout(timer);
    timer=setTimeout(heartbeat,Math.min(15000,a.exp*1000-Date.now()));
  }
  function send(snap) {
    if(stopped) return;
    if(!snap || expired() || req.signal.aborted) return stop();
    // Slow consumers get only the most recent pending snapshot.
    if(controller.desiredSize<=0) { pending=snap; return; }
    pending=null;
    const next=JSON.stringify([snap.status,snap.updated_at,snap.paid,snap.rider_id,snap.rider_location,
      snap.search_ended]);
    if(next===key) return;
    key=next;
    // No event name, so EventSource clients receive it through onmessage.
    controller.enqueue(encoder.encode('data: '+JSON.stringify(snap)+'\n\n'));
    if(terminal(snap)) stop();
    else schedule();
  }
  const body=new ReadableStream({
    start(c) {
      controller=c;
      release=hub.subscribe(a,initial,send);
      if(a.session) loggedIn.add(open);
      req.signal.addEventListener('abort',stop,{once:true});
      send(initial);
    },
    pull(){ if(pending) send(pending); },
    cancel(){ if(!stopped){ stopped=true; loggedIn.delete(open); clearTimeout(timer); release?.(); req.signal.removeEventListener('abort',stop); } }
  });
  return new Response(body,{headers:{'content-type':'text/event-stream; charset=utf-8',
    'cache-control':'no-store, no-transform','x-accel-buffering':'no'}});
}
