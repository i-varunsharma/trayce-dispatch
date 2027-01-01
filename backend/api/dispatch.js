import {sql, one, rows, check, uid, NOW, delay, meters} from './common.js';
import {accountOnly,allow} from './auth.js';
import {SEARCH_RETRIES,orderJson,owner} from './orders.js';

const offlineCutoff=`${NOW}-60000`;
// Offline means silent for 60 seconds, or offline by the rider's own choice.
const online=`(r.seen_ms>${offlineCutoff} AND r.available=1)`;
const offline=`(r.seen_ms<=${offlineCutoff} OR r.available=0)`;
const activeLoad=`(SELECT count(*) FROM orders busy
  WHERE busy.rider_id=r.id AND busy.status IN ('READY','PICKED_UP'))`;
const held=`(SELECT count(*) FROM offers h WHERE h.rider_id=r.id
  AND h.state='PENDING' AND h.expires_ms>${NOW})`;
const distance2='((r.x-s.x)*(r.x-s.x)+(r.y-s.y)*(r.y-s.y)+(r.z-s.z)*(r.z-s.z))';

// Only break exact distance ties. A second pickup at the same shop adds
// no pickup detour. A 0.004 degree disk bounds the extra drop leg by 445 m
// on the sphere (longitude degrees always cost at most latitude degrees).
const compatible=`CASE WHEN r.capacity=2 AND EXISTS (
  SELECT 1 FROM orders paired INDEXED BY ready_assignments
  WHERE paired.rider_id=r.id AND paired.status='READY' AND paired.restaurant_id=o.restaurant_id
    AND (paired.lat-o.lat)*(paired.lat-o.lat)+(paired.lng-o.lng)*(paired.lng-o.lng)<=0.000016
) THEN 0 ELSE 1 END`;

// Drive each branch from a partial index. An order waiting without an offer
// cannot have a stale rider. Picked-up orders remain with their rider.
async function recoverOffline(db,limit) {
  const stale=await rows(db,`SELECT p.order_id AS id,p.id AS offer_id
    FROM offers p INDEXED BY one_open JOIN actors r ON r.id=p.rider_id
    WHERE p.state='PENDING' AND p.expires_ms>${NOW} AND ${offline}
    UNION ALL
    SELECT o.id,o.accepted_offer
    FROM orders o INDEXED BY ready_assignments JOIN actors r ON r.id=o.rider_id
    WHERE o.status='READY' AND o.rider_id IS NOT NULL AND ${offline}
    LIMIT ?`,limit);
  if(!stale.length) return;
  const tasks=[];
  for(const {id,offer_id} of stale) {
    // Discovery can race a ping, pickup, cancellation or another worker.
    // Recheck the exact offer, owner and clock under the batch write lock.
    tasks.push(
      sql(db,`UPDATE offers SET state='CANCELLED'
        WHERE id=? AND order_id=?
          AND EXISTS (SELECT 1 FROM actors r WHERE r.id=offers.rider_id AND ${offline})
          AND EXISTS (SELECT 1 FROM orders o WHERE o.id=offers.order_id AND o.status='READY'
            AND ((offers.state='PENDING' AND o.rider_id IS NULL)
              OR (offers.state='ACCEPTED' AND o.accepted_offer=offers.id AND o.rider_id=offers.rider_id)))`,
        offer_id,id),
      // SQLite changes() refers to the immediately preceding UPDATE on this
      // connection. Only its winner requeues, after freeing one_winner.
      sql(db,`UPDATE orders SET rider_id=NULL,accepted_offer=NULL,due_ms=${NOW},updated_ms=${NOW}
        WHERE id=? AND changes()=1`,id)
    );
  }
  await db.batch(tasks);
  return stale.map(row=>row.id);
}

/** A rider with a login stops working, by the switch or by logging out. One transaction turns the switch off,
 *  withdraws their open offers and queues every order they have not picked up yet. Nothing is left for a pickup
 *  that is still on its way, or for a quick return. A pickup that committed first keeps the food with the rider.
 *  `also` joins the same transaction. Returns the orders that changed. */
