// These are operational review thresholds in seconds, never delivery promises.
export function readThresholds(env) {
  const seconds=(name,fallback)=>{
    const key='DELAY_'+name+'_SECONDS';
    const value=Number(env[key]??fallback);
    if(!Number.isSafeInteger(value) || value<=0 || value>Number.MAX_SAFE_INTEGER/1000)
      throw Error('Invalid '+key);
    return value;
  };
  return {
    payment:seconds('PAYMENT',120),
    restaurant:seconds('RESTAURANT',180),
    preparation:seconds('PREPARATION',1200),
    dispatch:seconds('DISPATCH',180),
    pickup:seconds('PICKUP',420),
    transitBuffer:seconds('TRANSIT_BUFFER',300)
  };
}
const thresholds=readThresholds(process.env);

// Indexed lookups in the same SQLite snapshot as the order and the rider.
// Only fixed event names from this module enter the SQL.
const latest=type=>`(SELECT occurred_ms FROM order_events e WHERE e.order_id=o.id
  AND e.event_type='${type}' ORDER BY e.id DESC LIMIT 1)`;
export const delayColumns=`
  ${latest('PAYMENT_CONFIRMED')} AS paid_ms,
  ${latest('RESTAURANT_ACCEPTED')} AS accepted_ms,
  ${latest('FOOD_READY')} AS ready_event_ms,
  ${latest('RIDER_ASSIGNED')} AS assigned_ms,
  ${latest('RIDER_ASSIGNMENT_REVOKED')} AS revoked_ms,
  ${latest('ORDER_PICKED_UP')} AS pickup_ms,
  ${latest('ORDER_DELIVERED')} AS delivered_ms,
  ${latest('ORDER_CANCELLED')} AS cancelled_ms,
  (SELECT count(*) FROM offers p WHERE p.order_id=o.id AND p.state='EXPIRED') AS expired_offers`;

function elapsed(start,end) {
  return Number.isSafeInteger(start) && Number.isSafeInteger(end) && end>=start ? end-start : null;
}
const seconds=ms=>ms===null ? null : Math.floor(ms/1000);

export function classifyDelay(o,limits=thresholds) {
  const now=o.now_ms;
  const closed=o.status==='DELIVERED' || o.status==='CANCELLED';
  const pingAge=!closed && o.rider_id ? elapsed(o.seen_ms,now) : null;
  const stale=pingAge!==null && pingAge>=60000;
  // The current search began when the last rider was lost, otherwise at readiness, or later if someone
  // repeated it. searchAge in dispatch.js follows the same rule. Pending offer expiry never restarts it.
  // Legacy ready_ms proves when food was ready, but cannot prove when the search began.
  const waiting=o.status==='READY' && !o.rider_id;
  const waitStart=waiting ? Math.max(o.revoked_ms??o.ready_event_ms??0,o.search_started_ms??0)||null : null;
  const readyEnd=o.status==='READY' ? now :
    o.status==='CANCELLED' ? o.cancelled_ms : o.pickup_ms;

  let stage,start,threshold,category;
  if(closed) {
    stage='CLOSED';
    start=o.status==='DELIVERED'?o.delivered_ms:o.cancelled_ms;
  } else if(!o.payment_id) {
    stage='PAYMENT_PENDING'; start=o.created_ms;
    threshold=limits.payment; category='PAYMENT_DELAY';
  } else if(o.status==='PLACED') {
    stage='AWAITING_RESTAURANT'; start=o.paid_ms;
    threshold=limits.restaurant; category='RESTAURANT_ACCEPTANCE_DELAY';
  } else if(o.status==='ACCEPTED') {
    stage='PREPARING'; start=o.accepted_ms;
    threshold=limits.preparation; category='PREPARATION_DELAY';
  } else if(waiting) {
    stage='AWAITING_RIDER'; start=waitStart;
    threshold=limits.dispatch; category='DISPATCH_DELAY';
  } else if(o.status==='READY') {
    stage='AWAITING_PICKUP'; start=o.assigned_ms;
    threshold=limits.pickup; category='PICKUP_DELAY';
  } else {
    stage='IN_TRANSIT'; start=o.pickup_ms;
    if(o.pickup_estimate_seconds!=null) threshold=o.pickup_estimate_seconds+limits.transitBuffer;
    category='IN_TRANSIT_DELAY';
  }

  const stageAge=elapsed(start,now);
  let delayed=null;
  if(closed) {
    delayed=false;
    category='CLOSED';
  } else if(stale) {
    delayed=true;
    threshold=60;
    category='LOCATION_STALE';
  } else if(stageAge===null || threshold==null) {
    category='UNKNOWN';
  } else {
    delayed=stageAge>=threshold*1000;
    if(!delayed) category='ON_TRACK';
  }

  return {
    stage,delay_reason:stale?'LOCATION_STALE':stage,
    order_age_seconds:seconds(elapsed(o.created_ms,now)),
    stage_age_seconds:seconds(stageAge),
    food_ready_seconds:seconds(elapsed(o.ready_ms,readyEnd)),
    assignment_wait_seconds:seconds(elapsed(waitStart,now)),
    last_ping_age_seconds:seconds(pingAge),
    expired_offers:o.expired_offers,
    threshold_seconds:threshold??null,is_delayed:delayed,delay_category:category,
    verified_root_cause:null
  };
}
