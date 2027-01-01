import assert from 'node:assert/strict';
import {connect} from '../../database/db.js';
import {drain} from '../api/dispatch.js';
import {NOW,xyz,sql} from '../api/common.js';
import {distribution} from './audit.js';

// One due order, real dispatch SQL and a fresh set of candidates each iteration.
// Seed unrelated history separately, including the standard eight events per order.
function history(db,n) {
  const seed=[
    `WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<${n})
      INSERT INTO orders(id,customer_id,restaurant_id,idem,fingerprint,total,items,lat,lng,status,created_ms,updated_ms)
      SELECT 'h'||i,'c','s','h'||i,'synthetic',18000,'[]',0,0,'PLACED',1,1 FROM seq`,
    "UPDATE orders SET payment_id=id,updated_ms=2",
    "UPDATE orders SET status='ACCEPTED',updated_ms=3",
    "UPDATE orders SET status='READY',updated_ms=4,ready_ms=4",
    "INSERT INTO offers SELECT id,id,'r'||(rowid%100),'ACCEPTED',5,30005,5000 FROM orders",
    "UPDATE orders SET accepted_offer=id,rider_id='r'||(rowid%100),updated_ms=6",
    "UPDATE orders SET status='PICKED_UP',updated_ms=7",
    "UPDATE orders SET status='DELIVERED',updated_ms=8"
  ];
  // Process each historical order in full before the next assignment.
  const created=sql(db,seed[0]);
  db.batch([created,...seed.slice(1,4).map(q=>sql(db,q))]);
  for(let start=0;start<n;start+=100) {
    const range=' WHERE rowid BETWEEN ? AND ?';
    db.batch(seed.slice(4).map(q=>sql(db,q+range,start+1,start+100)));
  }
  assert.equal(db.prepare('SELECT count(*) AS n FROM order_events').first().n,n*8);
}
let plan;
async function measure(n,mode,old=0) {
  const db=connect(':memory:',true);
  try {
    db.prepare("INSERT INTO actors(id,role,capacity,lat,lng,x,y,z,seen_ms) VALUES ('c','customer',0,0,0,1,0,0,1),('s','restaurant',0,0,0,1,0,0,1)").all();
    let inside=0,latBand=0;
    const actors=[];
    for(let i=0;i<n;i++) {
      const lat=mode==='distributed'?(i%100)*.005:0;
      const lng=mode==='none'?1:mode==='distributed'?Math.floor(i/100)*.005:i/n*.03;
      const point=xyz({lat,lng});
      if(lat<=5000/111000) latBand++;
      if(2-2*point[0]<=(2*Math.sin(5000/12742000))**2) inside++;
      actors.push(sql(db,`INSERT INTO actors(id,role,capacity,lat,lng,x,y,z,seen_ms) VALUES (?,'rider',1,?,?,?,?,?,${NOW}-?)`,
        'r'+i,lat,lng,...point,mode==='offline'?61000:0));
    }
    db.batch(actors);
    if(old) history(db,old);
    if(mode==='full') db.prepare(`INSERT INTO orders(id,customer_id,restaurant_id,idem,fingerprint,total,items,lat,lng,
      status,payment_id,rider_id,created_ms,updated_ms)
      SELECT id,'c','s',id,'x',18000,'[]',0,0,'PICKED_UP',id,id,1,2 FROM actors WHERE role='rider'`).all();
    const DB={...db,prepare(q){
      if(plan || !q.includes('INSERT INTO offers')) return db.prepare(q);
      return {bind(...args){
        plan=db.prepare('EXPLAIN QUERY PLAN '+q).bind(...args).all().results.map(row=>row.detail);
        return db.prepare(q).bind(...args);
      }};
    }};
    const times=[];
    for(let i=0;i<22;i++) {
      const id='job'+i;
      sql(db,`INSERT INTO orders(id,customer_id,restaurant_id,idem,fingerprint,total,items,lat,lng,
        status,payment_id,created_ms,updated_ms,ready_ms,due_ms)
        VALUES (?,'c','s',?,'x',18000,'[]',0,0,'READY',?,1,2,${NOW},0)`,id,id,id).all();
      const start=performance.now();
      await drain({DB});
      if(i>=2) times.push(performance.now()-start);
      const offer=sql(db,'SELECT rider_id FROM offers WHERE order_id=?',id).first();
      assert.equal(offer?.rider_id,['dense','distributed'].includes(mode)?'r0':undefined);
      db.batch([sql(db,"UPDATE offers SET state='CANCELLED' WHERE order_id=?",id),
        sql(db,"UPDATE orders SET status='CANCELLED',due_ms=NULL WHERE id=?",id)]);
    }
    const {p50,p95}=distribution(times);
    console.log(n,mode,old,latBand,inside,p50,p95);
  } finally { db.close(); }
}
console.log('riders mode history latitude_band in_radius median_ms p95_ms');
for(const n of [100,1000,10000]) for(const mode of ['dense','distributed','none','offline','full'])
  await measure(n,mode);
console.log(plan);
await measure(100,'dense',50000);
