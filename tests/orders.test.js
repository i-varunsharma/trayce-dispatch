import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {setup} from './helpers.js';
import {near} from '../scripts/client.js';

async function fixture(t) {
  const c=await setup(t,{QUEUE_WORKERS:'0'});
  const {customers:[a],restaurants:[s],riders:[r]}=await c.actors(1);
  // Unlike client.create, send exactly the given fields and no default location.
  const order=(body,key=randomUUID())=>c.request('orders',a,{restaurant_id:s.id,total:180,...body},{'Idempotency-Key':key});
  return {...c,a,s,r,order};
}
const drop={lat:28.63,lng:77.22};

test('a text delivery address falls back to the customer location',async t=>{
  const c=await fixture(t);
  const delivery_address='221B, Sector 14, near the metro station, Gurugram';
  const o=await c.order({delivery_address},'text');
  assert.deepEqual(o.delivery_location,near);
  assert.deepEqual(o.delivery_location,(await c.order({})).delivery_location);
  assert.equal((await c.order({delivery_address},'text')).id,o.id);
  await assert.rejects(c.order({delivery_address:'Another street'},'text'),{status:409});
  assert.ok((await c.order({delivery_address:'लंबा पता '.repeat(100)})).id);
});

test('explicit coordinates win over address text, and address objects still work',async t=>{
  const c=await fixture(t);
  assert.deepEqual((await c.order({delivery_address:'Block C',delivery_location:drop})).delivery_location,drop);
  assert.deepEqual((await c.order({delivery_address:drop})).delivery_location,drop);
  await assert.rejects(c.order({delivery_address:near,delivery_location:drop}),{status:400});
  for(const delivery_address of ['','   ',null,42,[],{street:'Block C'}])
    await assert.rejects(c.order({delivery_address}),{status:400});
  await assert.rejects(c.order({delivery_location:'Block C'}),{status:400});
});

test('latitude and longitude are aliases for orders, riders and evaluation actors',async t=>{
  const c=await fixture(t);
  const alias={latitude:drop.lat,longitude:drop.lng};
  for(const point of [alias,{...alias,...drop},{lat:drop.lat,longitude:drop.lng}]) {
    assert.deepEqual((await c.order({delivery_location:point})).delivery_location,drop);
    const ping=await c.ping(c.r,point);
    assert.deepEqual({lat:ping.lat,lng:ping.lng},drop);
    assert.equal((await c.actors(1,0,0,1,point)).riders.length,1);
  }
  for(const point of [{...alias,lat:drop.lat+1,lng:drop.lng},{...drop,longitude:0},{...drop,latitude:null},
    {latitude:91,longitude:0},{latitude:'28',longitude:77},{latitude:28}]) {
    await assert.rejects(c.order({delivery_location:point}),{status:400});
    await assert.rejects(c.ping(c.r,point),{status:400});
    await assert.rejects(c.actors(1,0,0,1,point),{status:400});
  }
});

test('a total may exceed the item sum, and the payment must equal that total',async t=>{
  const c=await fixture(t);
  const items=[{name:'Thali',quantity:2,price:90}];
  await assert.rejects(c.order({items,total:179.99}),{status:400});
  assert.equal((await c.order({items,total:180})).total,180);
  const o=await c.order({items,total:214.5});
  assert.equal(o.total,214.5);
  for(const total of [180,214.49,214.51]) await assert.rejects(c.pay({...o,total}),{status:422});
  assert.equal((await c.get(o,c.a)).paid,false);
  assert.equal((await c.pay(o)).paid,true);
});
