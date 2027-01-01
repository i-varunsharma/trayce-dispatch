// Evaluation actors hold tokens that anyone can create. People with a login must never
// share an order, an offer or a view with them, in either direction.
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,readFileSync,readdirSync,rmSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {AREA,browser,person,setup,team} from './helpers.js';
import {connect} from '../../database/db.js';
import {issue} from '../api/auth.js';
import {NOW,sql} from '../api/common.js';
import {drain} from '../api/dispatch.js';
import {audit} from '../scripts/audit.js';

const away=(lat,lng=0)=>({lat:AREA.lat+lat,lng:AREA.lng+lng});
/** One restaurant, rider and customer with a login, beside one evaluation set at the same place. */
async function both(t,options={QUEUE_WORKERS:'0'}) {
  const {c,admin,shop,ravi}=await team(t,[['shop','restaurant'],['ravi','rider']],options);
  const asha=browser(c);
  asha.id=(await asha.signUp(person('asha@x.test'))).body.id;
  const {riders:[rider],restaurants:[store],customers:[buyer]}=await c.actors(1,1,1,2,AREA);
  const online=(b,at=AREA)=>b.json('POST',`riders/${b.id}/location`,at);
  const offers=async b=>(await b.json('GET',`riders/${b.id}/offers`)).body.offers;
  /** An account order, paid and ready. */
  async function ready() {
    const {body}=await asha.order(shop.id),at='orders/'+body.id;
    await asha.json('POST',at+'/pay',{});
    await shop.json('POST',at+'/status',{status:'ACCEPTED'});
    assert.equal((await shop.json('POST',at+'/status',{status:'READY'})).status,200);
    return body;
  }
  return {c,admin,shop,ravi,asha,rider,store,buyer,online,offers,ready};
}

test('an order never joins a login with an evaluation actor',async t=>{
  const {c,asha,shop,store,buyer}=await both(t);
  const mixed=await asha.order(store.id);
  assert.deepEqual([mixed.status,mixed.body.error.code],[404,'NOT_FOUND']);
  await assert.rejects(c.create(buyer,shop),{status:404});
  assert.equal(c.db.prepare('SELECT count(*) n FROM orders').first().n,0);
  // Each side still works on its own.
  assert.equal((await asha.order(shop.id)).status,201);
  assert.equal((await c.create(buyer,store)).status,'PLACED');
  assert.deepEqual(c.db.prepare('SELECT account FROM orders ORDER BY account').all().results.map(o=>o.account),[0,1]);
});

test('dispatch offers each order only to riders of its own side, even when another is nearer',async t=>{
  const {c,ravi,rider,store,buyer,online,offers,ready}=await both(t);
  // The evaluation rider stands at the restaurant. Ravi is two kilometres away.
  await online(ravi,away(0.018));
  const order=await ready();
  await drain({DB:c.db});
  assert.deepEqual((await offers(ravi)).map(o=>o.order_id),[order.id]);
  assert.deepEqual(await c.offers(rider),[]);
  // And the other way round, with Ravi now the nearer one.
  await online(ravi);
  await c.ping(rider,away(0.018));
  const theirs=await c.ready(buyer,store);
  await drain({DB:c.db});
  assert.deepEqual((await c.offers(rider)).map(o=>o.order_id),[theirs.id]);
  assert.deepEqual((await offers(ravi)).map(o=>o.order_id),[order.id]);
  assert.equal(audit(c.db).invalid,0);
});

test('with only evaluation riders online, an account order keeps waiting',async t=>{
  const {c,rider,ready}=await both(t);
  const {id}=await ready();
  await drain({DB:c.db});
  assert.deepEqual(await c.offers(rider),[]);
  assert.ok(sql(c.db,'SELECT due_ms FROM orders WHERE id=?',id).first().due_ms>0);
});

test('free evaluation riders do not hide a shortage of account riders',async t=>{
  const {c,ravi,online,offers,ready}=await both(t);
  await c.actors(5,0,0,10,AREA);
  // Ravi is outside the normal radius and inside the wider one.
  await online(ravi,away(0.055));
  for(let i=0;i<3;i++) await ready();
  await drain({DB:c.db,RADIUS_M:'5000',SURGE_RADIUS_M:'8000'});
  const got=await offers(ravi);
  assert.equal(got.length,2);
  assert.ok(got.every(o=>o.radius_m===8000));
});

test('an offer that crossed sides before the upgrade cannot be accepted',async t=>{
  const {c,rider,ready}=await both(t);
  const {id}=await ready(),offer=randomUUID();
  sql(c.db,`INSERT INTO offers(id,order_id,rider_id,state,created_ms,expires_ms,radius_m)
    VALUES (?,?,?,'PENDING',${NOW},${NOW}+30000,5000)`,offer,id,rider.id).all();
  await assert.rejects(c.accept(rider,{offer_id:offer}),{status:409});
  const order=sql(c.db,'SELECT rider_id,accepted_offer FROM orders WHERE id=?',id).first();
  assert.deepEqual({...order},{rider_id:null,accepted_offer:null});
});

