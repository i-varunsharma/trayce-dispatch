// A customer with a login chooses dishes. The server alone decides what they cost.
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {browser,person,team} from './helpers.js';
import {issue} from '../api/auth.js';

async function kitchen(t) {
  const all=await team(t,[['shop','restaurant'],['other','restaurant'],['ravi','rider']],{QUEUE_WORKERS:'0'});
  const asha=browser(all.c),{shop}=all,menu=`restaurants/${shop.id}/menu`;
  await asha.signUp(person('asha@x.test'));
  const order=(body,key=randomUUID())=>asha.json('POST','orders',{restaurant_id:shop.id,...body},{'idempotency-key':key});
  const add=async(name,price)=>(await shop.json('POST',menu,{name,price})).body.id;
  const code=r=>[r.status,r.body.error?.code];
  const count=()=>all.c.db.prepare('SELECT count(*) n FROM orders').first().n;
  return {...all,asha,menu,order,add,code,count};
}

test('the customer cannot set a price, and the total comes from the menu',async t=>{
  const {shop,order,add,code,count,asha}=await kitchen(t);
  const line={menu_item_id:shop.dish};
  for(const [body,expected] of [
    // The request that used to buy a thali for one paisa.
    [{items:[{name:'Veg thali',quantity:1,price:0.01}]},[400,'INVALID_INPUT']],
    [{total:0.01},[400,'INVALID_INPUT']],
    [{items:[{...line,price:0.01}]},[400,'INVALID_INPUT']],
    [{items:[{...line,unit_price:180}]},[400,'INVALID_INPUT']],
    [{total:0.01,items:[line]},[409,'PRICE_CHANGED']],
    [{amount:181,items:[line]},[409,'PRICE_CHANGED']],
    [{items:[]},[400,'INVALID_INPUT']],[{items:[null]},[400,'INVALID_INPUT']],[{items:'x'},[400,'INVALID_INPUT']],
    [{items:[{...line,quantity:0}]},[400,'INVALID_INPUT']],[{items:[{...line,quantity:1.5}]},[400,'INVALID_INPUT']],
  ]) assert.deepEqual(code(await order(body)),expected,JSON.stringify(body));
  assert.equal(count(),0);

  const lassi=await add('Lassi',59.99);
  const {status,body}=await order({total:539.97,items:[{...line,quantity:2,name:'Free thali'},{menu_item_id:lassi,quantity:3}]});
  assert.deepEqual([status,body.total],[201,539.97]);
  // The name on the order is the restaurant's too.
  assert.deepEqual(body.items,[{menu_item_id:shop.dish,name:'Veg thali',quantity:2,price:180},
    {menu_item_id:lassi,name:'Lassi',quantity:3,price:59.99}]);
  assert.equal((await asha.json('POST',`orders/${body.id}/pay`,{})).body.total,539.97);
});

test('a price change never alters an order that exists, and a stale total is refused',async t=>{
  const {shop,menu,order,code,count,asha}=await kitchen(t);
  const body={total:180,items:[{menu_item_id:shop.dish,quantity:1}]},key=randomUUID();
  const first=await order(body,key);
  assert.equal(first.status,201);
  assert.equal((await shop.json('POST',`${menu}/${shop.dish}`,{price:220})).body.price,220);
  // The answer to the first request was lost. The retry finds that order, at its old price.
  const again=await order(body,key);
  assert.deepEqual([again.status,again.body.id,again.body.total],[200,first.body.id,180]);
  assert.deepEqual(code(await order({...body,total:220},key)),[409,'KEY_CONFLICT']);
  assert.deepEqual(code(await order(body)),[409,'PRICE_CHANGED']);
  assert.equal((await order({...body,total:220})).body.total,220);
  assert.equal(count(),2);
  assert.equal((await asha.json('POST',`orders/${first.body.id}/pay`,{})).body.total,180);
  // Still found after the dish is gone.
  await shop.json('POST',`${menu}/${shop.dish}`,{available:false});
  assert.equal((await order(body,key)).body.id,first.body.id);
});

