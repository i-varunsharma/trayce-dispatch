// Sign up, log in and log out.
// Logging in creates a row in sessions and gives the browser its key in an HttpOnly cookie.
// Every later request sends the cookie, and signedIn() turns it back into {sub, role}.
import {createHash,randomBytes,scrypt,timingSafeEqual} from 'node:crypto';
import {promisify} from 'node:util';
import {NOW,check,coords,one,rows,sql,str,uid,valid,xyz} from './common.js';
import {allow,limit} from './auth.js';

const COOKIE='trayce_session';
const SESSION_SECONDS=7*86400;
const RIDER_CAPACITY=2;
const MIN_PASSWORD=8;

// scrypt is slow on purpose, so a stolen database is hard to guess passwords from.
// It runs outside the HTTP thread. 16 MiB for each login.
const derive=promisify(scrypt);
const COST={N:16384,r:8,p:5};
async function hashPassword(password) {
  const salt=randomBytes(16);
  return salt.toString('hex')+':'+(await derive(password,salt,32,COST)).toString('hex');
}
async function passwordMatches(password,stored) {
  const [salt,hash]=stored.split(':').map(part=>Buffer.from(part,'hex'));
  return timingSafeEqual(await derive(password,salt,32,COST),hash);
}
// Checked for an unknown email, so that answer takes as long as a wrong password.
const nobody=hashPassword(randomBytes(16).toString('hex'));

function readEmail(value) {
  const email=typeof value==='string'?value.trim().toLowerCase():'';
  valid(email.length<=254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email),'Enter a valid email address');
  return email;
}

/** Creates the login and, for everyone except an admin, the actor that dispatch works with. */
export async function createAccount(db,role,body) {
  const name=str(body.name,'name',60).trim(),email=readEmail(body.email),{password}=body;
  valid(typeof password==='string' && password.length>=MIN_PASSWORD && password.length<=128,
    `Use a password of ${MIN_PASSWORD} to 128 characters`);
  const place=role==='admin'?null:coords(body.location);
  const id=uid(),hash=await hashPassword(password);
  const jobs=[sql(db,`INSERT INTO accounts(id,role,name,email,password,created_ms)
    VALUES (?,?,?,?,?,${NOW}) ON CONFLICT(email) DO NOTHING`,id,role,name,email,hash)];
  // seen_ms 0: a new rider is offline until the first location ping.
  if(place) jobs.push(sql(db,`INSERT INTO actors(id,role,capacity,lat,lng,x,y,z,seen_ms)
    SELECT id,role,?,?,?,?,?,?,0 FROM accounts WHERE id=?`,
    role==='rider'?RIDER_CAPACITY:0,place.lat,place.lng,...xyz(place),id));
  jobs.push(sql(db,'SELECT id,role,name,email FROM accounts WHERE id=?',id));
  const created=(await db.batch(jobs)).at(-1).results[0];
  check(created,409,'EMAIL_TAKEN','That email already has an account');
  return created;
}

const hashToken=token=>createHash('sha256').update(token).digest('hex');
function cookieToken(req) {
  return /(?:^|;\s*)trayce_session=([\w-]{43})(?:;|$)/.exec(req.headers.get('cookie')??'')?.[1];
}
function setCookie(req,value,seconds) {
  // Browsers drop Secure cookies on plain http, which is how a local copy runs.
  const secure=req.headers.get('x-forwarded-proto')==='https'?'; Secure':'';
  return {'set-cookie':`${COOKIE}=${value}; Path=/; Max-Age=${seconds}; HttpOnly; SameSite=Strict${secure}`};
}
/** The browser adds a cookie by itself, so a change must come from our own page. */
function ownPage(req) {
  const site=req.headers.get('sec-fetch-site');
  check(!site || site==='same-origin' || site==='none',403,'FORBIDDEN','Cross-site request refused');
}

async function openSession(req,db,account) {
  const token=randomBytes(32).toString('base64url'),old=cookieToken(req);
  const expires=Date.now()+SESSION_SECONDS*1000;
  await db.batch([
    sql(db,`DELETE FROM sessions WHERE expires_ms<=${NOW} OR token_hash=?`,old?hashToken(old):''),
    sql(db,'INSERT INTO sessions(token_hash,account_id,expires_ms) VALUES (?,?,?)',hashToken(token),account.id,expires)
  ]);
  return {headers:setCookie(req,token,SESSION_SECONDS),ended:old && hashToken(old),
    actor:{sub:account.id,role:account.role,exp:Math.floor(expires/1000)}};
}
/** Anyone may sign up, but only as a customer. An admin adds restaurants and riders. */
export async function signUp(req,db,peer,body) {
  ownPage(req);
  limit('login:'+peer,120);
  check(body.role===undefined || body.role==='customer',403,'FORBIDDEN','Only customers can sign up themselves');
  return openSession(req,db,await createAccount(db,'customer',body));
}
export async function logIn(req,db,peer,body) {
  ownPage(req);
  limit('login:'+peer,120);
  const email=readEmail(body.email),password=str(body.password,'password');
  limit('login:'+email,10);
  const account=await one(db,'SELECT id,role,password FROM accounts WHERE email=?',email);
  const matches=await passwordMatches(password,account?.password??await nobody);
  // The same answer for an unknown email and a wrong password.
  check(account && matches,401,'INVALID_LOGIN','Wrong email or password');
  return openSession(req,db,account);
}
export async function logOut(req,db,actor) {
  await one(db,'DELETE FROM sessions WHERE token_hash=? RETURNING account_id',actor.session??'');
  return setCookie(req,'',0);
}
/** Turns the cookie into the same {sub, role, exp} that a bearer token gives. */
export async function signedIn(req,db) {
  const token=cookieToken(req);
  const found=token && await one(db,`SELECT a.id,a.role,s.token_hash,s.expires_ms FROM sessions s
    JOIN accounts a ON a.id=s.account_id WHERE s.token_hash=? AND s.expires_ms>${NOW}`,hashToken(token));
  check(found,401,'UNAUTHORIZED','Log in or send a valid bearer token');
  if(req.method!=='GET') ownPage(req);
  return {sub:found.id,role:found.role,exp:Math.floor(found.expires_ms/1000),session:found.token_hash};
}
/** What the page needs to draw itself for this person. */
export async function profile(env,actor) {
  const db=env.DB;
  const me=await one(db,'SELECT id,role,name,email FROM accounts WHERE id=?',actor.sub);
  check(me,404,'NOT_FOUND','This token has no account');
  me.expires_ms=actor.exp*1000;
  if(me.role==='customer') {
    me.test_payments=env.EVAL_ENABLED==='true';
    me.restaurants=await rows(db,"SELECT id,name FROM accounts WHERE role='restaurant' ORDER BY name,id LIMIT 100");
  }
  if(me.role==='rider') me.location=await one(db,'SELECT lat,lng FROM actors WHERE id=?',me.id);
  return me;
}
export function addStaff(db,actor,body) {
  allow(actor,'admin');
  valid(['restaurant','rider'].includes(body.role),'Role must be restaurant or rider');
  return createAccount(db,body.role,body);
}
