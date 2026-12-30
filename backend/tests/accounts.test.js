// Real accounts over real HTTP. Each browser() keeps its own cookie, like a separate person.
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {setup} from './helpers.js';
import {client,until} from '../scripts/client.js';
import {issue} from '../api/auth.js';
import {createAccount} from '../api/accounts.js';

const PASSWORD='a long test password';
const AREA={lat:28.4691,lng:77.0636};
const person=(email,changes={})=>({name:'Asha',email,password:PASSWORD,location:AREA,...changes});

function browser(c) {
  let cookie='';
  const send=(method,path,body,headers={})=>fetch(c.base+'/api/'+path,{method,
    headers:{'content-type':'application/json','sec-fetch-site':'same-origin',...(cookie?{cookie}:{}),...headers},
    body:body===undefined?undefined:JSON.stringify(body)});
  const json=async(...args)=>{ const r=await send(...args); return {status:r.status,body:await r.json()}; };
  async function enter(path,body) {
    const r=await send('POST','auth/'+path,body),[set]=r.headers.getSetCookie();
    if(set) cookie=set.split(';')[0];
    return {status:r.status,set,body:await r.json()};
  }
  return {
    send,json,
    get cookie() { return cookie; },
    signUp:body=>enter('signup',body),
    logIn:(email,password=PASSWORD)=>enter('login',{email,password}),
    logOut:()=>enter('logout',{}),
    order:async(shop,key=randomUUID())=>(await json('POST','orders',
      {restaurant_id:shop,items:[{name:'Veg thali',quantity:1,price:180}]},{'idempotency-key':key})),
    /** Collects statuses until the connection ends. */
    async follow(id) {
      const r=await send('GET','orders/'+id+'/track'),seen=[];
      const done=(async()=>{
        let text='';
        for await(const chunk of r.body) {
          text+=Buffer.from(chunk);
          for(const m of text.matchAll(/^data: (.+)\n\n/gm)) seen.push(JSON.parse(m[1]).status);
          text=text.slice(text.lastIndexOf('\n\n')+2);
        }
      })();
      return {status:r.status,seen,done};
    }
  };
}
const within=(promise,ms=3000)=>Promise.race([promise,
  new Promise((_,reject)=>setTimeout(()=>reject(Error('Still open after '+ms+' ms')),ms).unref())]);
/** A server with one admin, who then adds everyone in staff through the API. */
async function team(t,staff=[],options={}) {
  const c=await setup(t,options);
  await createAccount(c.db,'admin',{name:'Meera',email:'admin@x.test',password:PASSWORD});
  const admin=browser(c);
  assert.equal((await admin.logIn('admin@x.test')).status,200);
  const members={};
  for(const [name,role] of staff) {
    const made=await admin.json('POST','accounts',{role,...person(name+'@x.test',{name})});
    assert.equal(made.status,201);
    members[name]=browser(c);
    assert.equal((await members[name].logIn(name+'@x.test')).status,200);
    members[name].id=made.body.id;
  }
  return {c,admin,...members};
}

test('signing up creates a customer, logs them in and never stores the password',async t=>{
  const c=await setup(t,{QUEUE_WORKERS:'0'}),b=browser(c);
  const {status,set,body}=await b.signUp(person(' Asha@X.test '));
  assert.equal(status,201);
  assert.match(set,/^trayce_session=[\w-]{43}; Path=\/; Max-Age=604800; HttpOnly; SameSite=Strict$/);
  assert.deepEqual(Object.keys(body).sort(),['email','expires_ms','id','name','restaurants','role','test_payments']);
  assert.deepEqual([body.role,body.email,body.name],['customer','asha@x.test','Asha']);
  assert.deepEqual((await b.json('GET','auth/me')).body,body);

  const [account]=c.db.prepare('SELECT * FROM accounts').all().results,[session]=c.db.prepare('SELECT * FROM sessions').all().results;
  const token=b.cookie.split('=')[1];
  assert.ok(!JSON.stringify([account,session]).includes(PASSWORD) && !JSON.stringify(session).includes(token));
  assert.ok(!JSON.stringify(body).includes(token) && !JSON.stringify(body).includes(account.password));
  // Over https the cookie must not travel on plain http.
  const again=await b.send('POST','auth/login',{email:'asha@x.test',password:PASSWORD},{'x-forwarded-proto':'https'});
  assert.match(again.headers.getSetCookie()[0],/; Secure$/);
});

