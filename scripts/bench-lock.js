// Deliberately hold a second connection's write lock while a rider pings.
// Measures HTTP responsiveness under known lock contention, not production load.
import assert from 'node:assert/strict';
import {isolated} from '../tests/helpers.js';
import {sleep,until} from './client.js';
import {distribution} from './audit.js';

const c=await isolated({BENCHMARK:'true',QUEUE_WORKERS:'1'});
try {
  const health=async()=>{const r=await fetch(c.base+'/health');return (await r.json()).ok;};
  await until(health);
  const {riders:[r]}=await c.actors(1);
  const healthMs=[],pingMs=[];
  for(let i=0;i<8;i++) {
    c.db.prepare('BEGIN IMMEDIATE').all();
    const start=performance.now();
    const ping=c.ping(r).then(()=>pingMs.push(performance.now()-start));
    const read=sleep(20).then(async()=>{
      const t=performance.now();
      assert.ok(await health());
      healthMs.push(performance.now()-t);
    });
    await sleep(120);
    c.db.prepare('COMMIT').all();
    await Promise.all([ping,read]);
  }
  const m=await c.metrics();
  console.log({locked_ms:120,health_ms:distribution(healthMs),ping_ms:distribution(pingMs),loop_max_ms:m.loop_max_ms});
  assert.equal(c.db.prepare('PRAGMA quick_check').first().quick_check,'ok');
} finally {await c.close();}