export async function goOffline(db,rider,...also) {
  const [,asked,,assigned]=await db.batch([
    sql(db,"UPDATE actors SET available=0 WHERE id=? AND role='rider' AND account=1",rider),
    sql(db,`UPDATE orders SET due_ms=${NOW},updated_ms=${NOW} WHERE status='READY' AND rider_id IS NULL
      AND id IN (SELECT order_id FROM offers WHERE rider_id=? AND state='PENDING' AND expires_ms>${NOW}) RETURNING id`,rider),
    // Offers first, so that the order is free for its next winner. One that has expired stays for the worker.
    sql(db,`UPDATE offers SET state='CANCELLED' WHERE (rider_id=? AND state='PENDING' AND expires_ms>${NOW})
      OR id IN (SELECT accepted_offer FROM orders WHERE rider_id=? AND status='READY')`,rider,rider),
    sql(db,`UPDATE orders SET rider_id=NULL,accepted_offer=NULL,due_ms=${NOW},updated_ms=${NOW}
      WHERE rider_id=? AND status='READY' RETURNING id`,rider),
    ...also
  ]);
  return [...asked.results,...assigned.results].map(o=>o.id);
}

// Only queued jobs without reservations can run early. Reading the durable
// deadline lets the write reject stale hints after another worker wins.
const freeJob=`NOT EXISTS(SELECT 1 FROM offers p WHERE p.order_id=o.id
  AND p.state='PENDING' AND p.expires_ms>${NOW})`;

// The current search began when the last assignment was revoked, otherwise when
// the food became ready. An expired or withdrawn offer never restarts it.
// searchAgain() does, and only on orders between people with a login. delays.js
// shows people the same clock.
const searchAge=`${NOW}-max(coalesce((SELECT e.occurred_ms FROM order_events e
  WHERE e.order_id=o.id AND e.event_type='RIDER_ASSIGNMENT_REVOKED'
  ORDER BY e.id DESC LIMIT 1),o.ready_ms),coalesce(o.search_started_ms,0))`;

async function surgeShops(db,jobs,normal,surge) {
  const active=new Set();
  if(surge<=normal) return active;
  // Sample the queue, including future retries. Keep supply probes per shop
  // outside the write transaction. Only eligibility under the lock is final.
  const demand=await rows(db,`SELECT o.restaurant_id FROM orders o INDEXED BY dispatch_jobs
    WHERE o.due_ms IS NOT NULL AND ${freeJob} ORDER BY o.due_ms,o.id LIMIT 128`);
  const counts=new Map();
  for(const {restaurant_id:id} of demand) counts.set(id,(counts.get(id)??0)+1);
  const band=normal/111000;
  for(const shop of new Set(jobs.map(job=>job.restaurant_id))) {
    const waiting=counts.get(shop)??0;
    if(waiting<3) continue;
    const {slots}=await one(db,`SELECT coalesce(sum(max(0,r.capacity-${activeLoad}-${held})),0) slots
      FROM actors s JOIN actors r ON r.role='rider' AND r.lat BETWEEN s.lat-? AND s.lat+?
      WHERE s.id=? AND r.account=s.account AND ${online} AND ${distance2}<=?`,
      band,band,shop,(2*Math.sin(normal/12742000))**2);
    if(waiting>slots) active.add(shop);
  }
  return active;
}

function closeDrops(a,b) {
  return a.restaurant_id===b.restaurant_id && a.ready_ms!=null && b.ready_ms!=null &&
    Math.abs(a.ready_ms-b.ready_ms)<=30000 &&
    (a.lat-b.lat)**2+(a.lng-b.lng)**2<=0.000016;
}

// Reorder only the current bounded batch. No job is withheld to form a pair.
// Each individual INSERT still selects the nearest eligible rider under lock.
async function groupPickups(db,jobs) {
  if(jobs.length<2) return jobs;
  const existing=await rows(db,`SELECT restaurant_id,lat,lng,ready_ms
    FROM orders INDEXED BY ready_assignments WHERE status='READY' AND rider_id IS NOT NULL
    UNION ALL SELECT o.restaurant_id,o.lat,o.lng,o.ready_ms FROM offers p INDEXED BY one_open
      JOIN orders o ON o.id=p.order_id WHERE p.state='PENDING' AND p.expires_ms>${NOW}
    LIMIT 24`);
  const ordered=[];
  while(jobs.length) {
    const index=jobs.findIndex(job=>existing.some(other=>closeDrops(job,other)));
    const [first]=jobs.splice(Math.max(0,index),1);
    ordered.push(first);
    if(index!==-1) continue;
    const second=jobs.findIndex(job=>closeDrops(first,job));
    if(second!==-1) ordered.push(...jobs.splice(second,1));
  }
  return ordered;
}

