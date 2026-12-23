import {sql, one, rows, check, uid, NOW, delay} from './common.js';
import {orderJson} from './orders.js';

const offlineCutoff=`${NOW}-60000`;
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
    WHERE p.state='PENDING' AND p.expires_ms>${NOW} AND r.seen_ms<=${offlineCutoff}
    UNION ALL
    SELECT o.id,o.accepted_offer
    FROM orders o INDEXED BY ready_assignments JOIN actors r ON r.id=o.rider_id
    WHERE o.status='READY' AND o.rider_id IS NOT NULL AND r.seen_ms<=${offlineCutoff}
    LIMIT ?`,limit);
  if(!stale.length) return;
  const tasks=[];
  for(const {id,offer_id} of stale) {
    // Discovery can race a ping, pickup, cancellation or another worker.
    // Recheck the exact offer, owner and clock under the batch write lock.
    tasks.push(
      sql(db,`UPDATE offers SET state='CANCELLED'
        WHERE id=? AND order_id=?
          AND EXISTS (SELECT 1 FROM actors r WHERE r.id=offers.rider_id AND r.seen_ms<=${offlineCutoff})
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

// Jobs live in the partial index on due_ms. Two consumers may read the same job.
// The write transaction below checks due_ms again, so a stale read cannot issue a second offer.
export async function drain(env, batchSize=12) {
  const db=env.DB;
  const recovered=await recoverOffline(db,batchSize);
  if(recovered) env.onRecovered?.(recovered);
  const due=await rows(db,`SELECT id FROM orders WHERE due_ms<=${NOW} ORDER BY due_ms,id LIMIT ?`,batchSize);
  if (!due.length) return 0;
  const normal=Number(env.RADIUS_M||5000);
  const surge=Number(env.SURGE_RADIUS_M||normal);
  const radius=due.length>=10 ? Math.max(normal,surge) : normal;
  const threshold=(2*Math.sin(radius/12742000))**2;
  const tasks=[];
  for(const {id} of due) {
    tasks.push(
      sql(db,`UPDATE offers SET state='EXPIRED'
        WHERE order_id=? AND state='PENDING' AND expires_ms<=${NOW}`,id),
      // Latitude limits the index range. Squared 3D chord distance orders points
      // exactly as great-circle distance does, including across the date line.
      sql(db,`INSERT INTO offers(id,order_id,rider_id,state,created_ms,expires_ms,radius_m)
        SELECT ?,o.id,r.id,'PENDING',${NOW},${NOW}+30000,?
        FROM orders o JOIN actors s ON s.id=o.restaurant_id
        JOIN actors r ON r.role='rider' AND r.lat BETWEEN s.lat-? AND s.lat+?
        WHERE o.id=? AND o.status='READY' AND o.rider_id IS NULL AND o.due_ms<=${NOW}
          AND r.seen_ms>${offlineCutoff} AND ${distance2}<=?
          AND ${activeLoad}+${held}<r.capacity
          AND NOT EXISTS(SELECT 1 FROM offers p WHERE p.order_id=o.id AND p.state='PENDING')
        ORDER BY coalesce((SELECT max(prev.created_ms) FROM offers prev
          WHERE prev.order_id=o.id AND prev.rider_id=r.id),0), ${distance2}, ${compatible}, r.id LIMIT 1`,
        uid(),radius,radius/111000,radius/111000,id,threshold),
      sql(db,`UPDATE orders SET due_ms=coalesce(
        (SELECT expires_ms FROM offers WHERE order_id=? AND state='PENDING'),${NOW}+1500)
        WHERE id=? AND due_ms<=${NOW} AND status='READY' AND rider_id IS NULL`,id,id)
    );
  }
  await db.batch(tasks);
  return due.length;
}

export async function offersFor(db,rider) {
  return {offers:await rows(db,`SELECT p.id AS offer_id,p.order_id,p.expires_ms,p.radius_m
    FROM offers p JOIN orders o ON o.id=p.order_id
    WHERE p.rider_id=? AND p.state='PENDING' AND p.expires_ms>${NOW}
      AND o.status='READY' AND o.rider_id IS NULL ORDER BY p.created_ms`,rider)};
}
export async function accept(db,rider,offer) {
  // Both guards are evaluated under the database write lock. A stale offer,
  // an offline rider or an exhausted slot causes the first update to affect zero rows.
  const [assigned]=await db.batch([
    sql(db,`UPDATE orders SET rider_id=?,accepted_offer=?,due_ms=NULL,updated_ms=${NOW}
      WHERE id=(SELECT p.order_id FROM offers p JOIN actors r ON r.id=p.rider_id
        WHERE p.id=? AND p.rider_id=? AND p.state='PENDING'
          AND p.expires_ms>${NOW} AND r.seen_ms>${offlineCutoff} AND ${activeLoad}<r.capacity)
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

// Edge host has no persistent process. Run after sending the response. Each
// incoming heartbeat also resumes durable work after idle time or eviction.
export async function background(env) {
  await delay(1);
  for(let i=0;i<3;i++) {
    if(await drain(env)<12) break;
  }
}
