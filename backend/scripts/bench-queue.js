import assert from 'node:assert/strict';
import {connect} from '../../database/db.js';
import {drain} from '../api/dispatch.js';
import {NOW} from '../api/common.js';

// Isolate recovery discovery from HTTP and disk. Nothing is due or assigned.
const db=connect(':memory:',true);
try {
  db.prepare(`INSERT INTO actors(id,role,capacity,lat,lng,x,y,z,seen_ms) VALUES
    ('a','customer',0,0,0,1,0,0,0),('s','restaurant',0,0,0,1,0,0,0)`).all();
  db.prepare(`WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<10000)
    INSERT INTO orders(id,customer_id,restaurant_id,idem,fingerprint,total,items,lat,lng,
      status,payment_id,created_ms,updated_ms,ready_ms,due_ms)
    SELECT i,'a','s',i,'sample',18000,'[]',0,0,'READY',i,1,2,2,${NOW}+600000 FROM seq`).all();
  const samples=[];
  for(let i=0;i<110;i++) {
    const start=performance.now();
    assert.equal(await drain({DB:db}),0);
    if(i>=10) samples.push(performance.now()-start);
  }
  samples.sort((a,b)=>a-b);
  console.log({waiting:10000,samples:samples.length,median_ms:samples[49],p95_ms:samples[94]});
} finally { db.close(); }
