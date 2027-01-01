import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {copyFileSync,mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {connect} from '../../database/db.js';
import {setup} from './helpers.js';
import {until} from '../scripts/client.js';
import {NOW,sql} from '../api/common.js';
import {drain,accept} from '../api/dispatch.js';
import {pay} from '../api/orders.js';
import {ask} from '../../ai/support.js';

const history=(db,id)=>sql(db,'SELECT * FROM order_events WHERE order_id=? ORDER BY id',id).all().results;
const types=(db,id)=>history(db,id).map(e=>e.event_type);

test('concurrent requests and three workers record one complete, durable Paneer Thali timeline',async t=>{
  const c=await setup(t,{QUEUE_WORKERS:'3'});
  const {customers:[a],restaurants:[s],riders:[r]}=await c.actors(1);
  const create=()=>c.create(a,s,'one',{items:[{name:'Paneer Thali',price:180,quantity:1}]});
  const orders=await Promise.all(Array.from({length:8},create));
  const [o]=orders;
  assert.ok(orders.every(x=>x.id===o.id));
  async function race(action) {
    const results=await Promise.allSettled(Array.from({length:6},action));
    assert.equal(results.filter(x=>x.status==='fulfilled').length,1);
    assert.equal(results.filter(x=>x.reason?.status===409).length,5);
  }
  await race(()=>c.pay(o,'receipt'));
  await race(()=>c.set(o.id,s,'ACCEPTED'));
  await race(()=>c.set(o.id,s,'READY'));
  const p=await until(async()=>(await c.offers(r))[0]);
  await race(()=>c.accept(r,p));
  await race(()=>c.set(o.id,r,'PICKED_UP'));
  await race(()=>c.set(o.id,r,'DELIVERED'));
  await create();
  const reader=connect(c.env.DB_FILE);
  try {
    const events=history(reader,o.id);
    assert.deepEqual(events.map(x=>x.event_type),['ORDER_PLACED','PAYMENT_CONFIRMED','RESTAURANT_ACCEPTED',
      'FOOD_READY','OFFER_CREATED','RIDER_ASSIGNED','ORDER_PICKED_UP','ORDER_DELIVERED']);
    for(const event of events.slice(4)) {
      assert.equal(event.rider_id,r.id);
      assert.equal(event.offer_id,p.offer_id);
    }
    assert.ok(events.every(e=>Number.isSafeInteger(e.occurred_ms)));
    assert.deepEqual(reader.prepare('PRAGMA foreign_key_check').all().results,[]);
  } finally {reader.close();}
});

test('expired offers, pending withdrawal and order cancellation remain distinct',async t=>{
  const c=await setup(t,{QUEUE_WORKERS:'0'});
  const {customers:[a],restaurants:[s],riders:[first,next]}=await c.actors(2);
  const o=await c.ready(a,s);
  const db=c.db;
  await drain({DB:db});
  const [p]=await c.offers(first);
  const offer=sql(db,'SELECT * FROM offers WHERE id=?',p.offer_id).first();
  assert.equal(offer.expires_ms-offer.created_ms,30000);
  db.batch([sql(db,`UPDATE offers SET expires_ms=${NOW}-1 WHERE id=?`,p.offer_id),
    sql(db,`UPDATE orders SET due_ms=${NOW}-1 WHERE id=?`,o.id)]);
  await Promise.all([drain({DB:db}),drain({DB:db})]);
  const [newOffer]=await c.offers(next);
  await c.set(o.id,s,'CANCELLED');
  await assert.rejects(c.set(o.id,s,'CANCELLED'),{status:409});
  const events=history(db,o.id);
  assert.deepEqual(events.slice(4).map(e=>e.event_type),
    ['OFFER_CREATED','OFFER_EXPIRED','OFFER_CREATED','ORDER_CANCELLED','OFFER_CANCELLED']);
  assert.equal(events[5].offer_id,p.offer_id);
  assert.equal(events.at(-1).offer_id,newOffer.offer_id);
});

test('late payment is recorded once without moving the cancellation clock',async t=>{
  const c=await setup(t,{QUEUE_WORKERS:'0'});
  const {customers:[a],restaurants:[s]}=await c.actors();
  const o=await c.create(a,s);
  await c.set(o.id,a,'CANCELLED');
  const closed=history(c.db,o.id).at(-1);
  await c.pay(o,'late');
  await assert.rejects(c.pay(o,'late'),{status:409});
  assert.deepEqual(types(c.db,o.id),['ORDER_PLACED','ORDER_CANCELLED','PAYMENT_CONFIRMED']);
  assert.deepEqual(history(c.db,o.id)[1],closed);
  const result=await c.request('support/ask',a,{order_id:o.id,question:'why is it late?'});
  assert.equal(result.delay_category,'CLOSED');
  assert.equal(result.is_delayed,false);
});

test('a failed event insert rolls back the receipt and both sides of rider assignment',async t=>{
  const c=await setup(t,{QUEUE_WORKERS:'0'});
  const {customers:[a],restaurants:[s],riders:[r]}=await c.actors(1);
  const o=await c.create(a,s);
  const db=c.db;
  db.prepare(`CREATE TEMP TRIGGER fail_history BEFORE INSERT ON order_events
    WHEN NEW.event_type IN ('PAYMENT_CONFIRMED','RIDER_ASSIGNED')
    BEGIN SELECT RAISE(ABORT,'history unavailable'); END`).all();
  await assert.rejects(pay(db,{type:'payment.succeeded',id:'payment',data:{order_id:o.id,amount:180}}),/history unavailable/);
  assert.equal((await c.get(o,a)).paid,false);
  assert.deepEqual(types(db,o.id),['ORDER_PLACED']);
  await c.pay(o,'payment');
  await c.set(o.id,s,'ACCEPTED');
  await c.set(o.id,s,'READY');
  await drain({DB:db});
  const [p]=await c.offers(r);
  await assert.rejects(accept(db,r.id,p.offer_id),/history unavailable/);
  assert.equal((await c.get(o,a)).rider_id,null);
  assert.equal((await c.offers(r))[0].offer_id,p.offer_id);
  assert.equal(types(db,o.id).at(-1),'OFFER_CREATED');
});

for(const version of [1,2]) test('migrate isolated v'+version+' copy twice without fabricating history',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'trayce-history-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const original=join(dir,'source.sqlite'),copy=join(dir,'copy.sqlite');
  const old=new DatabaseSync(original);
  try {
    old.exec('CREATE TABLE migrations (name TEXT PRIMARY KEY)');
    for(const name of ['0001_tables.sql','0002_payment_reconciliation.sql'].slice(0,version)) {
      old.exec(readFileSync(new URL('../../database/migrations/'+name,import.meta.url),'utf8'));
      old.prepare('INSERT INTO migrations VALUES (?)').run(name);
    }
    old.exec(`INSERT INTO actors VALUES
      ('a','customer',0,0,0,1,0,0,1),('s','restaurant',0,0,0,1,0,0,1);
      INSERT INTO orders(id,customer_id,restaurant_id,idem,fingerprint,total,items,lat,lng,
        status,payment_id,created_ms,updated_ms,ready_ms) VALUES
      ('old','a','s','one','x',18000,'[]',0,0,'ACCEPTED','receipt',1,2,NULL),
      ('ready','a','s','two','y',18000,'[]',0,0,'READY','paid',1,3,2);`);
  } finally {old.close();}
  copyFileSync(original,copy);
  connect(copy,true).close();
  const db=connect(copy,true);
  try {
    assert.deepEqual(db.prepare('SELECT name FROM migrations ORDER BY name').all().results.map(r=>r.name),
      ['0001_tables.sql','0002_payment_reconciliation.sql','0003_order_events.sql','0004_dispatch_indexes.sql','0005_operational_indexes.sql','0006_accounts.sql','0007_account_side.sql','0008_menus.sql','0009_search_retries.sql','0010_rider_available.sql']);
    assert.equal(db.prepare('SELECT count(*) AS n FROM order_events').first().n,0);
    const support=order_id=>ask(db,{sub:'a',role:'customer'},{order_id,question:'why is it late?'});
    const legacy=await support('old');
    assert.equal(legacy.status,'ACCEPTED');
    assert.equal(legacy.stage_age_seconds,null);
    assert.equal(legacy.is_delayed,null);
    assert.equal(legacy.delay_category,'UNKNOWN');
    const ready=await support('ready');
    assert.ok(ready.food_ready_seconds>0);
    assert.equal(ready.assignment_wait_seconds,null);
    assert.equal(db.prepare("SELECT payment_id FROM orders WHERE id='old'").first().payment_id,'receipt');
    db.prepare(`UPDATE orders SET status='READY',ready_ms=${NOW},updated_ms=${NOW} WHERE id='old'`).all();
    assert.deepEqual(types(db,'old'),['FOOD_READY']);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all().results,[]);
  } finally {db.close();}
});

