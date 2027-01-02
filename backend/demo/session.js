// One visitor's sample: a private backend process, its synthetic actors and a
// single order. Every change goes through the normal HTTP API with the right
// actor's token. Tokens and secrets never leave this process.
import {fork} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {tmpdir} from 'node:os';
import {client} from '../scripts/client.js';
import {check} from '../api/common.js';
import {readThresholds} from '../api/delays.js';
import {ACTION_ROLE,RIDE,ROLES,WAIT,actor,along,nextStep} from './plan.js';
import {createSample,removeSample} from './folder.js';
import {openLedger} from './ledger.js';

const SHOP={lat:28.4691,lng:77.0636};
const HOME={lat:28.4772,lng:77.0739};
const STARTS=[{lat:28.4652,lng:77.0603},{lat:28.4757,lng:77.0571}];
// Real backend settings, shortened so a visitor can see a step become late.
const LIMITS={DELAY_PAYMENT_SECONDS:'30',DELAY_RESTAURANT_SECONDS:'30',DELAY_PREPARATION_SECONDS:'45',
  DELAY_DISPATCH_SECONDS:'45',DELAY_PICKUP_SECONDS:'60'};
const PING_MS={riding:1500,idle:5000};

const ENDED={
  idle:'This sample was closed because nobody was watching it.',
  expired:'This sample reached its time limit.',
  stopped:'This sample was closed.',
  failed:'The sample backend stopped unexpectedly.'
};

// A queued task can outlive the runner's lookup. Both paths must explain the same closure.
export function checkSessionOpen(reason) {
  check(!reason,410,'DEMO_ENDED',ENDED[reason]??'This sample has ended');
}

export async function startSession({pace=1,backend=new URL('./backend.js',import.meta.url),startMs=10000}={}) {
  const file=createSample();
  const secret=()=>randomBytes(32).toString('hex');
  // Nothing else is inherited, so no key from the developer's own .env can reach a sample.
  const env={...LIMITS,JWT_SECRET:secret(),WEBHOOK_SECRET:secret(),EVAL_ENABLED:'true',
    HOST:'127.0.0.1',PORT:'0',QUEUE_WORKERS:'1',DB_FILE:file,TMPDIR:tmpdir(),TEMP:tmpdir()};
  const child=fork(backend,[],{env,execArgv:[],stdio:['ignore','ignore','inherit','ipc']});
  const exited=new Promise(resolve=>child.once('exit',resolve));
  const failed=new Promise((_,reject)=>child.once('error',reject));
  failed.catch(()=>{});
  async function stop() {
    child.kill('SIGTERM');
    const force=setTimeout(()=>child.kill('SIGKILL'),6000);
    await Promise.race([exited,failed]).catch(()=>{});
    clearTimeout(force);
    removeSample(file);
  }
  try {
    const [{port}]=await Promise.race([
      once(child,'message',{signal:AbortSignal.timeout(startMs)}),failed,
      exited.then(()=>{ throw Error('Sample backend exited during startup'); })
    ]);
    const base='http://127.0.0.1:'+port;
    const api=client(base,env.WEBHOOK_SECRET);
    const people=await api.actors(2,1,1,2,SHOP);
    const session=new Session({api,base,pace,people,child,stop,file:env.DB_FILE,
      ledger:openLedger(env.DB_FILE,readThresholds(LIMITS))});
    await session.begin();
    return session;
  } catch(err) {
    await stop();
    throw err;
  }
}

class Session {
  constructor({api,base,pace,people,child,stop,file,ledger}) {
    Object.assign(this,{api,base,pace,file,ledger,pid:child.pid,stopBackend:stop});
    this.customer=people.customers[0];
    this.shop=people.restaurants[0];
    this.riders=people.riders.map((r,i)=>({...r,name:'Rider '+(i+1),at:STARTS[i],
      sending:true,trip:null,pinged:0}));
    this.control={role:null,assist:true};
    this.orderId=null;
    this.stage={key:'',since:Date.now()};
    this.work=Promise.resolve();
    this.faults=0;
    this.over=null;
    this.onFail=()=>{};
    child.once('exit',()=>this.fail());
  }
  async begin() {
    for(const rider of this.riders) await this.ping(rider);
    this.schedule();
  }
  /** One change at a time. A click and the automation can never act on the same state twice. */
  exclusive(task) {
    const run=this.work.then(()=>{
      checkSessionOpen(this.over);
      return task();
    });
    this.work=run.catch(()=>{});
    return run;
  }
  read() {
    return this.orderId?this.ledger.read(this.orderId,this.customer.id)
      :{order:null,offer:null,offers:[],events:[],delay:null,search_ended:false};
  }

  // ---- Automation ----

  schedule() {
    if(this.over) return;
    this.timer=setTimeout(async()=>{
      try {
        await this.exclusive(()=>this.tick());
        this.faults=0;
      } catch(err) {
        // A lost race answers 4xx and the next tick reads the new state.
        if(!(err.status<500) && ++this.faults>=5) this.fail();
      }
      this.schedule();
    },Math.max(40,300/this.pace));
  }
  async tick() {
    const state=await this.read();
    await this.move(state.order);
    const step=this.track(state);
    if(!step?.action || actor(step,this.control)!=='auto') return;
    if(Date.now()<this.dueAt(step)) return;
    await this.perform(step.action,state);
  }
  /** Restarts the countdown when the step, the offer or the person in charge changes. */
  track({order,offer}) {
    const step=nextStep(order,offer);
    const key=JSON.stringify([step,offer?.id,this.control]);
    if(key!==this.stage.key) this.stage={key,since:Date.now()};
    return step;
  }
  dueAt(step) {
    const trip=step.action==='pickup' || step.action==='deliver'
      ?this.riders.find(r=>r.trip)?.trip:null;
    return Math.max(this.stage.since,trip?trip.start+trip.ms:0)+WAIT[step.action]*1000/this.pace;
  }