test('sign up refuses bad input, a used email and any role but customer',async t=>{
  const c=await setup(t,{QUEUE_WORKERS:'0'}),b=browser(c);
  for(const [changes,status,code] of [[{email:'not-an-email'},400,'INVALID_INPUT'],[{password:'short'},400,'INVALID_INPUT'],
    [{password:'x'.repeat(129)},400,'INVALID_INPUT'],[{name:'  '},400,'INVALID_INPUT'],[{location:undefined},400,'INVALID_INPUT'],
    [{role:'admin'},403,'FORBIDDEN'],[{role:'restaurant'},403,'FORBIDDEN'],[{role:'rider'},403,'FORBIDDEN']]) {
    const r=await b.signUp(person('new@x.test',changes));
    assert.deepEqual([r.status,r.body.error.code,r.set],[status,code,undefined],JSON.stringify(changes).slice(0,60));
  }
  assert.equal(c.db.prepare('SELECT count(*) n FROM accounts').first().n,0);
  // Two sign-ups with one email at the same moment make one account and one actor.
  const results=await Promise.all([browser(c).signUp(person('same@x.test')),browser(c).signUp(person('SAME@x.test'))]);
  assert.deepEqual(results.map(r=>r.status).sort(),[201,409]);
  assert.equal(results.find(r=>r.status===409).body.error.code,'EMAIL_TAKEN');
  assert.deepEqual([c.db.prepare('SELECT count(*) n FROM accounts').first().n,c.db.prepare('SELECT count(*) n FROM actors').first().n],[1,1]);
});

test('a wrong password and an unknown email look the same, and guessing is limited',async t=>{
  const c=await setup(t,{QUEUE_WORKERS:'0'}),b=browser(c);
  await browser(c).signUp(person('asha@x.test'));
  const wrong=await b.logIn('asha@x.test','not the password'),unknown=await b.logIn('nobody@x.test','not the password');
  assert.deepEqual([wrong.status,wrong.body],[401,{error:{code:'INVALID_LOGIN',message:'Wrong email or password'}}]);
  assert.deepEqual([unknown.status,unknown.body],[wrong.status,wrong.body]);
  // Limits use whole minutes, so leave room for a minute that turns during the test.
  let last;
  for(let i=0;i<21 && last?.status!==429;i++) last=await b.logIn('asha@x.test','not the password');
  assert.equal(last.body.error.code,'RATE_LIMITED');
});

test('only an admin adds restaurants and riders, and nobody adds an admin',async t=>{
  const {c,admin,shop}=await team(t,[['shop','restaurant']],{QUEUE_WORKERS:'0'});
  const customer=browser(c);
  await customer.signUp(person('asha@x.test'));
  const rider={role:'rider',...person('ravi@x.test')};
  for(const b of [customer,shop]) assert.equal((await b.json('POST','accounts',rider)).status,403);
  assert.equal((await browser(c).json('POST','accounts',rider)).status,401);
  for(const role of ['admin','customer',undefined]) assert.equal((await admin.json('POST','accounts',{...rider,role})).status,400);
  const made=await admin.json('POST','accounts',rider);
  assert.deepEqual([made.status,made.body.role],[201,'rider']);
  assert.ok(!('password' in made.body));
  // The customer now sees the restaurant. A new rider is offline until the first ping.
  assert.deepEqual((await customer.json('GET','auth/me')).body.restaurants,[{id:shop.id,name:'shop'}]);
  assert.equal(c.db.prepare('SELECT seen_ms FROM actors WHERE id=?',[made.body.id]).first().seen_ms,0);
});

test('without a login every protected request is refused, and bearer tokens still work',async t=>{
  const c=await setup(t,{QUEUE_WORKERS:'0'}),b=browser(c),id=randomUUID();
  for(const [method,path,body] of [['GET','auth/me'],['POST','auth/logout',{}],['GET','orders'],['POST','orders',{}],['POST','accounts',{}],
    ['GET','admin/delays'],['GET',`orders/${id}/track`],['POST',`orders/${id}/pay`,{}],['POST',`orders/${id}/status`,{status:'READY'}]])
    assert.equal((await b.json(method,path,body)).status,401,path);
  assert.equal((await b.json('GET','auth/me',undefined,{cookie:'trayce_session='+'A'.repeat(43)})).status,401);
  const authorization='Bearer '+await issue(c.env.JWT_SECRET,'ops','admin');
  assert.deepEqual((await b.json('GET','orders',undefined,{authorization})).body,{orders:[]});
  assert.equal((await b.json('GET','auth/me',undefined,{authorization})).status,404);
});