test('an admin token and an admin login each see only their own side',async t=>{
  const {c,admin,asha,store,buyer,shop}=await both(t);
  const {body:mine}=await asha.order(shop.id),theirs=await c.create(buyer,store);
  const ops={token:await issue(c.env.JWT_SECRET,'ops','admin')};
  const list=async()=>(await c.request('orders',ops)).orders.map(o=>o.id);
  assert.deepEqual(await list(),[theirs.id]);
  assert.deepEqual((await c.request('admin/delays',ops)).orders.map(o=>o.id),[theirs.id]);
  assert.deepEqual((await admin.json('GET','orders')).body.orders.map(o=>o.id),[mine.id]);
  assert.deepEqual((await admin.json('GET','admin/delays')).body.orders.map(o=>o.id),[mine.id]);

  const question={question:'Where is the order?'};
  for(const [method,path,body] of [['GET','orders/ID'],['GET','orders/ID/track'],
    ['POST','orders/ID/status',{status:'CANCELLED'}],['POST','support/ask',question]]) {
    const call=id=>[path.replace('ID',id),body===question?{...question,order_id:id}:body];
    await assert.rejects(c.request(call(mine.id)[0],ops,call(mine.id)[1]),{status:404},path);
    assert.equal((await admin.json(method,...call(theirs.id))).status,404,path);
  }
  assert.equal((await c.get(theirs,ops)).id,theirs.id);
  assert.equal((await admin.json('GET','orders/'+mine.id)).body.id,mine.id);
  // Creating logins is for a person who has one.
  await assert.rejects(c.request('accounts',ops,{role:'rider',...person('fake@x.test')}),{status:403});
});

test('a token cannot act for a person with a login, and the other customer still gets a 403',async t=>{
  const {c,asha,ravi,shop,store,buyer}=await both(t);
  const {body:order}=await asha.order(shop.id);
  for(const [who,role] of [[asha,'customer'],[shop,'restaurant'],[ravi,'rider']]) {
    const forged={id:who.id,token:await issue(c.env.JWT_SECRET,who.id,role)};
    await assert.rejects(c.get(order,forged),{status:401},role);
    await assert.rejects(c.request('orders',forged),{status:401},role);
    if(role==='rider') await assert.rejects(c.ping(forged,AREA),{status:401});
  }
  await assert.rejects(c.get(order,buyer),{status:404});
  const {customers:[other]}=await c.actors(0,0,1);
  await assert.rejects(c.get(await c.create(buyer,store),other),{status:403});
});

test('upgrading marks existing logins and their orders, and withdraws a mixed offer',t=>{
  const dir=mkdtempSync(join(tmpdir(),'trayce-worlds-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file=join(dir,'old.sqlite'),old=new DatabaseSync(file),folder=new URL('../../database/migrations/',import.meta.url);
  old.exec('CREATE TABLE migrations(name TEXT PRIMARY KEY)');
  for(const name of readdirSync(folder).sort().slice(0,6)) {
    old.exec(readFileSync(new URL(name,folder),'utf8'));
    old.prepare('INSERT INTO migrations VALUES (?)').run(name);
  }
  const actor=(id,role)=>`INSERT INTO actors VALUES ('${id}','${role}',${role==='rider'?2:0},0,0,1,0,0,1);`;
  const login=(id,role)=>`INSERT INTO accounts VALUES ('${id}','${role}','n','${id}@x.test','p',1);`;
  const order=(id,a,s)=>`INSERT INTO orders(id,customer_id,restaurant_id,idem,fingerprint,total,items,lat,lng,status,payment_id,created_ms,updated_ms,ready_ms,due_ms)
    VALUES ('${id}','${a}','${s}','${id}','x',18000,'[]',0,0,'READY','pay-${id}',1,1,1,1);`;
  old.exec(actor('a','customer')+actor('s','restaurant')+login('a','customer')+login('s','restaurant')+
    actor('ea','customer')+actor('es','restaurant')+actor('er','rider')+order('o','a','s')+order('eo','ea','es')+
    `INSERT INTO offers VALUES ('p','o','er','PENDING',1,2,5000),('ep','eo','er','PENDING',1,2,5000);`);
  old.close();
  const db=connect(file,true);
  try {
    const ids=table=>db.prepare(`SELECT id FROM ${table} WHERE account=1 ORDER BY id`).all().results.map(r=>r.id);
    assert.deepEqual([ids('actors'),ids('orders')],[['a','s'],['o']]);
    assert.deepEqual(db.prepare('SELECT id,state FROM offers ORDER BY id').all().results.map(p=>p.id+' '+p.state),
      ['ep PENDING','p CANCELLED']);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all().results,[]);
  } finally { db.close(); }
});

test('evaluation orders keep exactly the published fields',async t=>{
  const c=await setup(t,{QUEUE_WORKERS:'0'});
  const {riders:[r],restaurants:[s],customers:[a]}=await c.actors(1);
  const receipt=['created_at','customer_id','delivery_location','id','items','paid','restaurant_id','rider_id','status','total','updated_at'];
  const tracked=[...receipt,'eta','eta_seconds','rider_location'].sort();
  const keys=o=>Object.keys(o).sort();
  const o=await c.create(a,s);
  assert.deepEqual(keys(o),receipt);
  assert.deepEqual(keys(await c.pay(o)),[...receipt,'received'].sort());
  assert.deepEqual(keys(await c.set(o.id,s,'ACCEPTED')),receipt);
  await c.set(o.id,s,'READY');
  assert.deepEqual(keys(await c.get(o,a)),tracked);
  await drain({DB:c.db});
  const [offer]=await c.offers(r);
  assert.deepEqual(keys(offer),['expires_ms','offer_id','order_id','radius_m']);
  assert.deepEqual(keys(await c.accept(r,offer)),[...receipt,'offer_id','order_id'].sort());
  const ops={token:await issue(c.env.JWT_SECRET,'ops','admin')};
  assert.deepEqual(keys((await c.request('admin/delays',ops)).orders[0]),['age_seconds','assignment_wait_seconds','delay_category',
    'delay_reason','expired_offers','food_ready_seconds','id','is_delayed','last_ping_age_seconds','order_age_seconds',
    'stage','stage_age_seconds','status','threshold_seconds','verified_root_cause']);
});