test('expiry at the 30-second deadline is recorded once and never restarts the search',async t=>{
  const c=await setup(t,{QUEUE_WORKERS:'0'});
  const {customers:[a],restaurants:[s],riders:[r]}=await c.actors(2);
  const o=await c.ready(a,s);
  await drain({DB:c.db});
  const [p]=await c.offers(r);
  const created=sql(c.db,'SELECT created_ms FROM offers WHERE id=?',p.offer_id).first().created_ms;
  const tick=age=>drain({DB:{...c.db,prepare:q=>c.db.prepare(q.replaceAll(NOW,String(created+age)))}});
  await tick(29999);
  assert.equal(types(c.db,o.id).includes('OFFER_EXPIRED'),false);
  await tick(30000);
  assert.equal(types(c.db,o.id).filter(x=>x==='OFFER_EXPIRED').length,1);
  await tick(30001);
  assert.equal(types(c.db,o.id).filter(x=>x==='OFFER_EXPIRED').length,1);
  const support=await c.request('support/ask',a,{order_id:o.id,question:'why is it late?'});
  assert.equal(support.expired_offers,1);
  assert.equal(support.assignment_wait_seconds,support.food_ready_seconds);
});

test('a failed second write rolls back assignment history already inserted by the first write',async t=>{
  const c=await setup(t,{QUEUE_WORKERS:'0'});
  const {customers:[a],restaurants:[s],riders:[r]}=await c.actors(1);
  const o=await c.ready(a,s);
  await drain({DB:c.db});
  const [p]=await c.offers(r);
  c.db.prepare(`CREATE TEMP TRIGGER break_accept BEFORE UPDATE OF state ON offers
    WHEN NEW.state='ACCEPTED' AND EXISTS (
      SELECT 1 FROM order_events WHERE event_type='RIDER_ASSIGNED' AND offer_id=NEW.id
    ) BEGIN SELECT RAISE(ABORT,'second write failed'); END`).all();
  await assert.rejects(accept(c.db,r.id,p.offer_id),/second write failed/);
  assert.equal(types(c.db,o.id).at(-1),'OFFER_CREATED');
  assert.equal((await c.get(o,a)).rider_id,null);
  assert.equal((await c.offers(r))[0].offer_id,p.offer_id);
  await c.accept(r,p);
  assert.equal(types(c.db,o.id).filter(x=>x==='RIDER_ASSIGNED').length,1);
});