test('four people take one paid order to delivery, each with only their own steps',async t=>{
  const {c,admin,shop,shop2,ravi,kabir}=await team(t,[['shop','restaurant'],['shop2','restaurant'],['ravi','rider'],['kabir','rider']]);
  const asha=browser(c),other=browser(c);
  await asha.signUp(person('asha@x.test'));
  await other.signUp(person('other@x.test'));
  const key=randomUUID();
  const {status,body:placed}=await asha.order(shop.id,key);
  assert.deepEqual([status,placed.status,placed.paid,placed.total],[201,'PLACED',false,180]);
  assert.equal((await asha.order(shop.id,key)).body.id,placed.id);
  const at='orders/'+placed.id,step=(b,status)=>b.json('POST',at+'/status',{status});

  assert.equal((await step(shop,'ACCEPTED')).body.error.code,'PAYMENT_REQUIRED');
  for(const b of [other,shop,admin]) assert.equal((await b.json('POST',at+'/pay',{})).status,403);
  // Two clicks at once pay once.
  for(const paid of await Promise.all([asha.json('POST',at+'/pay',{}),asha.json('POST',at+'/pay',{})]))
    assert.ok(paid.body.paid || paid.body.error.code==='PAYMENT_CONFLICT');
  assert.equal((await asha.json('POST',at+'/pay',{})).body.paid,true);

  for(const b of [other,shop2,ravi]) assert.equal((await b.json('GET',at)).status,403);
  for(const b of [other,shop]) assert.equal((await b.follow(placed.id)).status,403);
  for(const b of [asha,shop,ravi]) assert.equal((await b.json('GET','admin/delays')).status,403);
  assert.equal((await step(asha,'ACCEPTED')).status,403);
  assert.equal((await step(shop2,'ACCEPTED')).status,403);
  const ids=async b=>(await b.json('GET','orders')).body.orders.map(o=>o.id);
  assert.deepEqual([await ids(asha),await ids(other),await ids(shop),await ids(shop2),await ids(ravi)],[[placed.id],[],[placed.id],[],[]]);
  const [seenByAdmin]=(await admin.json('GET','orders')).body.orders;
  assert.deepEqual([seenByAdmin.id,seenByAdmin.delay.stage],[placed.id,'AWAITING_RESTAURANT']);
  assert.ok(!('delay' in (await asha.json('GET','orders')).body.orders[0]));

  const live=await asha.follow(placed.id),watch=await admin.follow(placed.id);
  for(const b of [ravi,kabir]) {
    const {location}=(await b.json('GET','auth/me')).body;
    assert.deepEqual(location,AREA);
    assert.equal((await b.json('POST',`riders/${b.id}/location`,location)).status,200);
  }
  assert.equal((await ravi.json('POST',`riders/${kabir.id}/location`,AREA)).status,403);
  assert.equal((await step(shop,'ACCEPTED')).status,200);
  assert.equal((await step(shop,'READY')).status,200);
  const {b,offer}=await until(async()=>{
    for(const b of [ravi,kabir]) {
      const {offers}=(await b.json('GET',`riders/${b.id}/offers`)).body;
      if(offers.length) return {b,offer:offers[0]};
    }
  });
  const loser=b===ravi?kabir:ravi;
  assert.notEqual((await loser.json('POST',`riders/${loser.id}/offers/${offer.offer_id}/accept`,{})).status,200);
  assert.equal((await b.json('POST',`riders/${b.id}/offers/${offer.offer_id}/accept`,{})).status,200);
  assert.deepEqual(await ids(b),[placed.id]);
  assert.equal((await step(loser,'PICKED_UP')).status,403);
  assert.equal((await step(b,'PICKED_UP')).status,200);
  assert.equal((await step(b,'DELIVERED')).status,200);
  await within(Promise.all([live.done,watch.done]));
  for(const {seen} of [live,watch]) assert.deepEqual([seen[0],seen.at(-1)],['PLACED','DELIVERED']);
  const support=await asha.json('POST','support/ask',{order_id:placed.id,question:'Where is my order?'});
  assert.deepEqual([support.status,support.body.status],[200,'DELIVERED']);
  assert.equal((await other.json('POST','support/ask',{order_id:placed.id,question:'Where is it?'})).status,403);
});

