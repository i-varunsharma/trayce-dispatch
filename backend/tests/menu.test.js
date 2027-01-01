// A customer with a login chooses dishes. The server alone decides what they cost.
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {browser,person,team} from './helpers.js';
import {issue} from '../api/auth.js';
import {createOrder} from '../api/orders.js';

async function kitchen(t) {
  const all=await team(t,[['shop','restaurant'],['other','restaurant'],['ravi','rider']],{QUEUE_WORKERS:'0'});
  const asha=browser(all.c),{shop}=all,menu=`restaurants/${shop.id}/menu`;
  asha.id=(await asha.signUp(person('asha@x.test'))).body.id;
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

// ---- The menu changes while an order is on its way into the database. ----

/** Runs the real checkout on the same database. `before` names the step that waits while `action` commits:
 *  'write' for the insertion, or a number for that many reads. */
function checkout({c,asha,shop},body,{key=randomUUID(),before,action}={}) {
  let reads=0;
  const pause=async step=>{ if(step===before) { before=undefined; await action(); } };
  const prepare=(query,params=[])=>{
    const ready=()=>c.db.prepare(query).bind(...params);
    return {query,params,bind:(...values)=>prepare(query,values),
      first:async()=>{ await pause(reads++); return ready().first(); },
      all:async()=>{ await pause(reads++); return ready().all(); }};
  };
  const db={prepare,batch:async list=>{
    await pause('write');
    return c.db.batch(list.map(({query,params})=>c.db.prepare(query).bind(...params)));
  }};
  return createOrder(db,{role:'customer',sub:asha.id,account:true},{restaurant_id:shop.id,...body},key)
    .then(({order,created})=>({total:order.total,id:order.id,items:order.items,created}),err=>err.code);
}

test('a dish that changes between the menu read and the insertion is never sold as it was',async t=>{
  const all=await kitchen(t),{c,shop,other,menu,add,count}=all;
  const lassi=await add('Lassi',60),dal=await add('Dal',90);
  const change=(id,body)=>shop.json('POST',`${menu}/${id}`,body);
  const one={total:180,items:[{menu_item_id:shop.dish,quantity:1}]};
  const cart={total:510,items:[{menu_item_id:shop.dish,quantity:2},{menu_item_id:lassi,quantity:1},{menu_item_id:dal,quantity:1}]};
  for(const [name,body,changes,expected] of [
    ['price',one,[[shop.dish,{price:225}]],'PRICE_CHANGED'],
    ['a lower price',one,[[shop.dish,{price:150}]],'PRICE_CHANGED'],
    ['a price nobody mentioned',{items:one.items},[[shop.dish,{price:225}]],'PRICE_CHANGED'],
    ['availability',one,[[shop.dish,{available:false}]],'ITEM_UNAVAILABLE'],
    ['both',one,[[shop.dish,{price:225,available:false}]],'ITEM_UNAVAILABLE'],
    ['the last dish of three',cart,[[dal,{price:95}]],'PRICE_CHANGED'],
    ['one of three gone',cart,[[lassi,{available:false}]],'ITEM_UNAVAILABLE'],
    // Same total, but not the dishes at the prices that were read.
    ['two prices that cancel out',cart,[[lassi,{price:70}],[dal,{price:80}]],'PRICE_CHANGED'],
  ]) {
    const before='write',action=async()=>{ for(const [id,body] of changes) assert.equal((await change(id,body)).status,200); };
    assert.equal(await checkout(all,body,{before,action}),expected,name);
    assert.equal(count(),0,name);
    for(const [id,price] of [[shop.dish,180],[lassi,60],[dal,90]]) await change(id,{price,available:true});
  }
  // No route moves a dish to somebody else. The insertion would notice that as well.
  const give=to=>c.db.prepare('UPDATE menu_items SET restaurant_id=? WHERE id=?').bind(to,dal).all();
  assert.equal(await checkout(all,cart,{before:'write',action:async()=>give(other.id)}),'ITEM_UNAVAILABLE');
  assert.equal(count(),0);
  give(shop.id);
  // A dish that is not in the order may change, and so may the same dish at another restaurant.
  const action=()=>change(dal,{price:95});
  assert.equal((await checkout(all,one,{before:'write',action})).total,180);
  // The same dish on two lines still counts as on the menu.
  const twice={total:360,items:[one.items[0],one.items[0]]};
  assert.deepEqual([(await checkout(all,twice)).total,count()],[360,2]);
});

test('a retry finds its order at every moment around a menu change',async t=>{
  const all=await kitchen(t),{shop,menu,count}=all;
  const body={total:180,items:[{menu_item_id:shop.dish,quantity:1}]};
  let orders=0;
  // The first request commits and the menu changes, both while the retry is at the named step.
  for(const before of [0,1,2,'write']) {
    await shop.json('POST',`${menu}/${shop.dish}`,{price:180,available:true});
    const key=randomUUID();
    let first;
    const retry=await checkout(all,body,{key,before,action:async()=>{
      first=await checkout(all,body,{key});
      await shop.json('POST',`${menu}/${shop.dish}`,{price:225,available:false});
    }});
    assert.equal(first.created,true);
    assert.deepEqual(retry,{...first,created:false},`at step ${before}`);
    assert.equal(count(),++orders);
    assert.deepEqual([await checkout(all,body,{key}),await checkout(all,{...body,total:225},{key})],[retry,'KEY_CONFLICT']);
  }
});

test('many checkouts during price changes create only orders at a price the menu had',async t=>{
  const {c,shop,menu,order,count}=await kitchen(t);
  const prices=[180,225],keys=Array.from({length:12},()=>randomUUID());
  const send=(key,i)=>order({total:prices[i%2],items:[{menu_item_id:shop.dish,quantity:1}]},key);
  const change=i=>shop.json('POST',`${menu}/${shop.dish}`,{price:prices[i%2],available:i%5!==4});
  // Every order is sent twice at the same time.
  const answers=await Promise.all(keys.flatMap((key,i)=>[send(key,i),change(i+1),send(key,i)]));
  await change(0);
  const placed=answers.filter(({body})=>body.items);
  for(const {status,body} of answers) if(!body.items && !('available' in body))
    assert.ok(status===409 && ['PRICE_CHANGED','ITEM_UNAVAILABLE'].includes(body.error.code),JSON.stringify(body));
  for(const {body} of placed) assert.deepEqual([body.total,body.items[0].quantity],[body.items[0].price,1]);
  assert.equal(new Set(placed.map(({body})=>body.id)).size,count());
  assert.ok(count()<=keys.length);
  const wrong=c.db.prepare("SELECT count(*) n FROM orders WHERE total<>round(json_extract(items,'$[0].price')*100)").first().n;
  assert.equal(wrong,0);
});

test('an evaluation order still states its own price, whatever any menu says',async t=>{
  const all=await kitchen(t),{c}=all;
  const {restaurants:[store],customers:[buyer]}=await c.actors(0);
  const made=await c.request('orders',buyer,{restaurant_id:store.id,total:200,items:[{name:'Thali',price:180}]},{'Idempotency-Key':'x'});
  assert.deepEqual([made.total,made.items],[200,[{name:'Thali',price:180}]]);
});
