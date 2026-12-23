import {one, meters, delay, NOW, travelSeconds} from './common.js';
import {owner,orderJson} from './orders.js';
import {delayColumns} from './delays.js';

export function terminal(o) { return ['DELIVERED','CANCELLED'].includes(o.status); }
export async function trackingRow(db,a,id,withDelays=false,history=false) {
  const events=history?`, (SELECT json_group_array(event_type) FROM
    (SELECT event_type FROM order_events WHERE order_id=o.id ORDER BY occurred_ms DESC,id DESC LIMIT 6)) AS recent_events`:'';
  return owner(a,await one(db,`SELECT o.*,s.lat AS shop_lat,s.lng AS shop_lng,
    r.lat AS rider_lat,r.lng AS rider_lng,r.seen_ms,${NOW} AS now_ms${withDelays?', '+delayColumns:''}${events}
    FROM orders o JOIN actors s ON s.id=o.restaurant_id
    LEFT JOIN actors r ON r.id=o.rider_id WHERE o.id=?`,id));
}
export async function snapshot(db,a,id) {
  return snapshotFromRow(await trackingRow(db,a,id));
}
export function snapshotFromRow(o) {
  const rider=o.rider_id && !terminal(o) ? {lat:o.rider_lat,lng:o.rider_lng,seen_ms:o.seen_ms,
    online:o.seen_ms>o.now_ms-60000} : null;
  const shop={lat:o.shop_lat,lng:o.shop_lng};
  let seconds=null;
  if(o.status==='DELIVERED') seconds=0;
  if(rider?.online) {
    const distance=o.status==='PICKED_UP'?meters(rider,o):meters(rider,shop)+meters(shop,o);
    seconds=travelSeconds(distance)+(o.status==='READY'?120:0);
  }
  return {...orderJson(o),rider_location:rider,eta_seconds:seconds,
    eta:seconds===null?null:new Date(o.now_ms+seconds*1000).toISOString()};
}

// Keep one snapshot in memory per connection. Reconnect always gets the latest state.
export function stream(req,env,a,initial) {
  const encoder=new TextEncoder();
  let stopped=false, snap=initial, key='', heartbeat=0;
  const body=new ReadableStream({
    async pull(controller) {
      try {
        while (!stopped && !req.signal.aborted && Date.now()<a.exp*1000) {
          if (!snap) {
            await delay(750);
            if (stopped || req.signal.aborted || Date.now()>=a.exp*1000) break;
            snap=await snapshot(env.DB,a,initial.id);
            if (stopped || req.signal.aborted || Date.now()>=a.exp*1000) break;
          }
          const next=JSON.stringify([snap.status,snap.updated_at,snap.paid,snap.rider_id,snap.rider_location]);
          if (next!==key) {
            key=next;
            controller.enqueue(encoder.encode('event: order\ndata: '+JSON.stringify(snap)+'\n\n'));
            if(terminal(snap)) controller.close();
            heartbeat=Date.now();
            snap=null;
            return;
          }
          snap=null;
          if(Date.now()-heartbeat>=15000) {
            heartbeat=Date.now();
            controller.enqueue(encoder.encode(': keepalive\n\n'));
            return;
          }
        }
        if(!stopped) controller.close();
      } catch(err) { if(!stopped) controller.error(err); }
    },
    cancel() { stopped=true; }
  });
  return new Response(body,{headers:{'content-type':'text/event-stream; charset=utf-8',
    'cache-control':'no-store, no-transform','x-accel-buffering':'no'}});
}
