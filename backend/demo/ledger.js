// Read-only view of one sample order, for the operations panel. The published API
// has no history endpoint, so the runner reads its own disposable database.
import {connect} from '../../database/db.js';
import {rows} from '../api/common.js';
import {classifyDelay} from '../api/delays.js';
import {snapshotFromRow,trackingRow} from '../api/tracking.js';

export function openLedger(file,limits) {
  const db=connect(file);
  // SQLite refuses every write on this connection from here on.
  db.prepare('PRAGMA query_only=ON').all();
  return {
    db,
    async read(id,customer) {
      // The same ownership check the API applies to this customer.
      const row=await trackingRow(db,{role:'customer',sub:customer},id,true);
      const events=await rows(db,`SELECT id,event_type AS type,occurred_ms AS at,rider_id,offer_id
        FROM order_events WHERE order_id=? ORDER BY occurred_ms,id LIMIT 200`,id);
      const offers=await rows(db,`SELECT id,rider_id,state,created_ms,expires_ms,radius_m
        FROM offers WHERE order_id=? ORDER BY created_ms,id LIMIT 50`,id);
      return {
        order:snapshotFromRow(row),delay:classifyDelay(row,limits),events,offers,
        offer:offers.find(o=>o.state==='PENDING' && o.expires_ms>row.now_ms)??null,
        // The dispatcher drops the due time when it stops looking for a rider.
        search_ended:row.status==='READY' && !row.rider_id && row.due_ms===null
      };
    },
    seen:id=>db.prepare('SELECT lat,lng,seen_ms FROM actors WHERE id=?',[id]).first(),
    close:()=>db.close()
  };
}
