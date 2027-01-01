import test from 'node:test';
import assert from 'node:assert/strict';
import {createHmac} from 'node:crypto';
import {setup} from './helpers.js';
import {near} from '../scripts/client.js';
import {issue} from '../api/auth.js';
import {drain} from '../api/dispatch.js';
import {sql} from '../api/common.js';
import app from '../api/index.js';

const fixture=async t=>{
  const c=await setup(t,{QUEUE_WORKERS:'0'});
  const {customers:[a,b],restaurants:[s,s2],riders:[r,r2]}=await c.actors(2,2,2);
  return {...c,a,b,s,s2,r,r2};
};
function signed(secret,claims) {
  const encode=value=>Buffer.from(JSON.stringify(value)).toString('base64url');
  const input=encode({alg:'HS256',typ:'JWT'})+'.'+encode(claims);
  return {token:input+'.'+createHmac('sha256',secret).update(input).digest('base64url')};
}
test('JWT checks signature, expiry, role, issuer, audience, subject and validity window',async t=>{
  const c=await fixture(t);
  const now=Math.floor(Date.now()/1000);
  const claims={sub:'ops',role:'admin',iss:'trayce',aud:'api',iat:now,exp:now+600};
  const request=who=>c.request('admin/delays',who);
  await request(signed(c.env.JWT_SECRET,claims));
  await assert.rejects(request(signed('different',claims)),{status:401});
  for(const override of [{exp:now},{exp:now-1},{role:'unknown'},{iss:'other'},{aud:'another'},
    {sub:42},{sub:' '},{exp:'tomorrow'},{nbf:now+60},{iat:now+600}]) {
    await assert.rejects(request(signed(c.env.JWT_SECRET,{...claims,...override})),{status:401});
  }
});

test('only authorized actors can access orders, rider functions, SSE, support and operations',async t=>{
  const c=await fixture(t);
  const o=await c.create(c.a,c.s);
  await c.pay(o);
  await assert.rejects(c.set(o.id,c.s2,'ACCEPTED'),{status:403});
  await assert.rejects(c.get(o,c.b),{status:403});
  await assert.rejects(c.request('riders/'+c.r.id+'/location',c.r2,near),{status:403});
  await c.set(o.id,c.s,'ACCEPTED');
  await c.set(o.id,c.s,'READY');
  await drain({DB:c.db});
  const [p]=await c.offers(c.r);
  await assert.rejects(c.request('riders/'+c.r.id+'/offers/'+p.offer_id+'/accept',c.r2,{}),{status:403});
  await assert.rejects(c.accept(c.r2,p),{status:404});
  for(const actor of [null,c.b,c.s,c.r]) {
    const status=actor?403:401;
    await assert.rejects(c.request('orders/'+o.id+'/track',actor),{status});
    await assert.rejects(c.request('support/ask',actor,{order_id:o.id,question:'where?'}),{status});
    await assert.rejects(c.request('admin/delays',actor),{status});
  }
  await c.accept(c.r,p);
  await assert.rejects(c.set(o.id,c.r,'CANCELLED'),{status:403});
  await assert.rejects(c.set(o.id,c.a,'CANCELLED'),{status:409});
  await c.set(o.id,c.r,'PICKED_UP');
  const admin={token:await issue(c.env.JWT_SECRET,'ops','admin')};
  for(const who of [admin,c.s,c.a]) await assert.rejects(c.set(o.id,who,'CANCELLED'),{status:409});
  await c.set(o.id,c.r,'DELIVERED');
  await assert.rejects(c.set(o.id,admin,'CANCELLED'),{status:409});
  const other=await c.ready(c.a,c.s);
  await c.set(other.id,admin,'CANCELLED');
});

test('malformed and oversized JSON return the error envelope without creating orders',async t=>{
  const c=await fixture(t);
  for(const [body,status,code] of [['{',400,'INVALID_JSON'],['null',400,'INVALID_INPUT'],
    ['[]',400,'INVALID_INPUT'],['x'.repeat(65537),413,'BODY_TOO_LARGE']]) {
    await assert.rejects(c.request('orders',c.a,body,{'Idempotency-Key':'bad'}),err=>{
      assert.equal(err.status,status);
      assert.equal(err.data.error.code,code);
      assert.equal(typeof err.data.error.message,'string');
      return true;
    });
  }
  assert.equal(sql(c.db,'SELECT count(*) AS n FROM orders').first().n,0);
});

test('order amounts, priced items and quantities reject invalid types, precision and conflicts',async t=>{
  const c=await fixture(t);
  const invalid=[...[0,-1,'180',180.001,180.00000001,10000000.01,{toString:0}].map(total=>({total})),
    ...[0,null,1.2,1001,'1'].map(quantity=>({items:[{name:'meal',price:180,quantity}]})),
    {items:[{name:'meal',price:null}]},{total:null,items:[{name:'meal',price:180}]},
    {items:[{name:'meal',price:181},{name:'drink'}]},
    {amount:190},{items:[{name:'meal',quantity:1,qty:0,price:180}]}];
  for(const body of invalid) await assert.rejects(c.create(c.a,c.s,undefined,body),{status:400});
  const o=await c.request('orders',c.a,{restaurant_id:c.s.id,items:[{name:'meal',price:59.99,quantity:3}]},
    {'Idempotency-Key':'minor-units'});
  assert.equal(o.total,179.97);
  assert.equal(sql(c.db,'SELECT total FROM orders WHERE id=?',o.id).first().total,17997);
});