  // ---- Synthetic GPS ----

  position(rider) {
    const {trip}=rider;
    return trip?along(trip.from,trip.to,(Date.now()-trip.start)/trip.ms):rider.at;
  }
  /** Only the assigned rider travels: to the restaurant, then to the customer. */
  async move(order) {
    for(const rider of this.riders) {
      const mine=order?.rider_id===rider.id && ['READY','PICKED_UP'].includes(order.status);
      const goal=mine?(order.status==='READY'?'shop':'customer'):null;
      if((rider.trip?.goal??null)!==goal) {
        rider.at=this.position(rider);
        rider.trip=goal && {goal,from:rider.at,to:goal==='shop'?SHOP:HOME,
          start:Date.now(),ms:RIDE[goal]*1000/this.pace};
      }
      if(!rider.sending) continue;
      const riding=rider.trip && Date.now()<rider.trip.start+rider.trip.ms+PING_MS.riding/this.pace;
      const every=(riding?PING_MS.riding:PING_MS.idle)/this.pace;
      if(Date.now()-rider.pinged>=every) await this.ping(rider);
    }
  }
  async ping(rider) {
    await this.api.ping(rider,this.position(rider));
    rider.pinged=Date.now();
  }

  // ---- Steps ----

  async perform(action,state,payload={}) {
    const {api,shop,customer}=this;
    if(action==='rider_offline' || action==='rider_online') return this.signal(payload.rider_id,action==='rider_online');
    if(action==='place') {
      // The same key every time, so a repeated request returns the same order.
      const order=await api.create(customer,shop,'sample-order',{total:undefined,
        items:[{name:'Veg thali',quantity:1,price:180}],delivery_location:HOME});
      this.orderId=order.id;
      return;
    }
    const {order}=state;
    check(order,409,'NO_ORDER','Place the sample order first');
    if(action==='pay') return api.pay(order,'sample-payment-'+order.id);
    if(action==='accept') return api.set(order.id,shop,'ACCEPTED');
    if(action==='ready') return api.set(order.id,shop,'READY');
    if(action==='accept_offer') {
      const id=payload.offer_id??state.offer?.id;
      const rider=this.riders.find(r=>r.id===state.offers.find(o=>o.id===id)?.rider_id);
      check(rider,409,'NO_OFFER','There is no open offer');
      // Riders act on what the API lists for them, not on the operations view.
      const listed=(await api.offers(rider)).some(o=>o.offer_id===id);
      check(listed,409,'OFFER_EXPIRED','That offer has expired');
      return api.accept(rider,{offer_id:id});
    }
    const rider=this.riders.find(r=>r.id===order.rider_id);
    check(rider,409,'NO_RIDER','No rider is assigned');
    return api.set(order.id,rider,action==='pickup'?'PICKED_UP':'DELIVERED');
  }
  async signal(id,sending) {
    const rider=this.riders.find(r=>r.id===id);
    check(rider,404,'NO_RIDER','Unknown rider');
    // Only the pings stop. After 60 silent seconds the backend itself calls the rider offline.
    rider.sending=sending;
    if(sending) await this.ping(rider);
  }

  // ---- Visitor ----

  act(action,payload) {
    return this.exclusive(async()=>{
      check(Object.hasOwn(ACTION_ROLE,action),400,'INVALID_INPUT','Unknown action');
      check(ACTION_ROLE[action]===this.control.role,403,'WRONG_ROLE','Choose that role first');
      await this.perform(action,await this.read(),payload);
      return this.describe();
    });
  }
  steer({role,assist}) {
    return this.exclusive(async()=>{
      check(role===null || ROLES.includes(role),400,'INVALID_INPUT','Unknown role');
      check(typeof assist==='boolean',400,'INVALID_INPUT','Invalid assist');
      this.control={role,assist};
      // Automation cannot deliver with a rider the visitor left switched off.
      if(role!=='rider' && (assist || role===null))
        for(const rider of this.riders) if(!rider.sending) await this.signal(rider.id,true);
      return this.describe();
    });
  }
  view() { return this.exclusive(()=>this.describe()); }
  async describe() {
    const state=await this.read();
    // Starts a new ride now, so the time of the next step is already right.
    await this.move(state.order);
    const step=this.track(state);
    const by=step && actor(step,this.control);
    const {order}=state;
    return {
      now:Date.now(),control:this.control,order_id:this.orderId,
      status:order?.status??null,paid:order?.paid??false,rider_id:order?.rider_id??null,
      next:step && {...step,by,at:by==='auto'?this.dueAt(step):null},
      restaurant:{id:this.shop.id,name:'Sample Kitchen',...SHOP},customer:HOME,
      riders:this.riders.map(r=>{
        const {lat,lng,seen_ms}=this.ledger.seen(r.id);
        return {id:r.id,name:r.name,lat,lng,seen_ms,sending:r.sending,online:Date.now()-seen_ms<60000};
      }),
      offers:state.offers,events:state.events,delay:state.delay,search_ended:state.search_ended
    };
  }

  // ---- End ----

  fail() {
    if(this.over) return;
    this.onFail(this);
  }
  /** Stops the backend and deletes its database. Safe to call twice. */
  close(reason) {
    if(!this.over) {
      this.over=reason;
      clearTimeout(this.timer);
      this.closed=(async()=>{
        const stopped=this.stopBackend();
        await this.work;
        this.ledger.close();
        await stopped;
      })();
    }
    return this.closed;
  }
}