export async function drain(env,batchSize=12,expedite=false) {
  const db=env.DB;
  const recovered=await recoverOffline(db,batchSize);
  if(recovered) env.onRecovered?.(recovered);
  const filter=expedite?`o.due_ms IS NOT NULL AND ${freeJob}`:`o.due_ms<=${NOW}`;
  const candidates=await rows(db,`SELECT o.id,o.restaurant_id,o.lat,o.lng,o.ready_ms,o.due_ms
    FROM orders o INDEXED BY dispatch_jobs WHERE ${filter}
    ORDER BY o.due_ms,o.id LIMIT ?`,batchSize);
  if(!candidates.length) return 0;
  const normal=Number(env.RADIUS_M||5000);
  const surge=Number(env.SURGE_RADIUS_M||normal);
  const giveUp=Number(env.DISPATCH_GIVE_UP_SECONDS||300)*1000;
  const expanded=await surgeShops(db,candidates,normal,surge);
  const due=await groupPickups(db,candidates);
  const tasks=[];
  for(const {id,restaurant_id,due_ms} of due) {
    const radius=expanded.has(restaurant_id)?surge:normal;
    const threshold=(2*Math.sin(radius/12742000))**2;
    tasks.push(
      sql(db,`UPDATE offers SET state='EXPIRED'
        WHERE order_id=? AND state='PENDING' AND expires_ms<=${NOW} RETURNING id`,id),
      // Latitude limits the index range. Squared 3D chord distance orders points
      // exactly as great-circle distance does, including across the date line.
      sql(db,`INSERT INTO offers(id,order_id,rider_id,state,created_ms,expires_ms,radius_m)
        SELECT ?,o.id,r.id,'PENDING',${NOW},${NOW}+30000,?
        FROM orders o JOIN actors s ON s.id=o.restaurant_id
        JOIN actors r ON r.role='rider' AND r.lat BETWEEN s.lat-? AND s.lat+?
        WHERE o.id=? AND o.status='READY' AND o.rider_id IS NULL AND o.due_ms=? AND r.account=o.account
          AND ${online} AND ${distance2}<=?
          AND ${searchAge}<? AND ${activeLoad}+${held}<r.capacity
          AND NOT EXISTS(SELECT 1 FROM offers p WHERE p.order_id=o.id AND p.state='PENDING')
        ORDER BY coalesce((SELECT max(prev.created_ms) FROM offers prev
          WHERE prev.order_id=o.id AND prev.rider_id=r.id),0), ${distance2}, ${compatible}, r.id LIMIT 1`,
        uid(),radius,radius/111000,radius/111000,id,due_ms,threshold,giveUp),
      // With a future deadline only a successful INSERT can reschedule.
      // Otherwise a duplicate hint would continually postpone the next retry.
      // A search past its limit leaves the queue, unless an offer is still open.
      sql(db,`UPDATE orders AS o SET due_ms=CASE WHEN ${searchAge}>=?
          AND NOT EXISTS(SELECT 1 FROM offers p WHERE p.order_id=o.id AND p.state='PENDING') THEN NULL
        ELSE coalesce((SELECT expires_ms FROM offers WHERE order_id=? AND state='PENDING'),${NOW}+1500) END
        WHERE id=? AND due_ms=? AND (due_ms<=${NOW} OR changes()=1 OR ${searchAge}>=?)
          AND status='READY' AND rider_id IS NULL`,giveUp,id,id,due_ms,giveUp)
    );
  }
  const writes=await db.batch(tasks);
  if(writes.some((write,i)=>i%3===0 && write.results.length)) env.onExpired?.();
  return due.length;
}