test('location validation applies to orders, rider pings and evaluation actors',async t=>{
  const c=await fixture(t);
  for(const point of [{lat:91,lng:0},{lat:0,lng:-181},{lat:'28',lng:77},{lat:0},null]) {
    await assert.rejects(c.ping(c.r,point),{status:400});
    await assert.rejects(c.actors(1,1,1,1,point),{status:400});
    await assert.rejects(c.create(c.a,c.s,undefined,{delivery_location:point}),{status:400});
  }
  await c.ping(c.r,{lat:-90,lng:180});
});

test('same-key concurrent orders return one 201, canonical retries 200 and conflicts 409',async t=>{
  const c=await fixture(t);
  const request=async body=>{
    const r=await fetch(c.base+'/api/orders',{method:'POST',headers:{Authorization:'Bearer '+c.a.token,
      'Idempotency-Key':'shared'},body:JSON.stringify(body)});
    return {status:r.status,data:await r.json()};
  };
  const results=await Promise.all(Array.from({length:12},(_,i)=>request(i%2?
    {restaurant_id:c.s.id,total:180}:{total:181,restaurant_id:c.s.id})));
  const created=results.filter(r=>r.status===201);
  assert.equal(created.length,1);
  assert.equal(results.filter(r=>r.status===200 && r.data.id===created[0].data.id).length,5);
  assert.equal(results.filter(r=>r.status===409 && r.data.error.code==='KEY_CONFLICT').length,6);
  assert.equal((await request({total:created[0].data.total,restaurant_id:c.s.id})).status,200);
  assert.equal(sql(c.db,'SELECT count(*) AS n FROM orders').first().n,1);
});

test('evaluation quota follows the transport peer even when forwarding headers change',async t=>{
  const c=await fixture(t);
  t.mock.method(Date,'now',()=>1700000000000);
  const call=async (peerAddress,i)=>{
    const req=new Request(c.base+'/api/eval/actors',{method:'POST',
      headers:{'cf-connecting-ip':'192.0.2.'+i,'x-forwarded-for':'192.0.2.'+i},
      body:JSON.stringify({riders:0,customers:0,restaurants:0,near,rider_capacity:1})});
    return app.fetch(req,{...c.env,DB:c.db,peerAddress});
  };
  for(let i=0;i<60;i++) assert.equal((await call('peer-a',i)).status,201);
  const blocked=await call('peer-a',60);
  assert.equal(blocked.status,429);
  assert.equal((await blocked.json()).error.code,'RATE_LIMITED');
  assert.equal((await call('peer-b',60)).status,201);
});

test('invalid order metadata cannot cause an internal error or ambiguous fingerprint',async t=>{
  const c=await fixture(t);
  for(const extra of ['['.repeat(5000)+'0'+']'.repeat(5000),'1e400']) {
    const body='{"restaurant_id":"'+c.s.id+'","total":180,"meta":'+extra+'}';
    await assert.rejects(c.request('orders',c.a,body,{'Idempotency-Key':'metadata'}),{status:400});
  }
});

test('empty-body offer acceptance is valid but malformed JSON cannot claim an offer',async t=>{
  const c=await fixture(t);
  await c.ready(c.a,c.s);
  await drain({DB:c.db});
  const [offer]=await c.offers(c.r);
  const path='riders/'+c.r.id+'/offers/'+offer.offer_id+'/accept';
  await assert.rejects(c.request(path,c.r,'{'),{status:400});
  const result=await c.request(path,c.r,undefined,{},'POST');
  assert.equal(result.rider_id,c.r.id);
});

test('evaluation accepts the documented shape and rejects invalid capacity and counts',async t=>{
  const c=await setup(t,{QUEUE_WORKERS:'0'});
  for(const value of [0,11,1.2,'1',null]) await assert.rejects(c.actors(1,1,1,value),{status:400});
  for(const value of [-1,501,1.2,'1',null]) await assert.rejects(c.actors(value),{status:400});
  const data=await c.actors(2,1,1,2);
  assert.deepEqual(Object.keys(data).sort(),['customers','restaurants','riders']);
  assert.equal(data.riders[0].capacity,2);
  assert.ok(data.riders.every(r=>r.id && r.token));
});

test('OpenAPI retains routes and describes order, webhook and error requirements',async t=>{
  const c=await setup(t,{QUEUE_WORKERS:'0'});
  const {paths}=await (await fetch(c.base+'/openapi.json')).json();
  const published=['/api/eval/actors','/api/orders','/api/payments/webhook','/api/orders/{id}/status','/api/riders/{id}/location',
    '/api/riders/{id}/offers','/api/riders/{id}/offers/{offerId}/accept','/api/orders/{id}','/api/orders/{id}/track',
    '/api/support/ask','/api/admin/delays','/health'];
  const accounts=['/api/auth/signup','/api/auth/login','/api/auth/logout','/api/auth/me','/api/accounts','/api/orders/{id}/pay','/api/orders/{id}/search',
    '/api/restaurants/{id}/menu','/api/restaurants/{id}/menu/{itemId}','/api/riders/{id}/availability'];
  assert.deepEqual(Object.keys(paths).sort(),[...published,...accounts].sort());
  const orders=paths['/api/orders'].post;
  const webhook=paths['/api/payments/webhook'].post;
  assert.equal(orders.parameters[0].name,'Idempotency-Key');
  assert.equal(orders.requestBody.content['application/json'].schema.properties.total.multipleOf,0.01);
  assert.ok(orders.responses[200] && orders.responses[201] && orders.responses[409]);
  assert.equal(webhook.parameters[0].name,'X-Signature');
  assert.deepEqual(webhook.security,[]);
  for(const code of [400,401,404,409,413,422,429]) {
    assert.ok(webhook.responses[code].content['application/json'].schema.properties.error);
  }
  assert.ok(paths['/api/eval/actors'].post.responses[201]);
});