test('only a dish on this menu and in stock can be ordered',async t=>{
  const {shop,other,menu,order,code,count,asha}=await kitchen(t);
  for(const id of [other.dish,randomUUID()]) assert.deepEqual(code(await order({items:[{menu_item_id:id}]})),[409,'ITEM_UNAVAILABLE']);
  await shop.json('POST',`${menu}/${shop.dish}`,{available:false});
  assert.deepEqual(code(await order({items:[{menu_item_id:shop.dish}]})),[409,'ITEM_UNAVAILABLE']);
  assert.deepEqual((await asha.json('GET',menu)).body.items,[]);
  assert.deepEqual((await shop.json('GET',menu)).body.items,[{id:shop.dish,name:'Veg thali',price:180,available:false}]);
  assert.equal(count(),0);
  await shop.json('POST',`${menu}/${shop.dish}`,{available:true});
  assert.equal((await order({items:[{menu_item_id:shop.dish}]})).status,201);
  assert.deepEqual(code(await asha.json('POST','orders',{restaurant_id:randomUUID(),items:[{menu_item_id:shop.dish}]},
    {'idempotency-key':'unknown'})),[404,'NOT_FOUND']);
});

test('a restaurant edits only its own menu, and nobody else edits one',async t=>{
  const {c,admin,shop,other,ravi,asha,menu,code}=await kitchen(t);
  const item=`${menu}/${shop.dish}`,dish={name:'Cheap thali',price:1};
  for(const who of [other,asha,admin,ravi]) {
    assert.deepEqual(code(await who.json('POST',menu,dish)),[403,'FORBIDDEN']);
    assert.deepEqual(code(await who.json('POST',item,{price:1})),[403,'FORBIDDEN']);
  }
  // Naming someone else's dish under your own menu does not reach it either.
  assert.deepEqual(code(await other.json('POST',`restaurants/${other.id}/menu/${shop.dish}`,{price:1})),[404,'NOT_FOUND']);
  assert.equal((await browser(c).json('POST',menu,dish)).status,401);
  for(const who of [other,ravi]) assert.equal((await who.json('GET',menu)).status,403);
  for(const who of [shop,asha,admin]) assert.deepEqual((await who.json('GET',menu)).body,
    {restaurant_id:shop.id,items:[{id:shop.dish,name:'Veg thali',price:180,available:true}]});
  for(const id of [randomUUID(),ravi.id]) assert.equal((await admin.json('GET',`restaurants/${id}/menu`)).status,404);
  // Evaluation tokens have no menus.
  const {restaurants:[store],customers:[buyer]}=await c.actors(0);
  for(const who of [store,buyer,{token:await issue(c.env.JWT_SECRET,'ops','admin')}])
    await assert.rejects(c.request(menu,who),{status:403});
  await assert.rejects(c.request(`restaurants/${store.id}/menu`,store,dish),{status:403});
});

test('a menu refuses bad input and duplicates, and stays small',async t=>{
  const {c,shop,menu,code}=await kitchen(t);
  for(const bad of [{},{name:'Dal'},{name:' ',price:10},{name:'x'.repeat(61),price:10},
    ...[0,-5,'10',1.001,10000000.01,null].map(price=>({name:'Dal',price}))])
    assert.deepEqual(code(await shop.json('POST',menu,bad)),[400,'INVALID_INPUT'],JSON.stringify(bad).slice(0,50));
  for(const bad of [{},{price:0},{price:null},{available:'yes'},{available:1}])
    assert.deepEqual(code(await shop.json('POST',`${menu}/${shop.dish}`,bad)),[400,'INVALID_INPUT'],JSON.stringify(bad));
  assert.deepEqual(code(await shop.json('POST',menu,{name:' VEG thali ',price:10})),[409,'ITEM_EXISTS']);
  const twice=await Promise.all([1,2].map(()=>shop.json('POST',menu,{name:'Dal',price:90})));
  assert.deepEqual(twice.map(r=>r.status).sort(),[201,409]);
  for(let i=2;i<100;i++) c.db.prepare(`INSERT INTO menu_items(id,restaurant_id,name,price) VALUES (?,?,?,100)`).bind('m'+i,shop.id,'Dish '+i).all();
  assert.deepEqual(code(await shop.json('POST',menu,{name:'One more',price:90})),[409,'MENU_FULL']);
});