test('logging out ends the login on the server and closes only its own streams',async t=>{
  const {c,shop}=await team(t,[['shop','restaurant']],{QUEUE_WORKERS:'0'});
  const phone=browser(c),laptop=browser(c);
  await phone.signUp(person('asha@x.test'));
  await laptop.logIn('asha@x.test');
  const {body:order}=await phone.order(shop.id);
  const mine=await phone.follow(order.id),theirs=await laptop.follow(order.id);
  await until(()=>mine.seen.length && theirs.seen.length);
  const stolen=phone.cookie;
  const {status,set}=await phone.logOut();
  assert.equal(status,200);
  assert.match(set,/^trayce_session=; Path=\/; Max-Age=0; /);
  await within(mine.done);
  assert.equal((await phone.json('GET','auth/me',undefined,{cookie:stolen})).status,401);
  assert.equal((await laptop.json('GET','auth/me')).status,200);
  await laptop.json('POST',`orders/${order.id}/pay`,{});
  assert.equal((await laptop.json('POST',`orders/${order.id}/status`,{status:'CANCELLED'})).status,200);
  await within(theirs.done);
  assert.equal(theirs.seen.at(-1),'CANCELLED');
});

test('an expired login is refused, and logging in again replaces the old one',async t=>{
  const c=await setup(t,{QUEUE_WORKERS:'0'}),b=browser(c);
  await b.signUp(person('asha@x.test'));
  const first=b.cookie;
  await b.logIn('asha@x.test');
  assert.equal((await b.json('GET','auth/me',undefined,{cookie:first})).status,401);
  assert.equal(c.db.prepare('SELECT count(*) n FROM sessions').first().n,1);
  c.db.prepare('UPDATE sessions SET expires_ms=1').all();
  assert.equal((await b.json('GET','auth/me')).status,401);
  // The next login also clears expired rows.
  await b.logIn('asha@x.test');
  assert.equal(c.db.prepare('SELECT count(*) n FROM sessions').first().n,1);
});

test('other websites cannot use the login cookie',async t=>{
  const {c,shop}=await team(t,[['shop','restaurant']],{QUEUE_WORKERS:'0'}),b=browser(c);
  await b.signUp(person('asha@x.test'));
  const {body:order}=await b.order(shop.id);
  for(const site of ['cross-site','same-site']) {
    const headers={'sec-fetch-site':site};
    assert.equal((await b.json('POST',`orders/${order.id}/status`,{status:'CANCELLED'},headers)).status,403,site);
    assert.equal((await b.json('POST','auth/login',{email:'asha@x.test',password:PASSWORD},headers)).status,403,site);
  }
  assert.equal((await b.json('GET','orders/'+order.id)).body.status,'PLACED');
});

test('the test payment is off unless the server is a test environment',async t=>{
  const {c,shop}=await team(t,[['shop','restaurant']],{QUEUE_WORKERS:'0',EVAL_ENABLED:'false'}),b=browser(c);
  assert.equal((await b.signUp(person('asha@x.test'))).body.test_payments,false);
  const {body:order}=await b.order(shop.id);
  assert.equal((await b.json('POST',`orders/${order.id}/pay`,{})).body.error.code,'TEST_PAYMENTS_OFF');
  // The provider's signed webhook does not depend on that switch.
  await client(c.base,c.env.WEBHOOK_SECRET).pay(order);
  assert.equal((await b.json('GET','orders/'+order.id)).body.paid,true);
});

test('npm run admin creates an admin who can log in',async t=>{
  const c=await setup(t,{QUEUE_WORKERS:'0'});
  const run=(args,input)=>spawnSync(process.execPath,['backend/scripts/create-admin.js',...args],
    {encoding:'utf8',input,timeout:10000,env:{DB_FILE:c.env.DB_FILE}});
  const made=run(['owner@x.test'],PASSWORD+'\n');
  assert.deepEqual([made.status,made.stdout],[0,'Admin owner@x.test created. Log in on the website.\n']);
  assert.equal((await browser(c).logIn('owner@x.test')).body.role,'admin');
  assert.match(run(['owner@x.test'],PASSWORD+'\n').stderr,/already has an account/);
  assert.match(run(['b@x.test'],'short\n').stderr,/8 to 128 characters/);
  assert.equal(run([],'').status,1);
});