// About one kilometre. Enough to judge a trip, too little to find a door.
const area=({lat,lng})=>({lat:Math.round(lat*100)/100,lng:Math.round(lng*100)/100});
/** A rider with a login also sees what the trip looks like. The exact destination needs an assignment, see owner(). */
export async function offersFor(db,a) {
  const open=(more='',join='')=>rows(db,`SELECT p.id AS offer_id,p.order_id,p.expires_ms,p.radius_m${more}
    FROM offers p JOIN orders o ON o.id=p.order_id ${join}
    WHERE p.rider_id=? AND p.state='PENDING' AND p.expires_ms>${NOW}
      AND o.status='READY' AND o.rider_id IS NULL ORDER BY p.created_ms`,a.sub);
  if(!a.account) return {offers:await open()};
  const me=await one(db,`SELECT r.lat,r.lng,${online} AS online FROM actors r WHERE r.id=?`,a.sub);
  if(!me.online) return {online:false,offers:[]};
  const found=await open(',s.id,n.name,s.lat,s.lng,o.lat AS drop_lat,o.lng AS drop_lng',
    'JOIN actors s ON s.id=o.restaurant_id JOIN accounts n ON n.id=s.id');
  return {online:true,offers:found.map(({id,name,lat,lng,drop_lat,drop_lng,...offer})=>{
    const shop={lat,lng},drop=area({lat:drop_lat,lng:drop_lng});
    // Measured to the rounded point, so that the distance gives nothing more away.
    return {...offer,restaurant:{id,name,location:shop},pickup_distance_m:Math.round(meters(me,shop)),
      delivery_area:drop,delivery_distance_m:Math.round(meters(shop,drop))};
  })};
}
export async function accept(db,rider,offer) {
  // Both guards are evaluated under the database write lock. A stale offer,
  // an offline rider or an exhausted slot causes the first update to affect zero rows.
  const [assigned]=await db.batch([
    sql(db,`UPDATE orders SET rider_id=?,accepted_offer=?,due_ms=NULL,updated_ms=${NOW}
      WHERE id=(SELECT p.order_id FROM offers p JOIN actors r ON r.id=p.rider_id
        JOIN orders o ON o.id=p.order_id AND o.account=r.account
        WHERE p.id=? AND p.rider_id=? AND p.state='PENDING'
          AND p.expires_ms>${NOW} AND ${online} AND ${activeLoad}<r.capacity)
        AND status='READY' AND rider_id IS NULL RETURNING *`,rider,offer,offer,rider),
    sql(db,`UPDATE offers SET state='ACCEPTED' WHERE id=? AND state='PENDING'
      AND EXISTS(SELECT 1 FROM orders WHERE accepted_offer=? AND rider_id=?)`,offer,offer,rider)
  ]);
  const o=assigned.results[0];
  if (!o) {
    const p=await one(db,'SELECT rider_id,expires_ms FROM offers WHERE id=?',offer);
    check(p && p.rider_id===rider,404,'NOT_FOUND','Unknown offer');
    check(p.expires_ms>Date.now(),409,'OFFER_EXPIRED','Acceptance window has closed');
    check(false,409,'OFFER_CONFLICT','Offer inactive, rider offline or capacity reached');
  }
  return {...orderJson(o),order_id:o.id,offer_id:offer};
}

/** One more full search for an order that found no rider. Migration 0009 also enforces the limit. */
export async function searchAgain(db,a,id) {
  allow(a,'restaurant','admin');
  accountOnly(a);
  owner(a,await one(db,'SELECT * FROM orders WHERE id=?',id));
  // While an order waits, due_ms is NULL only after its search ended. Two clicks at once start one search.
  const started=await one(db,`UPDATE orders SET due_ms=${NOW},search_started_ms=${NOW},updated_ms=${NOW},
      search_retries=search_retries+1
    WHERE id=? AND status='READY' AND rider_id IS NULL AND due_ms IS NULL AND search_retries<${SEARCH_RETRIES}
    RETURNING id`,id);
  if(started) return;
  const o=await one(db,'SELECT * FROM orders WHERE id=?',id);
  check(o.status==='READY' && !o.rider_id,409,'NOT_WAITING','This order is not waiting for a rider');
  check(o.due_ms===null,409,'SEARCH_ACTIVE','The search for a rider is still running');
  check(false,409,'RETRY_LIMIT',`A search can be repeated ${SEARCH_RETRIES} times`);
}

// Edge host has no persistent process. Run after sending the response. Each
// incoming heartbeat also resumes durable work after idle time or eviction.
export async function background(env) {
  await delay(1);
  for(let i=0;i<3;i++) {
    if(await drain(env)<12) break;
  }
}
