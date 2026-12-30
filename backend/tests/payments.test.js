import test from 'node:test';
import assert from 'node:assert/strict';
import {createHmac} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {setup} from './helpers.js';
import {sql} from '../api/common.js';

test('migration preserves old receipts and includes existing paid cancellations',t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const migrate=name=>db.exec(readFileSync(new URL('../../database/migrations/'+name,import.meta.url),'utf8'));
  migrate('0001_tables.sql');
  db.exec(`INSERT INTO actors VALUES
    ('a','customer',0,0,0,1,0,0,1),('s','restaurant',0,0,0,1,0,0,1);
    INSERT INTO orders(id,customer_id,restaurant_id,idem,fingerprint,total,items,lat,lng,
      status,payment_id,created_ms,updated_ms) VALUES
    ('old','a','s','one','x',18000,'[]',0,0,'CANCELLED','old-event',1,2),
    ('live','a','s','two','y',18000,'[]',0,0,'PLACED',NULL,1,2);`);
  migrate('0002_payment_reconciliation.sql');
  const rows=db.prepare('SELECT * FROM payment_reconciliation').all();
  assert.equal(rows.length,1);
  assert.equal(rows[0].reason,'CANCELLED_AFTER_PAYMENT');
  assert.equal(rows[0].payment_id,'old-event');
  assert.throws(()=>db.exec("UPDATE orders SET payment_id='old-event' WHERE id='live'"),/UNIQUE/);
});

async function fixture(t) {
  const c=await setup(t,{QUEUE_WORKERS:'0'});
  const {customers:[customer],restaurants:[shop]}=await c.actors(0,1,1);
  const order=await c.create(customer,shop);
  return {...c,customer,shop,order};
}

test('webhook authenticates the original bytes before parsing and rejects invalid headers',async t=>{
  const c=await fixture(t);
  const now=Math.floor(Date.now()/1000);
  const raw=JSON.stringify({id:'receipt',type:'payment.succeeded',data:{order_id:c.order.id,amount:180},note:'₹'},null,2);
  const sign=(body,ts=now)=>{
    const mac=createHmac('sha256',c.env.WEBHOOK_SECRET).update(ts+'.'+body).digest('hex');
    return 't='+ts+',v1='+mac;
  };
  const send=(body,sig)=>c.request('payments/webhook',null,body,{'X-Signature':sig});
  const signature=sign(raw);
  for(const invalid of ['',signature.slice(0,-1),signature+',v1=x',sign(raw,now-301),sign(raw,now+600)]) {
    await assert.rejects(send(raw,invalid),{status:401});
  }
  await assert.rejects(send(raw+' ',signature),{status:401});
  await assert.rejects(send('{',signature),{status:401});
  await assert.rejects(send('{',sign('{')),{status:400});
  await assert.rejects(c.pay(c.order,'forged',now,'incorrect'),{status:401});
  assert.equal((await c.get(c.order,c.customer)).paid,false);
  assert.equal((await send(raw,signature)).paid,true);
  await assert.rejects(send(raw,signature),{status:409});
});

test('unknown order, wrong amount and unpaid restaurant acceptance leave receipts untouched',async t=>{
  const c=await fixture(t);
  await assert.rejects(c.pay({id:'missing',total:180},'retry'),{status:404});
  await assert.rejects(c.pay({...c.order,total:179.99},'retry'),{status:422});
  await assert.rejects(c.set(c.order.id,c.shop,'ACCEPTED'),{status:409});
  assert.equal((await c.pay(c.order,'retry')).paid,true);
  await c.set(c.order.id,c.shop,'ACCEPTED');
  await assert.rejects(c.pay(c.order,'another'),{status:409});
});

test('invalid webhook money is rejected before writing a receipt',async t=>{
  const c=await fixture(t);
  for(const total of [0,-1,'180',180.001,180.00000001,null,{valueOf:1,toString:1}]) {
    await assert.rejects(c.pay({...c.order,total}),{status:400});
  }
  assert.equal((await c.get(c.order,c.customer)).paid,false);
});

test('a cancelled order records a late receipt once without reopening or dispatching',async t=>{
  const c=await fixture(t);
  const {id}=c.order;
  await c.set(id,c.customer,'CANCELLED');
  await assert.rejects(c.pay({...c.order,total:181},'late'),{status:422});
  const results=await Promise.allSettled(Array.from({length:8},()=>c.pay(c.order,'late')));
  const ok=results.filter(r=>r.status==='fulfilled');
  assert.equal(ok.length,1);
  assert.equal(ok[0].value.status,'CANCELLED');
  assert.equal(ok[0].value.paid,true);
  assert.equal(results.filter(r=>r.reason?.status===409).length,7);
  const record=sql(c.db,'SELECT * FROM payment_reconciliation WHERE order_id=?',id).first();
  assert.equal(record.payment_id,'late');
  assert.equal(record.amount_minor,18000);
  assert.equal(record.reason,'LATE_PAYMENT');
  assert.ok(record.recorded_ms>0);
  assert.equal(sql(c.db,'SELECT due_ms FROM orders WHERE id=?',id).first().due_ms,null);
  await assert.rejects(c.set(id,c.shop,'ACCEPTED'),{status:409});
  await assert.rejects(c.pay(await c.create(c.customer,c.shop),'late'),{status:409});
  await assert.rejects(c.pay(c.order,'second'),{status:409});
});

test('payment and cancellation in either order produce one reconciliation entry',async t=>{
  const c=await fixture(t);
  await c.pay(c.order);
  await c.set(c.order.id,c.shop,'CANCELLED');
  assert.equal(sql(c.db,'SELECT reason FROM payment_reconciliation').first().reason,'CANCELLED_AFTER_PAYMENT');
  for(let i=0;i<6;i++) {
    const o=await c.create(c.customer,c.shop);
    await Promise.all([c.set(o.id,c.customer,'CANCELLED'),c.pay(o)]);
    const result=await c.get(o,c.customer);
    assert.equal(result.status,'CANCELLED');
    assert.equal(result.paid,true);
    assert.equal(sql(c.db,'SELECT count(*) AS n FROM payment_reconciliation WHERE order_id=?',o.id).first().n,1);
  }
});

test('concurrent duplicate event across two orders has only one winner',async t=>{
  const c=await fixture(t);
  const other=await c.create(c.customer,c.shop);
  const attempts=await Promise.allSettled(Array.from({length:12},(_,i)=>c.pay(i%2?other:c.order,'shared')));
  assert.equal(attempts.filter(r=>r.status==='fulfilled').length,1);
  assert.equal(attempts.filter(r=>r.reason?.status===409).length,11);
  assert.equal(sql(c.db,'SELECT count(payment_id) AS n FROM orders').first().n,1);
});
