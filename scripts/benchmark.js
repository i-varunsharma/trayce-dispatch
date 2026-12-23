import assert from 'node:assert/strict';
import {statSync} from 'node:fs';
import {isolated} from '../tests/helpers.js';
import {simulate} from './simulate.js';
import {audit,distribution} from './audit.js';
import {sleep,until} from './client.js';

const [n=200,r=100,seconds=120]=process.argv.slice(2,5).map(Number);
const scenario=process.argv[5]||'normal';
if(![n,r,seconds].every(v=>Number.isSafeInteger(v)&&v>0) || r>500 ||
  !['normal','dense','distributed','burst'].includes(scenario) || (scenario==='distributed' && r<5))
  throw Error('Expected orders, riders (1–500), seconds and optional normal/dense/distributed/burst');
const c=await isolated({BENCHMARK:'true',QUEUE_WORKERS:'1',RADIUS_M:'5000',SURGE_RADIUS_M:'8000'});
try {
  const size=()=>['','-wal'].map(suffix=>statSync(c.env.DB_FILE+suffix,{throwIfNoEntry:false})?.size??0);
  const health=[],url=c.base+'/health';
  await until(async()=>(await fetch(url)).ok);
  const initial=size();
  const databaseBytes=()=>c.db.prepare('PRAGMA page_count').first().page_count*c.db.prepare('PRAGMA page_size').first().page_size;
  const initialBytes=databaseBytes();
  let running=true,backlog=0,peakRSS=0,peakHeap=0,peakWal=0;
  let monitorError;
  const monitor=(async()=>{
    while(running) {
      const start=performance.now();
      const response=await fetch(url);
      const {queued,ok}=await response.json();
      health.push(performance.now()-start);
      assert.ok(ok);
      backlog=Math.max(backlog,queued);
      const m=await c.metrics();
      peakRSS=Math.max(peakRSS,m.rss);
      peakHeap=Math.max(peakHeap,m.heapUsed);
      peakWal=Math.max(peakWal,size()[1]);
      await sleep(250);
    }
  })().catch(err=>{monitorError=err;});
  let result;
  try { result=await simulate(c,n,r,seconds,scenario); }
  finally { running=false; await monitor; }
  if(monitorError) throw monitorError;
  const report=audit(c.db);
  const final=await c.metrics();
  const [db,wal]=size();
  console.log(JSON.stringify({...result,...report,peak_sampled_queued:backlog,health_ms:distribution(health),
    peak_rss:Math.max(peakRSS,final.rss),peak_heap:Math.max(peakHeap,final.heapUsed),peak_wal:Math.max(peakWal,wal),db,wal,initial_files:initial,
    logical_bytes_per_order:(databaseBytes()-initialBytes)/n,final},null,2));
  assert.ok(result.completion_ms>=result.submission_ms);
  for(const key of ['invalid','mismatches','duplicates','capacity_violations','jobs','pending','unassigned','remaining_load'])
    assert.equal(report[key],0,key);
  for(const key of ['created','paid','restaurant_accepted','ready','assigned','picked_up','delivered'])
    assert.equal(report[key],n,key);
  assert.equal(final.subscriptions,0);
  assert.equal(c.db.prepare('PRAGMA quick_check').first().quick_check,'ok');
  assert.deepEqual(c.db.prepare('PRAGMA foreign_key_check').all().results,[]);
  if(scenario==='normal' && n===300) assert.ok(result.within_window);
} finally { await c.close(); }
